import { createLeanHostClient, parseHostTarget } from "@getpaseo/client/node/lean";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const DEFAULT_LOCAL_LISTEN = "127.0.0.1:6767";
const BOOT_INSTANT_TOLERANCE_MS = 5000;

export interface LocalDaemonConnection {
  readonly target: string;
  readonly localCredential?: string;
}

export interface ResolveLocalDaemonConnectionOptions {
  readonly isPidRunning?: (pid: number) => boolean;
  readonly nowMs?: () => number;
  readonly uptimeSeconds?: () => number;
  readonly currentBootId?: () => string | null;
}

export interface LocalAttentionClient {
  connect(): Promise<void>;
  clearAgentAttention(agentId: string): Promise<void>;
  close(): Promise<void>;
}

export interface ClearLocalAttentionOptions {
  readonly signal?: AbortSignal;
  readonly paseoHome?: string;
  readonly connectTimeoutMs?: number;
  readonly resolveConnection?: () => Promise<LocalDaemonConnection>;
  readonly createClient?: (conn: LocalDaemonConnection, connectTimeoutMs: number) => LocalAttentionClient;
}

function normalizeWildcardListenTarget(candidate: string): string {
  const bareNormalized = candidate.replace(/^(?:0\.0\.0\.0|\[::\]):(\d+)$/, "127.0.0.1:$1");
  return bareNormalized.replace(
    /^((?:wss?|tcp):\/\/)(?:0\.0\.0\.0|\[::\])(?=(?::\d+)?(?:\/|$))/i,
    "$1127.0.0.1",
  );
}

function isPreferredLocalTarget(target: string): boolean {
  const lower = target.toLowerCase();
  if (
    target.startsWith("/") ||
    lower.startsWith("unix://") ||
    lower.startsWith("pipe://") ||
    lower.startsWith("\\\\.\\pipe\\") ||
    lower.startsWith("127.0.0.1:") ||
    lower.startsWith("localhost:") ||
    lower.startsWith("[::1]:")
  ) {
    return true;
  }
  return /^(?:wss?|tcp):\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(target);
}

/**
 * Splits a comma-separated Paseo `listen` string and picks a local loopback/socket endpoint,
 * normalizing `0.0.0.0` and `[::]` wildcards to `127.0.0.1` for client connectivity on Windows.
 */
export function pickLocalListenTarget(rawListen: string | null | undefined): string | null {
  if (!rawListen || typeof rawListen !== "string") {
    return null;
  }

  const candidates = rawListen
    .split(",")
    .map((entry) => normalizeWildcardListenTarget(entry.trim()))
    .filter(Boolean);

  if (candidates.length === 0) {
    return null;
  }

  return candidates.find(isPreferredLocalTarget) ?? candidates[0];
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function defaultIsPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === "object" && "code" in err && err.code === "EPERM");
  }
}

let cachedBootId: string | null | undefined;

function defaultCurrentBootId(): string | null {
  if (cachedBootId === undefined) {
    try {
      cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
    } catch {
      cachedBootId = null;
    }
  }
  return cachedBootId;
}

interface BootCheckContext {
  readonly nowMs: () => number;
  readonly uptimeSeconds: () => number;
  readonly currentBootId: () => string | null;
}

function isWrittenDuringThisBoot(record: Record<string, unknown>, ctx: BootCheckContext): boolean {
  const recordBootId = readNonEmptyString(record.bootId);
  const thisBootId = ctx.currentBootId();
  if (recordBootId && thisBootId) {
    return recordBootId === thisBootId;
  }

  const startedAt = readNonEmptyString(record.startedAt);
  if (!startedAt) {
    return true;
  }
  const stamped = Date.parse(startedAt);
  if (Number.isNaN(stamped)) {
    return true;
  }
  return stamped >= ctx.nowMs() - ctx.uptimeSeconds() * 1000 - BOOT_INSTANT_TOLERANCE_MS;
}

function isLiveStampedRecord(
  record: Record<string, unknown>,
  isPidRunning: (pid: number) => boolean,
  bootCtx: BootCheckContext,
): boolean {
  if (!isPositiveInteger(record.pid)) {
    return false;
  }
  if (!isWrittenDuringThisBoot(record, bootCtx)) {
    return false;
  }
  return isPidRunning(record.pid);
}

async function readUtf8IfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function readJsonObjectIfExists(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readUtf8IfExists(filePath);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function resolveWorkerOwnerEndpoint(
  home: string,
  pidLock: Record<string, unknown>,
  isPidRunning: (pid: number) => boolean,
  bootCtx: BootCheckContext,
): Promise<string | null> {
  if (!isPositiveInteger(pidLock.pid)) {
    return null;
  }
  const listen = readNonEmptyString(pidLock.listen);
  const serverId = readNonEmptyString(pidLock.serverId);
  if (!listen || !serverId) {
    return null;
  }

  const workerRecord = await readJsonObjectIfExists(path.join(home, "worker-owner-endpoint.json"));
  if (!workerRecord) {
    return null;
  }

  const ownerEndpoint = readNonEmptyString(workerRecord.ownerEndpoint);
  if (
    !ownerEndpoint ||
    workerRecord.supervisorPid !== pidLock.pid ||
    workerRecord.serverId !== serverId ||
    !isLiveStampedRecord(workerRecord, isPidRunning, bootCtx)
  ) {
    return null;
  }

  return ownerEndpoint;
}

/**
 * Resolves the local Paseo daemon connection target from `PASEO_HOME`:
 * 1. Prefer the local owner IPC endpoint (`ownerEndpoint` in a live `paseo.pid`, or a live
 *    `worker-owner-endpoint.json` when an older supervisor omitted it from `paseo.pid`),
 *    which authenticates locally on Paseo >= 0.21.4 both with and without daemon passwords.
 * 2. Fall back to `paseo.pid` / `config.json` `listen` + optional legacy `local-credential`
 *    for older Paseo daemons (< 0.21.4) or unprotected local listeners.
 */
export async function resolveLocalDaemonConnection(
  paseoHome?: string,
  options?: ResolveLocalDaemonConnectionOptions,
): Promise<LocalDaemonConnection> {
  const home = paseoHome?.trim() || process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  const isPidRunning = options?.isPidRunning ?? defaultIsPidRunning;
  const bootCtx: BootCheckContext = {
    nowMs: options?.nowMs ?? Date.now,
    uptimeSeconds: options?.uptimeSeconds ?? os.uptime,
    currentBootId: options?.currentBootId ?? defaultCurrentBootId,
  };

  const rawPidRecord = await readJsonObjectIfExists(path.join(home, "paseo.pid"));
  const hasPidField = Boolean(rawPidRecord && "pid" in rawPidRecord && rawPidRecord.pid !== undefined);
  let activePidRecord: Record<string, unknown> | null = rawPidRecord;
  let hasVerifiedLivePid = false;
  if (rawPidRecord && hasPidField) {
    if (isLiveStampedRecord(rawPidRecord, isPidRunning, bootCtx)) {
      hasVerifiedLivePid = true;
    } else {
      activePidRecord = null;
    }
  }

  if (activePidRecord && hasVerifiedLivePid) {
    const ownerEndpoint =
      readNonEmptyString(activePidRecord.ownerEndpoint) ??
      (await resolveWorkerOwnerEndpoint(home, activePidRecord, isPidRunning, bootCtx));
    if (ownerEndpoint) {
      return { target: ownerEndpoint };
    }
  }

  const pidTarget =
    activePidRecord && typeof activePidRecord.listen === "string"
      ? pickLocalListenTarget(activePidRecord.listen)
      : null;

  let configTarget = pidTarget;
  if (!configTarget) {
    const configRecord = await readJsonObjectIfExists(path.join(home, "config.json"));
    const daemon = configRecord?.daemon;
    const rawListen =
      daemon && typeof daemon === "object" && !Array.isArray(daemon) && "listen" in daemon
        ? (daemon as { listen?: unknown }).listen
        : null;
    configTarget = typeof rawListen === "string" ? pickLocalListenTarget(rawListen) : null;
  }

  let localCredential: string | undefined;
  try {
    const rawCred = await readUtf8IfExists(path.join(home, "local-credential"));
    const trimmed = rawCred?.trim();
    if (trimmed) {
      localCredential = trimmed;
    }
  } catch {
    localCredential = undefined;
  }

  return {
    target: configTarget ?? DEFAULT_LOCAL_LISTEN,
    ...(localCredential ? { localCredential } : {}),
  };
}

function runWithAbort<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  if (signal?.aborted) {
    onAbort?.();
    return Promise.reject(new Error("clear_agent_attention 已取消"));
  }

  let promise: Promise<T>;
  try {
    promise = operation();
  } catch (err) {
    return Promise.reject(err);
  }

  if (!signal) {
    return promise;
  }

  if (signal.aborted) {
    onAbort?.();
    promise.catch(() => {});
    return Promise.reject(new Error("clear_agent_attention 已取消"));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener("abort", handleAbort);
    };
    const handleAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      onAbort?.();
      reject(new Error("clear_agent_attention 已取消"));
    };

    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * `ws@8.x` clears user-supplied `socketPath` unless the URL uses `ws+unix:`, so
 * `@getpaseo/client@0.19.2`'s `pipe://` / `\\.\pipe\...` transport falls back to
 * `localhost:80/ws`. Routing IPC sockets through a dedicated `http.Agent` that dials
 * `net.connect(socketPath)` fixes Windows named pipes and POSIX sockets on both
 * `@getpaseo/client@0.19.2` and newer releases without altering TCP targets.
 */
class LocalIpcWebSocketAgent extends http.Agent {
  private readonly socketPath: string;

  constructor(socketPath: string) {
    super({ keepAlive: false });
    this.socketPath = socketPath;
  }

  createConnection(
    _options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: net.Socket) => void,
  ): net.Socket {
    const socket = net.connect(this.socketPath);
    if (typeof callback === "function") {
      callback(null, socket);
    }
    return socket;
  }
}

function resolveIpcSocketPath(target: string): string | null {
  const parsed = parseHostTarget(target);
  if (parsed.kind !== "socket" || !parsed.socketPath) {
    return null;
  }
  return parsed.socketPath.replace(/^~(?=\/)/, os.homedir());
}

/**
 * Connects briefly to the local Paseo daemon and sends a `clear_agent_attention` wire request.
 */
export async function clearLocalAgentAttention(
  agentId: string,
  options?: ClearLocalAttentionOptions,
): Promise<void> {
  if (options?.signal?.aborted) {
    throw new Error("clear_agent_attention 已取消");
  }

  const resolveConn =
    options?.resolveConnection ?? (() => resolveLocalDaemonConnection(options?.paseoHome));
  const conn = await runWithAbort(resolveConn, options?.signal);

  if (options?.signal?.aborted) {
    throw new Error("clear_agent_attention 已取消");
  }

  const connectTimeoutMs = options?.connectTimeoutMs ?? 5000;
  let ipcAgent: http.Agent | null = null;
  let client: LocalAttentionClient;
  if (options?.createClient) {
    client = options.createClient(conn, connectTimeoutMs);
  } else {
    const ipcSocketPath = resolveIpcSocketPath(conn.target);
    if (ipcSocketPath) {
      ipcAgent = new LocalIpcWebSocketAgent(ipcSocketPath);
    }
    const transportConnection = ipcAgent ? "ws://localhost/ws" : conn.target;
    client = createLeanHostClient(transportConnection, {
      clientId: `paseo-session-policy-${randomUUID()}`,
      clientType: "cli",
      ...(ipcAgent ? { webSocketAgent: () => ipcAgent! } : {}),
      ...(conn.localCredential ? { localCredential: () => conn.localCredential } : {}),
      reconnect: { enabled: false },
      livenessHeartbeat: false,
      connectTimeoutMs,
    });
  }

  let closed = false;
  const closeOnce = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    try {
      await client.close().catch(() => {});
    } finally {
      ipcAgent?.destroy();
    }
  };

  const abortClose = () => {
    void closeOnce();
  };

  try {
    await runWithAbort(() => client.connect(), options?.signal, abortClose);
    await runWithAbort(() => client.clearAgentAttention(agentId), options?.signal, abortClose);
  } finally {
    await closeOnce();
  }
}
