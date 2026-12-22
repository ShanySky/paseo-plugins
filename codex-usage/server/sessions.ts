import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  balanceToneFromRemaining,
  toneFromUsedPct,
  windowFromReportedDuration,
  type UsageBalance,
  type UsageReport,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { clampPct, toIsoTimestamp } from "./wham";

const MAX_DIR_DEPTH = 5;
const MAX_FILES_TO_INSPECT = 25;
const TAIL_CHUNK_BYTES = 512 * 1024;
const MAX_SCAN_BYTES_PER_FILE = 4 * 1024 * 1024;

const optionalNumber = z.preprocess(
  (value) =>
    typeof value === "number" || (typeof value === "string" && value.trim() !== "")
      ? value
      : undefined,
  z.coerce.number().finite().optional(),
);

const lenientNumber = optionalNumber.catch(undefined);

const sessionWindowSchema = z.object({
  used_percent: optionalNumber,
  window_minutes: optionalNumber,
  limit_window_seconds: optionalNumber,
  resets_at: z.union([z.number().finite(), z.string()]).nullish(),
  reset_at: z.union([z.number().finite(), z.string()]).nullish(),
});

const sessionRateLimitsSchema = z.object({
  limit_id: z.string().nullish(),
  limit_name: z.string().nullish(),
  plan_type: z.string().nullish(),
  account_id: z.string().nullish(),
  primary: sessionWindowSchema.nullish(),
  secondary: sessionWindowSchema.nullish(),
  individual_limit: z
    .object({
      used_percent: optionalNumber,
      remaining_percent: optionalNumber,
      resets_at: z.union([z.number().finite(), z.string()]).nullish(),
      reset_at: z.union([z.number().finite(), z.string()]).nullish(),
    })
    .nullish(),
  credits: z
    .object({
      has_credits: z.boolean().nullish(),
      unlimited: z.boolean().nullish(),
      balance: lenientNumber,
    })
    .nullish(),
});

interface SessionFileEntry {
  fullPath: string;
  mtimeMs: number;
}

interface ParsedSessionSnapshot {
  isDefaultBucket: boolean;
  observedAtMs: number;
  mtimeMs: number;
  sourceFile: string;
  report: Extract<UsageReport, { status: "available" }>;
}

export interface SessionSnapshot {
  report: Extract<UsageReport, { status: "available" }>;
  sourceFile: string;
}

export interface SessionSnapshotOptions {
  minObservedAtMs?: number;
  expectedAccountId?: string;
}

async function collectSessionFiles(
  dir: string,
  depth: number,
  out: SessionFileEntry[],
): Promise<void> {
  if (depth > MAX_DIR_DEPTH) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectSessionFiles(fullPath, depth + 1, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const info = await stat(fullPath);
        out.push({ fullPath, mtimeMs: info.mtimeMs });
      } catch {
        // Ignore files that disappear during scan.
      }
    }
  }
}

export async function hasCodexSessionFiles(codexHome: string): Promise<boolean> {
  const sessionsDir = path.join(path.resolve(codexHome), "sessions");
  const files: SessionFileEntry[] = [];
  await collectSessionFiles(sessionsDir, 0, files);
  return files.length > 0;
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildSessionWindow(
  raw: z.infer<typeof sessionWindowSchema> | null | undefined,
  isPrimary: boolean,
  scope?: { id: string; label: string },
  summary = true,
): UsageWindow | null {
  if (!raw || raw.used_percent === undefined) return null;
  const durationSeconds =
    raw.limit_window_seconds !== undefined && raw.limit_window_seconds > 0
      ? raw.limit_window_seconds
      : raw.window_minutes !== undefined && raw.window_minutes > 0
        ? raw.window_minutes * 60
        : null;
  const usedPct = clampPct(raw.used_percent);
  const resetsAt = toIsoTimestamp(raw.resets_at ?? raw.reset_at);
  return windowFromReportedDuration({
    durationSeconds,
    unknown: {
      id: isPrimary ? "unknown_primary" : "unknown_secondary",
      label: isPrimary ? "Primary limit" : "Secondary limit",
      shortLabel: "",
    },
    scope,
    summary,
    utilizationPct: usedPct,
    resetsAt,
    tone: toneFromUsedPct(usedPct),
  });
}

function parseSessionRateLimitsLine(
  line: string,
  entry: SessionFileEntry,
  sessionsDir: string,
  options: SessionSnapshotOptions,
): ParsedSessionSnapshot | null {
  if (!line.includes("rate_limits")) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return null;

  const record = obj as Record<string, unknown>;
  const payload =
    record.payload !== null &&
    typeof record.payload === "object" &&
    !Array.isArray(record.payload)
      ? (record.payload as Record<string, unknown>)
      : null;

  const rawRateLimits = payload?.rate_limits ?? record.rate_limits;
  if (!rawRateLimits) return null;

  const parsed = sessionRateLimitsSchema.safeParse(rawRateLimits);
  if (!parsed.success) return null;

  const data = parsed.data;
  const recordAccountId =
    readOptionalString(data.account_id) ??
    readOptionalString(payload?.account_id) ??
    readOptionalString(record.account_id);
  if (
    recordAccountId &&
    options.expectedAccountId &&
    recordAccountId !== options.expectedAccountId
  ) {
    return null;
  }

  const recordTimestampIso = toIsoTimestamp(
    typeof record.timestamp === "string" || typeof record.timestamp === "number"
      ? record.timestamp
      : undefined,
  );
  const isExplicitlyMatchedAccount = Boolean(
    recordAccountId && options.expectedAccountId && recordAccountId === options.expectedAccountId,
  );

  if (options.minObservedAtMs !== undefined && !isExplicitlyMatchedAccount) {
    // After an account switch, never use file mtime to prove ownership of an unattributed record;
    // require an explicit record-level timestamp strictly after the switch.
    if (!recordTimestampIso) {
      return null;
    }
    const recordObservedMs = Date.parse(recordTimestampIso);
    if (!Number.isFinite(recordObservedMs) || recordObservedMs <= options.minObservedAtMs) {
      return null;
    }
  }

  const observedAt = recordTimestampIso ?? toIsoTimestamp(entry.mtimeMs);
  const observedAtMs = recordTimestampIso ? Date.parse(recordTimestampIso) : entry.mtimeMs;

  const limitId = data.limit_id?.trim() || null;
  const limitName = data.limit_name?.trim() || null;
  const isDefaultBucket = !limitId || limitId === "codex";
  const scope = isDefaultBucket
    ? undefined
    : { id: `limit:${encodeURIComponent(limitId)}`, label: limitName || limitId };

  const windows: UsageWindow[] = [];
  const primary = buildSessionWindow(data.primary, true, scope, isDefaultBucket);
  if (primary) windows.push(primary);
  const secondary = buildSessionWindow(data.secondary, false, scope, isDefaultBucket);
  if (secondary) windows.push(secondary);

  if (data.individual_limit) {
    const ind = data.individual_limit;
    const usedPct =
      ind.used_percent !== undefined
        ? clampPct(ind.used_percent)
        : ind.remaining_percent !== undefined
          ? clampPct(100 - ind.remaining_percent)
          : undefined;
    if (usedPct !== undefined) {
      windows.push({
        id: "individual_limit",
        label: "Individual spend limit",
        summary: true,
        usedPct,
        remainingPct:
          ind.remaining_percent !== undefined
            ? clampPct(ind.remaining_percent)
            : Math.max(0, 100 - usedPct),
        resetsAt: toIsoTimestamp(ind.resets_at ?? ind.reset_at),
        tone: toneFromUsedPct(usedPct),
      });
    }
  }

  const balances: UsageBalance[] = [];
  if (data.credits?.balance !== undefined) {
    balances.push({
      id: "credits",
      label: "Credits",
      shortLabel: "cr",
      remaining: data.credits.balance,
      unit: "credits",
      tone: balanceToneFromRemaining(data.credits.balance),
    });
  }

  if (windows.length === 0 && balances.length === 0) {
    return null;
  }

  const planLabel = data.plan_type?.trim() || undefined;
  return {
    isDefaultBucket,
    observedAtMs,
    mtimeMs: entry.mtimeMs,
    sourceFile: path.relative(sessionsDir, entry.fullPath),
    report: {
      status: "available",
      ...(planLabel ? { planLabel } : {}),
      ...(observedAt ? { observedAt } : {}),
      windows,
      balances,
      details: [],
    },
  };
}

function isNewerCandidate(
  candidate: ParsedSessionSnapshot,
  currentBest: ParsedSessionSnapshot | null,
): boolean {
  if (!currentBest) return true;
  if (candidate.observedAtMs !== currentBest.observedAtMs) {
    return candidate.observedAtMs > currentBest.observedAtMs;
  }
  return candidate.mtimeMs > currentBest.mtimeMs;
}

async function scanFileForLatestRateLimits(
  entry: SessionFileEntry,
  sessionsDir: string,
  options: SessionSnapshotOptions,
): Promise<{
  defaultBucket: ParsedSessionSnapshot | null;
  anyBucket: ParsedSessionSnapshot | null;
}> {
  let handle;
  try {
    handle = await open(entry.fullPath, "r");
  } catch {
    return { defaultBucket: null, anyBucket: null };
  }

  let defaultBucket: ParsedSessionSnapshot | null = null;
  let anyBucket: ParsedSessionSnapshot | null = null;
  try {
    const info = await handle.stat();
    const totalSize = info.size;
    if (totalSize <= 0) {
      return { defaultBucket: null, anyBucket: null };
    }

    const minOffset = Math.max(0, totalSize - MAX_SCAN_BYTES_PER_FILE);
    let end = totalSize;
    let trailingPartial = "";

    while (end > minOffset) {
      const start = Math.max(minOffset, end - TAIL_CHUNK_BYTES);
      const length = end - start;
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, start);
      if (bytesRead <= 0) break;

      const chunkText = buf.subarray(0, bytesRead).toString("utf8") + trailingPartial;
      const firstNewline = chunkText.indexOf("\n");

      let scannableText: string;
      if (start > 0) {
        if (firstNewline === -1) {
          trailingPartial = chunkText;
          end = start;
          continue;
        }
        trailingPartial = chunkText.slice(0, firstNewline);
        scannableText = chunkText.slice(firstNewline + 1);
      } else {
        trailingPartial = "";
        scannableText = chunkText;
      }

      const lines = scannableText.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim();
        if (!line) continue;
        const parsed = parseSessionRateLimitsLine(line, entry, sessionsDir, options);
        if (!parsed) continue;
        if (parsed.isDefaultBucket) {
          if (isNewerCandidate(parsed, defaultBucket)) {
            defaultBucket = parsed;
          }
        } else if (isNewerCandidate(parsed, anyBucket)) {
          anyBucket = parsed;
        }
      }

      end = start;
    }

    return { defaultBucket, anyBucket };
  } catch {
    return { defaultBucket, anyBucket };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readLatestSessionSnapshot(
  codexHomeInput: string,
  options: SessionSnapshotOptions = {},
): Promise<SessionSnapshot | null> {
  const codexHome = path.resolve(codexHomeInput);
  const sessionsDir = path.join(codexHome, "sessions");
  const files: SessionFileEntry[] = [];
  await collectSessionFiles(sessionsDir, 0, files);
  if (files.length === 0) return null;

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const candidates = files.slice(0, MAX_FILES_TO_INSPECT);

  let bestDefault: ParsedSessionSnapshot | null = null;
  let bestFallback: ParsedSessionSnapshot | null = null;

  for (const file of candidates) {
    const result = await scanFileForLatestRateLimits(file, sessionsDir, options);
    if (result.defaultBucket && isNewerCandidate(result.defaultBucket, bestDefault)) {
      bestDefault = result.defaultBucket;
    }
    if (result.anyBucket && isNewerCandidate(result.anyBucket, bestFallback)) {
      bestFallback = result.anyBucket;
    }
  }

  const chosen = bestDefault ?? bestFallback;
  return chosen ? { report: chosen.report, sourceFile: chosen.sourceFile } : null;
}
