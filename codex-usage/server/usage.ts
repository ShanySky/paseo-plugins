import { createHmac, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  hashAccountKey,
  unavailable,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { codexUsageInputSchema, type CodexUsageInput } from "../shared/input";
import { readCodexAuth, resolveCodexHome, type CodexAuthResult } from "./auth";
import { httpGetText, type HttpGetTextOptions, type HttpTextResponse } from "./http";
import { resolveProxyForUrl, type ProxyResolveOptions } from "./proxy";
import {
  hasCodexSessionFiles,
  readLatestSessionSnapshot,
  type SessionSnapshotOptions,
} from "./sessions";
import { parseWhamUsageResponse } from "./wham";

export const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const DEFAULT_CACHE_TTL_MS = 12 * 60 * 1000;
export const DEFAULT_HTTP_TIMEOUT_MS = 12_000;
const REQUEST_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
const MAX_CACHE_ENTRIES = 64;

const STOPPED_REPORT: UsageReport = { status: "error", error: "Codex usage source stopped" };
const STALE_ACCOUNT_REPORT: UsageReport = unavailable({
  kind: "no_quota",
  detail: "本地 ~/.codex/auth.json 已切换或登出，请刷新以加载当前账号额度。",
});

type CacheKind = "remote_ok" | "auth_expired" | "remote_cooldown";

interface CacheEntry {
  kind: CacheKind;
  authFingerprint: string | null;
  expiresAt: number;
  report: UsageReport;
}

interface StoreAccountState {
  accountKey: string;
  generation: number;
  switchedAtMs: number | null;
}

interface SnapshotGuard {
  accountKey: string;
  generation: number;
  switchedAtMs: number | null;
}

export interface CodexUsageSourceOptions {
  now?: () => number;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homedir?: () => string;
  cacheTtlMs?: number;
  timeoutMs?: number;
  readAuth?: (codexHome: string) => Promise<CodexAuthResult>;
  httpGet?: (url: string, options: HttpGetTextOptions) => Promise<HttpTextResponse>;
  resolveProxy?: (targetUrl: string, options?: ProxyResolveOptions) => Promise<string | null>;
}

function clampCacheTtlMs(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_CACHE_TTL_MS;
  }
  return value;
}

function summarizeUpstreamFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/timed out/i.test(message)) return "请求超时";
  if (/Proxy CONNECT/i.test(message) || /Proxy connection failed/i.test(message)) {
    return "本地代理连接失败";
  }
  if (/Unsupported proxy scheme/i.test(message)) return "暂不支持当前代理协议";
  if (/TLS handshake/i.test(message)) return "TLS 握手失败";
  if (/aborted/i.test(message)) return "请求已中止";
  return "网络请求失败";
}

function isChallengeResponse(response: HttpTextResponse): boolean {
  const trimmed = response.text.trimStart();
  const ct = response.contentType.toLowerCase();
  if (ct.includes("text/html") || trimmed.startsWith("<")) {
    return true;
  }
  return /cloudflare|just a moment|attention required/i.test(trimmed.slice(0, 512));
}

function withSnapshotNotice(
  report: Extract<UsageReport, { status: "available" }>,
  notice: UsageDetail,
): UsageReport {
  return {
    ...report,
    details: [notice, ...(report.details ?? [])],
  };
}

function makeCacheKey(input: CodexUsageInput): string {
  return `${path.resolve(input.codexHome)}\0${input.mode}\0${input.accountKey}`;
}

export class CodexUsageSource {
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv | Record<string, string | undefined>;
  private readonly platform: NodeJS.Platform;
  private readonly homedir: () => string;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly readAuth: (codexHome: string) => Promise<CodexAuthResult>;
  private readonly httpGet: (url: string, options: HttpGetTextOptions) => Promise<HttpTextResponse>;
  private readonly resolveProxy: (
    targetUrl: string,
    options?: ProxyResolveOptions,
  ) => Promise<string | null>;

  private readonly ephemeralSalt = randomBytes(32);
  private readonly storeAccount = new Map<string, StoreAccountState>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<UsageReport>>();
  private readonly activeControllers = new Set<AbortController>();
  private disposed = false;

  constructor(options: CodexUsageSourceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.homedir = options.homedir ?? os.homedir;
    this.cacheTtlMs = clampCacheTtlMs(options.cacheTtlMs);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.readAuth = options.readAuth ?? readCodexAuth;
    this.httpGet = options.httpGet ?? httpGetText;
    this.resolveProxy = options.resolveProxy ?? resolveProxyForUrl;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const controller of this.activeControllers) {
      try {
        controller.abort();
      } catch {
        // Ignore abort cleanup errors.
      }
    }
    this.activeControllers.clear();
    this.inFlight.clear();
    this.cache.clear();
    this.storeAccount.clear();
  }

  registration(): UsageSourceRegistration {
    return {
      id: "codex-usage",
      label: "Codex",
      icon: "icon.svg",
      providers: ["codex"],
      input: codexUsageInputSchema,
      cacheTtlMs: this.cacheTtlMs,
      discover: (scope) => this.discover(scope),
      fetch: (rawInput) => this.fetch(rawInput),
    };
  }

  private resolveAccountKey(auth: Extract<CodexAuthResult, { status: "ok" }>): string {
    if (auth.identityKind !== "anonymous" && auth.accountKey) {
      return auth.accountKey;
    }
    const mac = createHmac("sha256", this.ephemeralSalt)
      .update(auth.fingerprint)
      .digest("hex")
      .slice(0, 32);
    return `anon-${mac}`;
  }

  private trackStoreAccount(codexHome: string, accountKey: string): StoreAccountState {
    const existing = this.storeAccount.get(codexHome);
    if (!existing) {
      const initial: StoreAccountState = { accountKey, generation: 1, switchedAtMs: null };
      this.storeAccount.set(codexHome, initial);
      return initial;
    }
    if (existing.accountKey !== accountKey) {
      const switched: StoreAccountState = {
        accountKey,
        generation: existing.generation + 1,
        switchedAtMs: this.now(),
      };
      this.storeAccount.set(codexHome, switched);
      return switched;
    }
    return existing;
  }

  private isStoreGenerationCurrent(
    codexHome: string,
    expectedAccountKey: string,
    expectedGeneration: number,
  ): boolean {
    if (this.disposed) return false;
    const state = this.storeAccount.get(codexHome);
    return (
      state !== undefined &&
      state.accountKey === expectedAccountKey &&
      state.generation === expectedGeneration
    );
  }

  private async verifyStoreGeneration(
    codexHome: string,
    expectedAccountKey: string,
    expectedGeneration: number,
  ): Promise<boolean> {
    if (!this.isStoreGenerationCurrent(codexHome, expectedAccountKey, expectedGeneration)) {
      return false;
    }
    const latestAuth = await this.readAuth(codexHome);
    if (this.disposed || latestAuth.status !== "ok") {
      return false;
    }
    const latestKey = this.resolveAccountKey(latestAuth);
    const latestState = this.trackStoreAccount(codexHome, latestKey);
    return latestKey === expectedAccountKey && latestState.generation === expectedGeneration;
  }

  async discover(scope: UsageScope): Promise<UsageAccount[]> {
    if (this.disposed) return [];
    if (scope.kind === "session" && scope.provider !== "codex") {
      return [];
    }

    const effectiveEnv =
      scope.kind === "session"
        ? { ...this.env, ...scope.launch?.env, ...scope.env }
        : scope.launch?.env
          ? { ...this.env, ...scope.launch.env }
          : this.env;

    const codexHome = resolveCodexHome(effectiveEnv, this.homedir());
    const auth = await this.readAuth(codexHome);
    if (this.disposed) return [];

    if (auth.status === "ok") {
      const accountKey = this.resolveAccountKey(auth);
      this.trackStoreAccount(codexHome, accountKey);
      const input: CodexUsageInput = {
        codexHome,
        accountKey,
        mode: "auth",
      };
      return [
        {
          key: accountKey,
          harness: "Codex",
          provider: "codex",
          input,
        },
      ];
    }

    if (await hasCodexSessionFiles(codexHome)) {
      const sessionsKey = hashAccountKey(path.join(codexHome, "sessions"));
      const input: CodexUsageInput = {
        codexHome,
        accountKey: sessionsKey,
        mode: "sessions",
      };
      return [
        {
          key: sessionsKey,
          harness: "Codex",
          provider: "codex",
          input,
        },
      ];
    }

    return [];
  }

  async fetch(rawInput: unknown): Promise<UsageReport> {
    const parsed = codexUsageInputSchema.parse(rawInput);
    const codexHome = path.resolve(parsed.codexHome);
    const normalizedInput: CodexUsageInput = {
      codexHome,
      accountKey: parsed.accountKey,
      mode: parsed.mode,
    };
    const cacheKey = makeCacheKey(normalizedInput);

    if (this.disposed) {
      return STOPPED_REPORT;
    }

    const auth = await this.readAuth(codexHome);
    if (this.disposed) {
      return STOPPED_REPORT;
    }

    let snapshotGuard: SnapshotGuard | null = null;

    if (normalizedInput.mode === "auth") {
      // Preserve any existing cooldown entry in `this.cache` when auth.json is transiently unreadable
      // or switched; return unavailable immediately so stale data is never shown while cooldown holds.
      if (auth.status !== "ok") {
        return unavailable({
          kind: "no_quota",
          detail:
            auth.status === "missing"
              ? "本地 ~/.codex/auth.json 已登出或被移除，请运行 codex login 重新登录。"
              : "本地 ~/.codex/auth.json 登录态无效或暂不可读，请检查或运行 codex login 重新登录。",
        });
      }

      const resolvedKey = this.resolveAccountKey(auth);
      const state = this.trackStoreAccount(codexHome, resolvedKey);
      if (resolvedKey !== normalizedInput.accountKey) {
        return unavailable({
          kind: "no_quota",
          detail: "本地 ~/.codex/auth.json 已切换至其他账号，请刷新以加载当前账号额度。",
        });
      }

      snapshotGuard = {
        accountKey: resolvedKey,
        generation: state.generation,
        switchedAtMs: state.switchedAtMs,
      };
    }

    const currentNow = this.now();
    const cached = this.cache.get(cacheKey);

    if (cached && currentNow < cached.expiresAt) {
      const authReauthenticated =
        normalizedInput.mode === "auth" &&
        cached.kind === "auth_expired" &&
        auth.status === "ok" &&
        auth.fingerprint !== cached.authFingerprint &&
        (auth.expiresAtMs === undefined || auth.expiresAtMs > currentNow);

      if (!authReauthenticated) {
        return cached.report;
      }
    }

    const pending = this.inFlight.get(cacheKey);
    if (pending) {
      return pending;
    }

    const task = this.fetchFresh(cacheKey, normalizedInput, auth, snapshotGuard).finally(() => {
      if (this.inFlight.get(cacheKey) === task) {
        this.inFlight.delete(cacheKey);
      }
    });
    this.inFlight.set(cacheKey, task);
    return task;
  }

  private setCache(
    cacheKey: string,
    kind: CacheKind,
    authFingerprint: string | null,
    report: UsageReport,
  ): UsageReport {
    if (!this.disposed) {
      const nowMs = this.now();
      if (this.cache.size >= MAX_CACHE_ENTRIES) {
        for (const [key, entry] of this.cache) {
          if (entry.expiresAt <= nowMs) {
            this.cache.delete(key);
          }
        }
      }
      this.cache.set(cacheKey, {
        kind,
        authFingerprint,
        expiresAt: nowMs + this.cacheTtlMs,
        report,
      });
    }
    return report;
  }

  private async degradeWithSnapshot(options: {
    cacheKey: string;
    cacheKind: CacheKind;
    codexHome: string;
    auth: CodexAuthResult;
    authFingerprint: string | null;
    guard: SnapshotGuard | null;
    decorateSnapshot: (snapshot: Extract<UsageReport, { status: "available" }>) => UsageReport;
    nonSnapshotReport: UsageReport;
  }): Promise<UsageReport> {
    const {
      cacheKey,
      cacheKind,
      codexHome,
      auth,
      authFingerprint,
      guard,
      decorateSnapshot,
      nonSnapshotReport,
    } = options;

    if (
      guard &&
      !(await this.verifyStoreGeneration(codexHome, guard.accountKey, guard.generation))
    ) {
      if (this.disposed) return STOPPED_REPORT;
      // Preserve cooldown for the originating account without reading or caching post-switch snapshots.
      this.setCache(cacheKey, cacheKind, authFingerprint, nonSnapshotReport);
      return STALE_ACCOUNT_REPORT;
    }

    const expectedAccountId = auth.status === "ok" ? auth.accountId : undefined;
    const minObservedAtMs = guard?.switchedAtMs ?? this.storeAccount.get(codexHome)?.switchedAtMs ?? null;
    const snapshotOpts: SessionSnapshotOptions = {
      ...(minObservedAtMs !== null ? { minObservedAtMs } : {}),
      ...(expectedAccountId ? { expectedAccountId } : {}),
    };

    const snapshot = await readLatestSessionSnapshot(codexHome, snapshotOpts);
    if (this.disposed) return STOPPED_REPORT;

    if (
      guard &&
      !(await this.verifyStoreGeneration(codexHome, guard.accountKey, guard.generation))
    ) {
      if (this.disposed) return STOPPED_REPORT;
      this.setCache(cacheKey, cacheKind, authFingerprint, nonSnapshotReport);
      return STALE_ACCOUNT_REPORT;
    }

    if (snapshot) {
      const report = decorateSnapshot(snapshot.report);
      return this.setCache(cacheKey, cacheKind, authFingerprint, report);
    }

    return this.setCache(cacheKey, cacheKind, authFingerprint, nonSnapshotReport);
  }

  private degradeAuthIssue(
    cacheKey: string,
    codexHome: string,
    auth: CodexAuthResult,
    guard: SnapshotGuard | null,
    authFingerprint: string | null,
    noticeValue: string,
    emptyDetail: string,
  ): Promise<UsageReport> {
    return this.degradeWithSnapshot({
      cacheKey,
      cacheKind: "auth_expired",
      codexHome,
      auth,
      authFingerprint,
      guard,
      decorateSnapshot: (report) =>
        withSnapshotNotice(report, {
          id: "codex-login-required",
          label: "登录提示",
          value: noticeValue,
          tone: "warning",
        }),
      nonSnapshotReport: unavailable({
        kind: "no_quota",
        detail: emptyDetail,
      }),
    });
  }

  private degradeRemoteFailure(
    cacheKey: string,
    codexHome: string,
    auth: CodexAuthResult,
    guard: SnapshotGuard | null,
    authFingerprint: string | null,
    reason: string,
  ): Promise<UsageReport> {
    const retryAt = new Date(this.now() + this.cacheTtlMs).toISOString();
    return this.degradeWithSnapshot({
      cacheKey,
      cacheKind: "remote_cooldown",
      codexHome,
      auth,
      authFingerprint,
      guard,
      decorateSnapshot: (report) =>
        withSnapshotNotice(report, {
          id: "fallback-source",
          label: "降级快照",
          value: `${reason}，已停止重试；当前显示本地会话最近额度快照`,
          tone: "warning",
        }),
      nonSnapshotReport: {
        status: "error",
        error: `${reason}，已停止重试（无本地可用会话额度快照）`,
        retryAt,
      },
    });
  }

  private async fetchFresh(
    cacheKey: string,
    input: CodexUsageInput,
    auth: CodexAuthResult,
    guard: SnapshotGuard | null,
  ): Promise<UsageReport> {
    const { codexHome } = input;
    const nowMs = this.now();

    if (input.mode === "sessions") {
      const notice =
        auth.status === "ok"
          ? "已检测到本地 ~/.codex/auth.json 新登录，请刷新以切换线上实时额度；当前显示本地会话最近额度快照"
          : "当前未登录（无有效 ~/.codex/auth.json），显示本地会话最近额度快照；请运行 codex login 登录";
      const emptyDetail =
        auth.status === "ok"
          ? "已检测到新登录，请刷新以读取当前账号实时额度。"
          : "未找到有效本地 ~/.codex/auth.json 登录态且无会话额度快照，请运行 codex login 登录。";
      return this.degradeAuthIssue(cacheKey, codexHome, auth, null, null, notice, emptyDetail);
    }

    if (auth.status !== "ok") {
      return unavailable({
        kind: "no_quota",
        detail: "本地 ~/.codex/auth.json 已登出或无效，请运行 codex login 重新登录。",
      });
    }

    if (auth.expiresAtMs !== undefined && auth.expiresAtMs <= nowMs) {
      return this.degradeAuthIssue(
        cacheKey,
        codexHome,
        auth,
        guard,
        auth.fingerprint,
        "本地 Codex 登录令牌已过期，未请求远端接口；当前显示本地会话快照，请运行 codex login 重新登录",
        "本地 Codex 登录令牌已过期（未请求远端接口），请运行 codex login 重新登录。",
      );
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);

    try {
      const proxyUrl = await this.resolveProxy(WHAM_USAGE_URL, {
        env: this.env,
        platform: this.platform,
      });

      if (this.disposed || controller.signal.aborted) {
        return STOPPED_REPORT;
      }

      if (
        guard &&
        !(await this.verifyStoreGeneration(codexHome, guard.accountKey, guard.generation))
      ) {
        return this.disposed ? STOPPED_REPORT : STALE_ACCOUNT_REPORT;
      }

      const headers: Record<string, string> = {
        Authorization: `Bearer ${auth.accessToken}`,
        Accept: "application/json",
        "User-Agent": REQUEST_USER_AGENT,
      };
      if (auth.accountId) {
        headers["ChatGPT-Account-Id"] = auth.accountId;
      }

      const response = await this.httpGet(WHAM_USAGE_URL, {
        headers,
        proxyUrl,
        timeoutMs: this.timeoutMs,
        signal: controller.signal,
      });

      if (this.disposed || controller.signal.aborted) {
        return STOPPED_REPORT;
      }

      if (isChallengeResponse(response)) {
        return this.degradeRemoteFailure(
          cacheKey,
          codexHome,
          auth,
          guard,
          auth.fingerprint,
          `远端返回 HTTP ${response.status}（Cloudflare/风控非 JSON 拦截）`,
        );
      }

      if (response.status === 401 || response.status === 403) {
        return this.degradeAuthIssue(
          cacheKey,
          codexHome,
          auth,
          guard,
          auth.fingerprint,
          `远端返回 HTTP ${response.status}（登录已过期或拒绝），已停止重试；当前显示本地会话快照，请运行 codex login 重新登录`,
          `Codex 额度接口返回 HTTP ${response.status}（登录已过期或被拒绝），请运行 codex login 重新登录。`,
        );
      }

      if (response.status < 200 || response.status >= 300) {
        return this.degradeRemoteFailure(
          cacheKey,
          codexHome,
          auth,
          guard,
          auth.fingerprint,
          `远端接口返回 HTTP ${response.status}`,
        );
      }

      const observedAtIso = new Date(this.now()).toISOString();
      const parsed = parseWhamUsageResponse(response.text, observedAtIso);
      if (!parsed.ok) {
        const reason =
          parsed.kind === "non_json"
            ? "远端返回非 JSON/HTML 响应（可能触发风控拦截）"
            : "远端返回数据结构不匹配";
        return this.degradeRemoteFailure(
          cacheKey,
          codexHome,
          auth,
          guard,
          auth.fingerprint,
          reason,
        );
      }

      if (
        parsed.report.windows.length === 0 &&
        (parsed.report.balances?.length ?? 0) === 0
      ) {
        return this.degradeWithSnapshot({
          cacheKey,
          cacheKind: "remote_ok",
          codexHome,
          auth,
          authFingerprint: auth.fingerprint,
          guard,
          decorateSnapshot: (report) =>
            withSnapshotNotice(report, {
              id: "empty-remote-fallback",
              label: "降级快照",
              value: "远端未返回有效窗口数据，当前显示本地会话最近额度快照",
              tone: "default",
            }),
          nonSnapshotReport: unavailable({
            kind: "no_quota",
            detail: "Codex 额度接口未返回可用额度窗口或点数余额。",
          }),
        });
      }

      return this.setCache(cacheKey, "remote_ok", auth.fingerprint, parsed.report);
    } catch (err) {
      if (this.disposed || controller.signal.aborted) {
        return STOPPED_REPORT;
      }
      return this.degradeRemoteFailure(
        cacheKey,
        codexHome,
        auth,
        guard,
        auth.fingerprint,
        summarizeUpstreamFailure(err),
      );
    } finally {
      this.activeControllers.delete(controller);
    }
  }
}
