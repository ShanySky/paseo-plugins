import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeModelId } from "../shared/pricing";
import { AGENT_IDS, AGENT_LABELS, DEFAULT_ARCHIVE_RETENTION_DAYS, customModelPriceSchema, dashboardConfigSchema } from "../shared/usage";
import type { CustomModelPriceConfig, UsageAgentReport, UsageAgentSetItem, UsageAgentToggle, UsageGranularity, UsageHostForm, UsageHostListItem, UsagePrefs, UsageRangeKey, UsageReport } from "../shared/usage";
import { buildAgentReport, buildReport, type HostView } from "./report";
import { setServerLocale, st } from "./i18n";
import { applyHostForms, readHostsFile, writeHostsFile } from "./remote/hosts-file";
import { pullHost, testHost, type HostConfig } from "./remote/ssh";
import { AGY } from "./scan/agy";
import { scanAll } from "./scan/scanner";
import { emptyState, loadState, pluginDataDir, pruneArchivedHistory, pruneSessions, sanitizeBuckets as sanitizeStateBuckets, sanitizeSessions as sanitizeStateSessions, type CallRecord, type RemoteHostState, type ScanState } from "./scan/state";
import { num } from "./scan/util";

export interface UsageService {
  report(range: UsageRangeKey, origin?: string, custom?: { from?: string; to?: string }, granularity?: UsageGranularity): Promise<UsageReport>;
  agentReport(agent: string, range: UsageRangeKey, origin?: string, custom?: { from?: string; to?: string }, granularity?: UsageGranularity): Promise<UsageAgentReport>;
  agentsGet(): Promise<{ agents: UsageAgentToggle[] }>;
  agentsSet(agents: UsageAgentSetItem[]): Promise<{ saved: boolean; error: string | null }>;
  prefsGet(locale?: "zh" | "en"): Promise<UsagePrefs>;
  prefsSet(prefs: UsagePrefs): Promise<{ saved: boolean; error: string | null }>;
  refresh(): Promise<{ started: boolean }>;
  hostsList(): Promise<{ hosts: UsageHostListItem[] }>;
  hostsSet(forms: UsageHostForm[]): Promise<{ saved: boolean; error: string | null }>;
  hostTest(form: UsageHostForm): Promise<{ ok: boolean; detail: string }>;
  markDirty(): void;
  stop(): Promise<void>;
}

type ScanReason = "startup" | "turn" | "manual" | "periodic" | "config";

const DIRTY_SCAN_MIN_INTERVAL_MS = 2 * 60_000;
const STARTUP_IDLE_SCAN_DELAY_MS = 45_000;
const REPORT_CACHE_MAX = 64;
const REPORT_CACHE_TTL_MS = 60_000;
const STOP_WAIT_MS = 1_500;
const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Local-only atomic state save (keeps shared server/scan/state.ts untouched so SSH collector is unaffected).
async function saveStateLocal(dir: string, state: ScanState, isStopped: () => boolean): Promise<void> {
  if (isStopped()) return;
  pruneSessions(state.sessions);
  for (const host of Object.values(state.hosts ?? {})) if (host?.sessions) pruneSessions(host.sessions);
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
  const file = join(dir, "state.json");
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    let lastError: unknown;
    for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
      if (isStopped()) {
        await unlink(temporary).catch(() => {});
        return;
      }
      try {
        await rename(temporary, file);
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (!code || !TRANSIENT_FS_CODES.has(code) || attempt === RENAME_RETRY_DELAYS_MS.length || isStopped()) {
          break;
        }
        await sleep(RENAME_RETRY_DELAYS_MS[attempt]!);
      }
    }
    if (lastError !== undefined) throw lastError;
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  await chmod(dir, 0o700).catch(() => {});
}

interface Projection {
  generatedAt?: unknown;
  node?: unknown;
  buckets?: unknown;
  sessions?: unknown;
  recent?: unknown;
}

const HOST_MIN_INTERVAL_MS = 10 * 60 * 1000;
const HOSTS_FILE = "hosts.json";
const AGENTS_FILE = "agents.json";
const PREFS_FILE = "prefs.json";
const AGENT_ORDER = AGENT_IDS;

/** Agents included in statistics and scanning. */
function defaultAgentsConfig(): Record<string, boolean> {
  const config: Record<string, boolean> = {};
  for (const id of AGENT_ORDER) config[id] = true;
  return config;
}

function defaultPrefs(): UsagePrefs {
  return { language: "auto", refreshMinutes: 30, coCreateDismissed: false };
}

const RANGE_VALUES = new Set(["24h", "today", "7d", "30d", "12w", "12m", "custom"]);
const GRANULARITY_VALUES = new Set(["hour", "day", "week", "month"]);

function sanitizeCustomPrices(raw: unknown): CustomModelPriceConfig[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byKey = new Map<string, CustomModelPriceConfig>();
  for (const item of raw) {
    if (byKey.size >= 100) break;
    const parsed = customModelPriceSchema.safeParse(item);
    if (!parsed.success) continue;
    const entry = parsed.data;
    const key = normalizeModelId(entry.model);
    if (!key) continue;
    const clean: CustomModelPriceConfig = { model: entry.model.trim() };
    const mapTo = entry.mapTo?.trim();
    if (mapTo) clean.mapTo = mapTo;
    if (entry.input !== undefined) clean.input = entry.input;
    if (entry.output !== undefined) clean.output = entry.output;
    if (entry.cacheRead !== undefined) clean.cacheRead = entry.cacheRead;
    if (entry.cacheWrite !== undefined) clean.cacheWrite = entry.cacheWrite;
    if (!clean.mapTo && clean.input === undefined && clean.output === undefined && clean.cacheRead === undefined && clean.cacheWrite === undefined) {
      continue;
    }
    byKey.set(key, clean);
  }
  const list = [...byKey.values()];
  return list.length > 0 ? list : undefined;
}

function sanitizePrefs(raw: unknown): UsagePrefs {
  const next = defaultPrefs();
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (record.language === "auto" || record.language === "zh" || record.language === "en") next.language = record.language;
    if (typeof record.refreshMinutes === "number" && Number.isFinite(record.refreshMinutes)) {
      const minutes = Math.round(record.refreshMinutes);
      if (minutes >= 0 && minutes <= 1440) next.refreshMinutes = minutes;
    }
    if (record.coCreateDismissed === true) next.coCreateDismissed = true;
    if (typeof record.localAlias === "string") {
      const alias = record.localAlias.trim().slice(0, 40);
      if (alias) next.localAlias = alias;
    }
    if (typeof record.defaultRange === "string" && RANGE_VALUES.has(record.defaultRange)) {
      next.defaultRange = record.defaultRange as UsageRangeKey;
    }
    if (typeof record.defaultGranularity === "string" && GRANULARITY_VALUES.has(record.defaultGranularity)) {
      next.defaultGranularity = record.defaultGranularity as UsageGranularity;
    }
    if (typeof record.monthlyBudgetUsd === "number" && Number.isFinite(record.monthlyBudgetUsd)) {
      next.monthlyBudgetUsd = Math.max(0, Math.min(1_000_000_000, record.monthlyBudgetUsd));
    }
    if (typeof record.archiveRetentionDays === "number" && Number.isFinite(record.archiveRetentionDays)) {
      const days = Math.round(record.archiveRetentionDays);
      if (days >= 0 && days <= 3650) next.archiveRetentionDays = days;
    }
    const customPrices = sanitizeCustomPrices(record.customModelPrices);
    if (customPrices) next.customModelPrices = customPrices;
    if (record.dashboard) {
      const parsed = dashboardConfigSchema.safeParse(record.dashboard);
      if (parsed.success) next.dashboard = parsed.data;
    }
  }
  return next;
}

function sanitizeRecent(raw: unknown): Record<string, CallRecord[]> {
  const recent: Record<string, CallRecord[]> = {};
  if (!raw || typeof raw !== "object") return recent;
  for (const [harness, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const records: CallRecord[] = [];
    for (const item of list.slice(-400)) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      records.push({
        t: num(record.t),
        m: typeof record.m === "string" ? record.m : "",
        p: typeof record.p === "string" ? record.p : "",
        s: typeof record.s === "string" ? record.s : "",
        i: num(record.i),
        o: num(record.o),
        cr: num(record.cr),
        cw: num(record.cw),
        rz: num(record.rz),
        cost: num(record.cost),
        credits: num(record.credits),
        id: typeof record.id === "string" ? record.id : undefined,
      });
    }
    recent[harness] = records;
  }
  return recent;
}

function parseProjection(text: string): Projection | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Projection) : null;
  } catch {
    return null;
  }
}

export function createUsageService(): UsageService {
  const dir = pluginDataDir();
  let state: ScanState = emptyState();
  let scanning = false;
  let dirty = false;
  let stopped = false;
  let done = 0;
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let scheduledAt = Number.POSITIVE_INFINITY;
  let pendingScanReason: ScanReason | null = null;
  let lastScanAttemptAt = 0;
  let lastScanFinishedAt = 0;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let scheduledRefreshMinutes: number | null = null;
  let prefs: UsagePrefs = defaultPrefs();
  let prefsAt = 0;
  let prefsRead: Promise<UsagePrefs> | null = null;
  let prefsWrite: Promise<void> = Promise.resolve();
  let hostConfigs: HostConfig[] = [];
  let hostConfigsAt = 0;
  let agentsConfig: Record<string, boolean> = defaultAgentsConfig();
  let agentsConfigAt = 0;
  const pullingHosts = new Set<string>();

  // Bounded in-memory cache for report() / agentReport(); cleared on any state/config mutation.
  let cacheVersion = 0;
  const reportCache = new Map<string, { version: number; expiresAt: number; value: UsageReport }>();
  const agentReportCache = new Map<string, { version: number; expiresAt: number; value: UsageAgentReport }>();

  const bumpCacheVersion = () => {
    cacheVersion += 1;
    reportCache.clear();
    agentReportCache.clear();
  };

  function cacheGet<T>(map: Map<string, { version: number; expiresAt: number; value: T }>, key: string): T | null {
    const entry = map.get(key);
    if (!entry) return null;
    if (entry.version !== cacheVersion || entry.expiresAt <= Date.now()) {
      map.delete(key);
      return null;
    }
    return entry.value;
  }

  function cacheSet<T>(map: Map<string, { version: number; expiresAt: number; value: T }>, key: string, value: T): void {
    if (map.has(key)) map.delete(key);
    while (map.size >= REPORT_CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    map.set(key, { version: cacheVersion, expiresAt: Date.now() + REPORT_CACHE_TTL_MS, value });
  }

  // Recoverable single-writer queue coalescing overlapping checkpoint saves.
  let startupReportTriggered = false;
  let saveInFlight: Promise<void> | null = null;
  let checkpointQueued = false;
  let finalWaiters: Array<() => void> = [];

  function runSaveLoop(): Promise<void> {
    if (saveInFlight) return saveInFlight;
    saveInFlight = (async () => {
      while ((checkpointQueued || finalWaiters.length > 0)) {
        const waiters = finalWaiters;
        finalWaiters = [];
        checkpointQueued = false;
        if (!stopped) {
          try {
            await saveStateLocal(dir, state, () => stopped);
          } catch (error) {
            console.error("[agent-usage] state save failed", error);
          }
        }
        for (const resolve of waiters) resolve();
      }
    })().finally(() => {
      saveInFlight = null;
      if (!stopped && (checkpointQueued || finalWaiters.length > 0)) {
        void runSaveLoop();
      }
    });
    return saveInFlight;
  }

  function enqueueSave(kind: "checkpoint" | "final"): Promise<void> {
    if (stopped) return Promise.resolve();
    if (kind === "checkpoint") {
      checkpointQueued = true;
      return runSaveLoop();
    }
    return new Promise<void>((resolve) => {
      finalWaiters.push(resolve);
      void runSaveLoop();
    });
  }

  const loaded = loadState(dir)
    .then((loadedState) => {
      state = loadedState;
      bumpCacheVersion();
    })
    .catch((error) => {
      console.error("[agent-usage] state load failed", error);
    });

  async function refreshAgentsConfig(force: boolean): Promise<Record<string, boolean>> {
    if (!force && Date.now() - agentsConfigAt < 60_000) return agentsConfig;
    agentsConfigAt = Date.now();
    const prevKey = AGENT_ORDER.map((id) => (agentsConfig[id] !== false ? "1" : "0")).join("");
    try {
      const parsed = JSON.parse(await readFile(join(dir, AGENTS_FILE), "utf8")) as Record<string, unknown>;
      const next = defaultAgentsConfig();
      for (const id of AGENT_ORDER) {
        if (typeof parsed?.[id] === "boolean") next[id] = parsed[id] as boolean;
      }
      agentsConfig = next;
    } catch {
      agentsConfig = defaultAgentsConfig();
    }
    const nextKey = AGENT_ORDER.map((id) => (agentsConfig[id] !== false ? "1" : "0")).join("");
    if (nextKey !== prevKey) bumpCacheVersion();
    return agentsConfig;
  }

  function enabledHarnesses(): ReadonlySet<string> {
    return new Set(AGENT_ORDER.filter((id) => agentsConfig[id] !== false));
  }

  async function writeAgentsConfig(config: Record<string, boolean>): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
    const file = join(dir, AGENTS_FILE);
    const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    await writeFile(temporary, JSON.stringify(config, null, 2), { mode: 0o600 });
    await rename(temporary, file);
  }

  async function refreshPrefs(force: boolean): Promise<UsagePrefs> {
    if (!force && Date.now() - prefsAt < 60_000) return prefs;
    if (prefsRead) return prefsRead;
    prefsRead = (async () => {
      const previousPriceJson = JSON.stringify(prefs.customModelPrices ?? null);
      try {
        const parsed = JSON.parse(await readFile(join(dir, PREFS_FILE), "utf8")) as unknown;
        prefs = sanitizePrefs(parsed);
      } catch {
        prefs = defaultPrefs();
      }
      if (JSON.stringify(prefs.customModelPrices ?? null) !== previousPriceJson) bumpCacheVersion();
      prefsAt = Date.now();
      applyPrefs();
      return prefs;
    })().finally(() => {
      prefsRead = null;
    });
    return prefsRead;
  }

  function applyPrefs(): void {
    if (prefs.language === "zh" || prefs.language === "en") setServerLocale(prefs.language);
    scheduleRefreshTimer();
  }

  async function writePrefs(next: UsagePrefs): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
    const file = join(dir, PREFS_FILE);
    const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    await writeFile(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
    await rename(temporary, file);
  }

  function enqueuePrefsWrite<T>(task: () => Promise<T>): Promise<T> {
    const result = prefsWrite.then(task, task);
    prefsWrite = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function prefsGet(locale?: "zh" | "en"): Promise<UsagePrefs> {
    await loaded;
    await refreshPrefs(false);
    if (prefs.language === "auto" && locale) setServerLocale(locale);
    return { ...prefs };
  }

  function prefsSet(next: UsagePrefs): Promise<{ saved: boolean; error: string | null }> {
    return enqueuePrefsWrite(async () => {
      await loaded;
      await refreshPrefs(false);
      const sanitized = sanitizePrefs(next);
      // Dismissal is permanent for this installation: an older client or a stale
      // settings snapshot must not bring the banner back.
      if (prefs.coCreateDismissed) sanitized.coCreateDismissed = true;
      try {
        await writePrefs(sanitized);
      } catch (error) {
        return { saved: false, error: st("保存失败：", "Save failed: ") + (error instanceof Error ? error.message : String(error)) };
      }
      const previousRetention = prefs.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
      prefs = sanitized;
      prefsAt = Date.now();
      applyPrefs();
      const nextRetention = prefs.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
      if (nextRetention > 0 && (previousRetention === 0 || nextRetention < previousRetention)) {
        pruneArchivedHistory(state, nextRetention);
        if (!stopped) void enqueueSave("checkpoint");
      }
      bumpCacheVersion();
      return { saved: true, error: null };
    });
  }

  /** Pull cadence for hosts follows the user's refresh setting (bounded by the 10-min default). */
  function hostDueIntervalMs(): number {
    if (prefs.refreshMinutes <= 0) return HOST_MIN_INTERVAL_MS;
    return Math.max(60_000, Math.min(HOST_MIN_INTERVAL_MS, prefs.refreshMinutes * 60_000 - 5_000));
  }

  /** (Re)creates the periodic refresh timer only when refreshMinutes actually changes. */
  function scheduleRefreshTimer(): void {
    if (stopped || prefs.refreshMinutes <= 0) {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
      scheduledRefreshMinutes = prefs.refreshMinutes;
      return;
    }
    if (refreshTimer && scheduledRefreshMinutes === prefs.refreshMinutes) return;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    scheduledRefreshMinutes = prefs.refreshMinutes;
    const intervalMs = Math.max(60_000, prefs.refreshMinutes * 60_000);
    refreshTimer = setInterval(() => {
      if (stopped) return;
      dirty = true; // bypass the freshness gate so the tick always rescans
      void startScan("periodic");
      void pullHosts(false);
    }, intervalMs);
    refreshTimer.unref?.();
  }

  async function refreshHostConfigs(force: boolean): Promise<HostConfig[]> {
    if (!force && Date.now() - hostConfigsAt < 60_000) return hostConfigs;
    hostConfigsAt = Date.now();
    hostConfigs = await readHostsFile(dir);
    return hostConfigs;
  }

  function hostViews(): HostView[] {
    return hostConfigs
      .filter((host) => host.enabled)
      .map((host) => {
        const entry = state.hosts[host.name];
        const status: HostView["status"] = pullingHosts.has(host.name) ? "pulling" : !entry ? "never" : entry.lastError ? "error" : "ok";
        return { name: host.name, target: host.target, status, lastPullAt: entry?.lastPullAt ?? null, lastError: entry?.lastError ?? null };
      });
  }

  async function pullHosts(force: boolean): Promise<void> {
    await loaded;
    await refreshPrefs(false);
    if (stopped) return;
    const retentionDays = prefs.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
    const configs = (await refreshHostConfigs(true)).filter((host) => host.enabled);
    if (configs.length === 0) return;
    const now = Date.now();
    const due = configs.filter((host) => {
      if (pullingHosts.has(host.name)) return false;
      const entry = state.hosts[host.name];
      const lastAttempt = entry?.lastAttemptAt ?? entry?.lastPullAt;
      return force || !lastAttempt || now - lastAttempt > hostDueIntervalMs();
    });
    if (due.length === 0) return;
    for (const host of due) pullingHosts.add(host.name);
    bumpCacheVersion();
    try {
      for (const host of due) {
        if (stopped) return;
        console.log(`[agent-usage] pulling host ${host.name} (${host.target})`);
        const result = await pullHost(host, dir, retentionDays);
        if (stopped) return;
        const existing = state.hosts[host.name];
        const base: RemoteHostState = existing ?? {
          target: host.target,
          buckets: {},
          recent: {},
          sessions: {},
          lastPullAt: null,
          lastAttemptAt: null,
          lastError: null,
          node: null,
          generatedAt: null,
        };
        if (result.ok) {
          const projection = parseProjection(result.stdout);
          if (!projection) {
            state.hosts[host.name] = { ...base, target: host.target, lastError: st("远端返回内容无法解析", "Remote projection could not be parsed") };
            console.warn(`[agent-usage] host ${host.name} returned an unparsable projection`);
          } else {
            const next: RemoteHostState = {
              target: host.target,
              buckets: sanitizeStateBuckets(projection.buckets),
              recent: sanitizeRecent(projection.recent),
              sessions: sanitizeStateSessions(projection.sessions),
              lastPullAt: Date.now(),
              lastAttemptAt: Date.now(),
              lastError: null,
              node: typeof projection.node === "string" ? projection.node : null,
              generatedAt: typeof projection.generatedAt === "number" ? projection.generatedAt : null,
            };
            state.hosts[host.name] = next;
            console.log(`[agent-usage] host ${host.name} pulled: ${Object.keys(next.buckets).length} buckets, ${Object.keys(next.recent).length} agents`);
          }
        } else {
          state.hosts[host.name] = { ...base, target: host.target, lastAttemptAt: Date.now(), lastError: result.error ?? st("拉取失败", "Pull failed") };
          console.warn(`[agent-usage] host ${host.name} pull failed: ${result.error ?? "unknown"}`);
        }
        bumpCacheVersion();
        await enqueueSave("final");
      }
    } finally {
      for (const host of due) pullingHosts.delete(host.name);
      bumpCacheVersion();
    }
  }

  async function startScan(reason: ScanReason): Promise<boolean> {
    await loaded;
    if (stopped || scanning) return false;
    await refreshAgentsConfig(true);
    await refreshPrefs(false);
    if (stopped || scanning) return false;
    const force = reason === "manual" || reason === "periodic" || reason === "config";
    const now = Date.now();
    // 失败后的重试（包括冷启动失败后再次 report）统一受最小冷却时间保护，避免轮询连续重扫
    if (reason === "turn" || (reason === "startup" && lastScanAttemptAt > 0)) {
      const last = Math.max(lastScanAttemptAt, lastScanFinishedAt);
      const remaining = last + DIRTY_SCAN_MIN_INTERVAL_MS - now;
      if (remaining > 0) {
        scheduleScan("turn", remaining);
        return false;
      }
    }
    const age = state.meta.lastScanAt ? now - state.meta.lastScanAt : Number.POSITIVE_INFINITY;
    // A version 13 cache may be fresh and still predate the agy scanner.
    const needsAgyScan = agentsConfig[AGY] !== false && state.recent[AGY] === undefined;
    if (!force && !dirty && !needsAgyScan && age < 5 * 60_000) return false;
    scanning = true;
    dirty = false;
    done = 0;
    total = 0;
    lastScanAttemptAt = now;
    bumpCacheVersion();
    console.log(`[agent-usage] scan started${force ? ` (${reason})` : ""} [${[...enabledHarnesses()].join(",")}]`);
    void (async () => {
      const startedAt = Date.now();
      try {
        await scanAll(
          state,
          {
            shouldStop: () => stopped,
            onProgress: (doneCount, totalCount) => {
              done = doneCount;
              total = totalCount;
            },
            onCheckpoint: () => {
              if (!stopped) void enqueueSave("checkpoint");
            },
          },
          enabledHarnesses(),
          { archiveRetentionDays: prefs.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS },
        );
        if (!stopped) {
          state.meta.lastScanAt = Date.now();
          state.meta.scanError = null;
          console.log(`[agent-usage] scan finished in ${Math.round((Date.now() - startedAt) / 1000)}s (${Object.keys(state.buckets).length} buckets)`);
        }
      } catch (error) {
        if (!stopped) {
          state.meta.scanError = error instanceof Error ? error.message : String(error);
          console.error("[agent-usage] scan failed", error);
        }
      } finally {
        scanning = false;
        lastScanFinishedAt = Date.now();
        bumpCacheVersion();
        if (!stopped) {
          await enqueueSave("final");
          if (dirty && !stopped) scheduleScan("turn", DIRTY_SCAN_MIN_INTERVAL_MS);
          if (!stopped) void pullHosts(false);
        }
      }
    })();
    return true;
  }

  function scheduleScan(reason: ScanReason, requestedDelayMs: number): void {
    if (stopped) return;
    let delayMs = Math.max(0, requestedDelayMs);
    if (reason === "turn") {
      const last = Math.max(lastScanAttemptAt, lastScanFinishedAt);
      const cooldownRemaining = last > 0 ? last + DIRTY_SCAN_MIN_INTERVAL_MS - Date.now() : 0;
      if (cooldownRemaining > delayMs) delayMs = cooldownRemaining;
    }
    const targetAt = Date.now() + delayMs;
    if (timer) {
      if (targetAt >= scheduledAt) return;
      clearTimeout(timer);
      timer = null;
    }
    scheduledAt = targetAt;
    pendingScanReason = reason;
    timer = setTimeout(() => {
      const nextReason = pendingScanReason ?? "turn";
      timer = null;
      scheduledAt = Number.POSITIVE_INFINITY;
      pendingScanReason = null;
      void startScan(nextReason);
    }, delayMs);
    timer.unref?.();
  }

  async function report(range: UsageRangeKey, origin?: string, custom?: { from?: string; to?: string }, granularity?: UsageGranularity): Promise<UsageReport> {
    await loaded;
    await refreshHostConfigs(false);
    await refreshAgentsConfig(false);
    await refreshPrefs(false);
    if (!startupReportTriggered) {
      startupReportTriggered = true;
      if (!scanning) {
        if (!state.meta.lastScanAt || dirty) {
          scheduleScan("startup", 0);
        } else {
          const age = Date.now() - state.meta.lastScanAt;
          if (age >= 5 * 60_000) scheduleScan("startup", 0);
        }
      }
      if (!stopped) void pullHosts(false);
    } else if (!state.meta.lastScanAt && !scanning) {
      if (lastScanAttemptAt === 0) scheduleScan("startup", 0);
      else scheduleScan("turn", 2_000);
    } else if (dirty && !scanning) {
      scheduleScan("turn", 2_000);
    }
    const minuteBucket = Math.floor(Date.now() / 60_000);
    const key = ["report", range, origin ?? "", custom?.from ?? "", custom?.to ?? "", granularity ?? "day", minuteBucket].join("|");
    const cached = cacheGet(reportCache, key);
    if (cached) {
      return {
        ...cached,
        scanning,
        scanDone: Math.round(done),
        scanTotal: Math.round(total),
        scanError: state.meta.scanError,
      };
    }
    const built = buildReport(
      state,
      range,
      { scanning, done, total },
      hostViews(),
      origin,
      enabledHarnesses(),
      custom,
      granularity ?? "day",
      prefs.customModelPrices,
    );
    cacheSet(reportCache, key, built);
    return built;
  }

  async function agentReport(agent: string, range: UsageRangeKey, origin?: string, custom?: { from?: string; to?: string }, granularity?: UsageGranularity): Promise<UsageAgentReport> {
    await loaded;
    await refreshAgentsConfig(false);
    await refreshPrefs(false);
    if (!startupReportTriggered) {
      startupReportTriggered = true;
      if (!scanning) {
        if (!state.meta.lastScanAt || dirty || Date.now() - state.meta.lastScanAt >= 5 * 60_000) {
          scheduleScan("startup", 0);
        }
      }
      if (!stopped) void pullHosts(false);
    } else if (dirty && !scanning) {
      scheduleScan("turn", 2_000);
    }
    const minuteBucket = Math.floor(Date.now() / 60_000);
    const key = ["agent", agent, range, origin ?? "", custom?.from ?? "", custom?.to ?? "", granularity ?? "day", minuteBucket].join("|");
    const cached = cacheGet(agentReportCache, key);
    if (cached) return cached;
    const built = buildAgentReport(
      state,
      agent,
      range,
      origin,
      enabledHarnesses(),
      custom,
      granularity ?? "day",
      prefs.customModelPrices,
    );
    cacheSet(agentReportCache, key, built);
    return built;
  }

  async function hostsList(): Promise<{ hosts: UsageHostListItem[] }> {
    await loaded;
    const hosts = await readHostsFile(dir);
    hostConfigs = hosts;
    hostConfigsAt = Date.now();
    return {
      hosts: hosts.map((host) => ({
        name: host.name,
        target: host.target,
        enabled: host.enabled,
        port: host.port ?? null,
        identityFile: host.identityFile ?? "",
        passwordCommand: host.passwordCommand ?? "",
        nodePath: host.nodePath ?? "",
        cacheDir: host.cacheDir ?? "",
        timeoutMs: host.timeoutMs ?? null,
        hasPassword: Boolean(host.password),
      })),
    };
  }

  async function hostsSet(forms: UsageHostForm[]): Promise<{ saved: boolean; error: string | null }> {
    await loaded;
    const existing = await readHostsFile(dir);
    const { hosts, error } = applyHostForms(existing, forms);
    if (error) return { saved: false, error };
    await writeHostsFile(dir, hosts);
    hostConfigs = hosts;
    hostConfigsAt = Date.now();
    const renames = new Map<string, string>();
    for (const form of forms) {
      const from = form.originalName?.trim();
      const to = form.name.trim();
      if (from && to && from !== to) renames.set(to, from);
    }
    if (renames.size > 0) {
      const moved = [...renames].flatMap(([to, from]) => {
        const entry = state.hosts[from];
        return entry ? [[to, entry] as const] : [];
      });
      for (const from of renames.values()) delete state.hosts[from];
      for (const [to, entry] of moved) state.hosts[to] = entry;
    }
    const names = new Set(hosts.filter((host) => host.enabled).map((host) => host.name));
    for (const name of Object.keys(state.hosts)) {
      if (!names.has(name)) delete state.hosts[name];
    }
    for (const host of hosts) {
      if (!host.enabled) continue;
      const previousName = renames.get(host.name) ?? host.name;
      const before = existing.find((item) => item.name === previousName);
      const changed =
        !before ||
        before.target !== host.target ||
        before.enabled !== host.enabled ||
        before.port !== host.port ||
        before.identityFile !== host.identityFile ||
        before.password !== host.password ||
        before.passwordCommand !== host.passwordCommand ||
        before.nodePath !== host.nodePath ||
        before.cacheDir !== host.cacheDir ||
        before.timeoutMs !== host.timeoutMs;
      if (changed) {
        const entry = state.hosts[host.name];
        if (entry) entry.lastAttemptAt = null;
        else
          state.hosts[host.name] = {
            target: host.target,
            buckets: {},
            recent: {},
            sessions: {},
            lastPullAt: null,
            lastAttemptAt: null,
            lastError: null,
            node: null,
            generatedAt: null,
          };
      }
    }
    bumpCacheVersion();
    if (!stopped) await enqueueSave("final");
    if (!stopped) void pullHosts(false);
    return { saved: true, error: null };
  }

  async function hostTest(form: UsageHostForm): Promise<{ ok: boolean; detail: string }> {
    await loaded;
    const existing = await readHostsFile(dir);
    const previousName = form.originalName?.trim() || form.name.trim();
    const previous = existing.find((host) => host.name === previousName);
    const { hosts, error } = applyHostForms(previous ? [previous] : [], [form]);
    if (error) return { ok: false, detail: error };
    const host = hosts[0];
    if (!host) return { ok: false, detail: st("配置不完整", "Incomplete configuration") };
    return await testHost(host, dir);
  }

  async function agentsGet(): Promise<{ agents: UsageAgentToggle[] }> {
    await loaded;
    const config = await refreshAgentsConfig(true);
    return {
      agents: AGENT_ORDER.map((id) => ({ id, label: AGENT_LABELS[id] ?? id, enabled: config[id] !== false })),
    };
  }

  async function agentsSet(agents: UsageAgentSetItem[]): Promise<{ saved: boolean; error: string | null }> {
    await loaded;
    const next = defaultAgentsConfig();
    for (const item of agents) {
      if (AGENT_ORDER.includes(item.id)) next[item.id] = item.enabled !== false;
    }
    try {
      await writeAgentsConfig(next);
    } catch (error) {
      return { saved: false, error: st("保存失败：", "Save failed: ") + (error instanceof Error ? error.message : String(error)) };
    }
    agentsConfig = next;
    agentsConfigAt = Date.now();
    bumpCacheVersion();
    dirty = true;
    if (!scanning) scheduleScan("config", 500);
    return { saved: true, error: null };
  }

  async function refresh(): Promise<{ started: boolean }> {
    const started = await startScan("manual");
    void pullHosts(true);
    return { started };
  }

  function markDirty(): void {
    dirty = true;
    if (!scanning) scheduleScan("turn", 4_000);
  }

  async function stop(): Promise<void> {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    scheduledAt = Number.POSITIVE_INFINITY;
    pendingScanReason = null;
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
    scheduledRefreshMinutes = null;
    reportCache.clear();
    agentReportCache.clear();
    // 停机后拒绝新的入队，唤醒并清理尚未开始的等待者；对在途写入最多等待 1500ms（在途 retry 也会检测 stopped 提前退出）
    checkpointQueued = false;
    const pendingWaiters = finalWaiters;
    finalWaiters = [];
    for (const resolve of pendingWaiters) resolve();
    if (saveInFlight) {
      await Promise.race([
        saveInFlight,
        new Promise<void>((resolve) => {
          const timeout = setTimeout(resolve, STOP_WAIT_MS);
          timeout.unref?.();
        }),
      ]);
    }
  }

  void loaded.then(() => {
    if (stopped) return;
    void refreshPrefs(true);
    scheduleScan("startup", STARTUP_IDLE_SCAN_DELAY_MS);
  });

  return { report, agentReport, agentsGet, agentsSet, refresh, hostsList, hostsSet, hostTest, prefsGet, prefsSet, markDirty, stop };
}
