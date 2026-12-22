import { constants } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSafeConversationId } from "./conversation-id.js";

export type TranscriptFileKind = "full" | "compact";

export const TRANSCRIPT_CANDIDATES: ReadonlyArray<{
  readonly fileName: string;
  readonly kind: TranscriptFileKind;
}> = [
  { fileName: "transcript_full.jsonl", kind: "full" },
  { fileName: "transcript.jsonl", kind: "compact" },
];

const ALLOWED_TRANSCRIPT_NAMES = new Set(TRANSCRIPT_CANDIDATES.map((item) => item.fileName));

export interface SafeResolvedTranscriptFile {
  filePath: string;
  logsDir: string;
  kind: TranscriptFileKind;
  dev: bigint;
  ino: bigint;
}

export interface SafeOpenedTranscriptFile {
  fh: FileHandle;
  stat: BigIntStats;
  filePath: string;
  logsDir: string;
  kind: TranscriptFileKind;
}

export interface SafeOpenTranscriptFsOps {
  open?: (targetPath: string, flags: number) => Promise<FileHandle>;
  resolve?: (brainRoot: string, conversationId: string) => Promise<SafeResolvedTranscriptFile | null>;
}

export function getDefaultBrainRoot(): string {
  return path.resolve(homedir(), ".gemini", "antigravity-cli", "brain");
}

export function toConversationKey(
  conversationId: string,
  caseInsensitive: boolean = process.platform === "win32",
): string {
  return caseInsensitive ? conversationId.toLowerCase() : conversationId;
}

function normalizeForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isSamePath(left: string, right: string): boolean {
  return normalizeForCompare(left) === normalizeForCompare(right);
}

export function isSameName(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function isPathInside(parentReal: string, childReal: string): boolean {
  const parent = normalizeForCompare(parentReal);
  const child = normalizeForCompare(childReal);
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export async function resolveSafeConversationLogDir(
  brainRoot: string,
  conversationId: string,
): Promise<{ brainReal: string; convReal: string; logsReal: string } | null> {
  if (!isSafeConversationId(conversationId)) return null;

  try {
    const brainReal = await realpath(brainRoot);
    const brainStat = await stat(brainReal);
    if (!brainStat.isDirectory()) return null;

    const convCandidate = path.join(brainReal, conversationId);
    const convReal = await realpath(convCandidate);
    if (
      !isPathInside(brainReal, convReal) ||
      !isSamePath(path.dirname(convReal), brainReal) ||
      !isSameName(path.basename(convReal), conversationId)
    ) {
      return null;
    }

    const sysGenCandidate = path.join(convReal, ".system_generated");
    const sysGenReal = await realpath(sysGenCandidate);
    if (
      !isPathInside(convReal, sysGenReal) ||
      !isSamePath(path.dirname(sysGenReal), convReal) ||
      !isSameName(path.basename(sysGenReal), ".system_generated")
    ) {
      return null;
    }

    const logsCandidate = path.join(sysGenReal, "logs");
    const logsReal = await realpath(logsCandidate);
    if (
      !isPathInside(sysGenReal, logsReal) ||
      !isSamePath(path.dirname(logsReal), sysGenReal) ||
      !isSameName(path.basename(logsReal), "logs")
    ) {
      return null;
    }

    const logsStat = await stat(logsReal);
    if (!logsStat.isDirectory()) return null;

    return { brainReal, convReal, logsReal };
  } catch {
    return null;
  }
}

export async function resolveSafeTranscriptFile(
  brainRoot: string,
  conversationId: string,
): Promise<SafeResolvedTranscriptFile | null> {
  const dirs = await resolveSafeConversationLogDir(brainRoot, conversationId);
  if (!dirs) return null;

  for (const candidate of TRANSCRIPT_CANDIDATES) {
    const candidatePath = path.join(dirs.logsReal, candidate.fileName);
    try {
      const fileReal = await realpath(candidatePath);
      if (
        !isPathInside(dirs.logsReal, fileReal) ||
        !isSamePath(path.dirname(fileReal), dirs.logsReal) ||
        !isSameName(path.basename(fileReal), candidate.fileName)
      ) {
        continue;
      }
      const fileStat = await stat(fileReal, { bigint: true });
      if (!fileStat.isFile()) continue;
      return {
        filePath: fileReal,
        logsDir: dirs.logsReal,
        kind: candidate.kind,
        dev: fileStat.dev,
        ino: fileStat.ino,
      };
    } catch {
      continue;
    }
  }

  return null;
}

/**
 * Opens a transcript file read-only with pre-open and post-open canonical-path + bigint (dev, ino)
 * verification, plus `O_NOFOLLOW` where the platform exposes it.
 *
 * Note: this significantly narrows the TOCTOU window between validation and open, though cross-platform
 * Node.js file APIs do not provide an atomic handle-level final-path assertion against sustained
 * adversarial directory/junction replacement.
 */
export async function openSafeTranscriptFile(
  brainRoot: string,
  conversationId: string,
  fsOps: SafeOpenTranscriptFsOps = {},
): Promise<SafeOpenedTranscriptFile | null> {
  const resolveFn = fsOps.resolve ?? resolveSafeTranscriptFile;
  const openFn = fsOps.open ?? open;

  const before = await resolveFn(brainRoot, conversationId);
  if (!before) return null;

  const noFollowFlag = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const flags = constants.O_RDONLY | noFollowFlag;

  let fh: FileHandle;
  try {
    fh = await openFn(before.filePath, flags);
  } catch {
    return null;
  }

  try {
    const st = await fh.stat({ bigint: true });
    if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino) {
      await fh.close().catch(() => {});
      return null;
    }

    const after = await resolveFn(brainRoot, conversationId);
    if (
      !after ||
      !isSamePath(after.filePath, before.filePath) ||
      after.kind !== before.kind ||
      after.dev !== st.dev ||
      after.ino !== st.ino
    ) {
      await fh.close().catch(() => {});
      return null;
    }

    return {
      fh,
      stat: st,
      filePath: before.filePath,
      logsDir: before.logsDir,
      kind: before.kind,
    };
  } catch {
    await fh.close().catch(() => {});
    return null;
  }
}

export async function validateLogAbsoluteUri(
  uri: unknown,
  brainRoot: string,
  conversationId: string,
): Promise<boolean> {
  if (uri === undefined) return true;
  if (typeof uri !== "string" || uri.trim().length === 0) return false;
  if (!isSafeConversationId(conversationId)) return false;

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  if (parsed.protocol !== "file:") return false;
  if (parsed.hostname !== "") return false;
  if (parsed.search !== "" || parsed.hash !== "") return false;

  const lowerPathname = parsed.pathname.toLowerCase();
  if (
    lowerPathname.includes("%2f") ||
    lowerPathname.includes("%5c") ||
    lowerPathname.includes("%00")
  ) {
    return false;
  }
  const segments = parsed.pathname.split("/");
  if (segments.some((segment) => segment === ".." || segment === ".")) {
    return false;
  }

  let filePath: string;
  try {
    filePath = fileURLToPath(parsed);
  } catch {
    return false;
  }

  if (
    filePath.startsWith("\\\\?\\") ||
    filePath.startsWith("\\\\.\\") ||
    filePath.startsWith("\\\\")
  ) {
    return false;
  }

  const baseName = path.basename(filePath);
  if (!ALLOWED_TRANSCRIPT_NAMES.has(process.platform === "win32" ? baseName.toLowerCase() : baseName)) {
    return false;
  }

  const actualDir = path.dirname(path.resolve(filePath));
  const expectedDir = path.resolve(brainRoot, conversationId, ".system_generated", "logs");
  if (isSamePath(actualDir, expectedDir)) {
    return true;
  }

  try {
    const brainReal = await realpath(brainRoot);
    const expectedRealDir = path.join(brainReal, conversationId, ".system_generated", "logs");
    return isSamePath(actualDir, expectedRealDir);
  } catch {
    return false;
  }
}
