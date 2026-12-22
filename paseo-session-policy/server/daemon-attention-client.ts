import { createLeanHostClient } from "@getpaseo/client/node/lean";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DEFAULT_LOCAL_LISTEN = "127.0.0.1:6767";

export interface LocalDaemonConnection {
  readonly target: string;
  readonly localCredential?: string;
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

async function readListenFromJson(filePath: string, readListen: (parsed: unknown) => unknown): Promise<string | null> {
  try {
    const raw = await readUtf8IfExists(filePath);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    const listen = readListen(parsed);
    return typeof listen === "string" ? pickLocalListenTarget(listen) : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the local Paseo daemon listen target and optional `local-credential` token from `PASEO_HOME`.
 */
export async function resolveLocalDaemonConnection(paseoHome?: string): Promise<LocalDaemonConnection> {
  const home = paseoHome?.trim() || process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");

  const pidTarget = await readListenFromJson(path.join(home, "paseo.pid"), (parsed) =>
    parsed && typeof parsed === "object" && "listen" in parsed
      ? (parsed as { listen?: unknown }).listen
      : null,
  );
  const configTarget =
    pidTarget ??
    (await readListenFromJson(path.join(home, "config.json"), (parsed) => {
      if (!parsed || typeof parsed !== "object" || !("daemon" in parsed)) {
        return null;
      }
      const daemon = (parsed as { daemon?: unknown }).daemon;
      return daemon && typeof daemon === "object" && "listen" in daemon
        ? (daemon as { listen?: unknown }).listen
        : null;
    }));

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
  const client: LocalAttentionClient = options?.createClient
    ? options.createClient(conn, connectTimeoutMs)
    : createLeanHostClient(conn.target, {
        clientId: `paseo-session-policy-${randomUUID()}`,
        clientType: "cli",
        localCredential: () => conn.localCredential,
        reconnect: { enabled: false },
        livenessHeartbeat: false,
        connectTimeoutMs,
      });

  let closed = false;
  const closeOnce = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await client.close().catch(() => {});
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
