import crypto from "node:crypto";
import fs from "node:fs";
import { chmod, lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type { DropServerStatus } from "../shared/contracts";
import type { MobileFileDropPreferences } from "../shared/settings";
import { resolveDownloadHost } from "./tailscale";

export interface SharedFileEntry {
  token: string;
  filePath: string;
  fileName: string;
  sizeBytes: number;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface RegisterFileResult {
  downloadUrl: string;
  filePath: string;
  fileName: string;
  sizeBytes: number;
  expiresAt: string;
  port: number;
}

export interface ParsedByteRange {
  start: number;
  end: number;
}

export interface DropServerManagerOptions {
  now?: () => number;
  idleUnitMs?: number;
}

export interface BridgeControlServerOptions {
  bridgeDir?: string;
}

export const DEFAULT_BRIDGE_DIR = path.join(os.homedir(), ".paseo", "mobile-file-drop");
const MAX_INTERNAL_BODY_BYTES = 64 * 1024;
const PORT_SWITCH_FORCE_CLOSE_MS = 5_000;

/**
 * 解析本地目标路径，支持 `~/`、`~\`、绝对路径以及基于工作区 `cwd` 的相对路径。
 */
export function resolveTargetPath(rawPath: string, cwd?: string | null): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("文件路径不能为空。");
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return path.resolve(trimmed);
  }
  return cwd ? path.resolve(cwd, trimmed) : path.resolve(trimmed);
}

/**
 * 解析 HTTP `Range` 请求头（仅支持单段 `bytes=...`），非法或不满足时返回 `null`。
 */
export function parseByteRange(rangeHeader: string, totalSize: number): ParsedByteRange | null {
  if (totalSize <= 0) {
    return null;
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return null;
  }
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) {
    return null;
  }

  let start: number;
  let end: number;

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) {
      return null;
    }
    start = Math.max(totalSize - suffixLength, 0);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      return null;
    }
    if (end >= totalSize) {
      end = totalSize - 1;
    }
  }

  return { start, end };
}

/**
 * 生成兼顾 ASCII 回退与 RFC 5987 UTF-8 编码的 `Content-Disposition: attachment` 响应头值。
 */
export function buildContentDisposition(fileName: string): string {
  const sanitized = fileName.replace(/[\r\n]/g, "_");
  const asciiFallback = sanitized.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(sanitized).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * 根据文件大小与修改时间生成强 ETag。
 */
export function buildFileEtag(sizeBytes: number, mtimeMs: number): string {
  return `"${sizeBytes}-${Math.floor(mtimeMs)}"`;
}

/**
 * 按 RFC 9110 §13.1.5 & §8.8.2.2 评估 `If-Range`：
 * 仅强 ETag 精确匹配时允许 206 续传；弱 ETag 与秒级 HTTP-date（无法证明同一秒内未修改两次）保守返回 false 降级为完整 200。
 */
export function isIfRangeSatisfied(ifRangeHeader: string, etag: string): boolean {
  const trimmed = ifRangeHeader.trim();
  if (!trimmed) {
    return true;
  }
  if (trimmed.startsWith("W/")) {
    return false;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed === etag;
  }
  return false;
}

/**
 * 确保私有目录存在；在 POSIX 平台下强制 0700 权限并校验目录归属，防止其他本机用户读取。
 */
export async function ensurePrivateDirectory(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    return;
  }
  const info = await lstat(dirPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`桥接目录不安全（非真实目录）：${dirPath}`);
  }
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && info.uid !== currentUid) {
    throw new Error(`桥接目录归属当前用户异常：${dirPath}`);
  }
  await chmod(dirPath, 0o700);
}

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  return (
    remoteAddress === "127.0.0.1" ||
    remoteAddress === "::1" ||
    remoteAddress === "::ffff:127.0.0.1"
  );
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 管理对手机端（Tailscale/LAN）暴露的按需 HTTP 文件下载服务。
 */
export class DropServerManager {
  private server: http.Server | null = null;
  private listeningPort: number | null = null;
  private lifecycleChain: Promise<void> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeDownloads = 0;
  private readonly tokens = new Map<string, SharedFileEntry>();
  private readonly getPrefs: () => Promise<MobileFileDropPreferences>;
  private readonly now: () => number;
  private readonly idleUnitMs: number;

  constructor(
    getPrefs: () => Promise<MobileFileDropPreferences>,
    options?: DropServerManagerOptions,
  ) {
    this.getPrefs = getPrefs;
    this.now = options?.now ?? (() => Date.now());
    this.idleUnitMs = options?.idleUnitMs ?? 60_000;
  }

  private enqueueLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.then(task, task);
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private pruneExpired(): void {
    const current = this.now();
    for (const [token, entry] of this.tokens.entries()) {
      if (entry.expiresAtMs <= current) {
        this.tokens.delete(token);
      }
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(idleMinutes: number): void {
    this.clearIdleTimer();
    if (!this.server || idleMinutes <= 0 || this.activeDownloads > 0) {
      return;
    }
    const delayMs = idleMinutes * this.idleUnitMs;
    this.idleTimer = setTimeout(() => {
      if (this.activeDownloads === 0) {
        void this.stop();
      }
    }, delayMs);
    this.idleTimer.unref();
  }

  private retireOldServer(oldServer: http.Server): void {
    const forceTimer = setTimeout(() => {
      oldServer.closeAllConnections?.();
    }, PORT_SWITCH_FORCE_CLOSE_MS);
    forceTimer.unref();
    oldServer.close(() => {
      clearTimeout(forceTimer);
    });
  }

  /**
   * 按目标端口确保 HTTP 下载服务处于运行态；端口变化时先异步优雅退休旧端口并立即切换新端口，避免自等待。
   */
  async ensureStarted(targetPort: number): Promise<number> {
    return this.enqueueLifecycle(async () => {
      if (
        this.server &&
        this.listeningPort !== null &&
        (this.listeningPort === targetPort || targetPort === 0)
      ) {
        return this.listeningPort;
      }

      const previousServer = this.server;
      if (previousServer) {
        this.server = null;
        this.listeningPort = null;
        this.retireOldServer(previousServer);
      }

      return new Promise<number>((resolve, reject) => {
        const server = http.createServer((req, res) => {
          void this.handleRequest(req, res).catch((err) => {
            console.error("[mobile-file-drop] Unhandled download request error:", err);
            if (!res.headersSent) {
              res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Internal Server Error");
            } else {
              res.destroy();
            }
          });
        });

        const onError = (err: NodeJS.ErrnoException) => {
          server.off("listening", onListening);
          if (err.code === "EADDRINUSE") {
            reject(
              new Error(
                `端口 ${targetPort} 已被其他程序占用，请在「设置 → 插件 → Mobile File Drop」中更换监听端口。`,
              ),
            );
          } else {
            reject(err);
          }
        };

        const onListening = () => {
          server.off("error", onError);
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : targetPort;
          this.server = server;
          this.listeningPort = actualPort;
          resolve(actualPort);
        };

        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(targetPort, "0.0.0.0");
      });
    });
  }

  /**
   * 注册一个本地文件并生成可供手机端通过 Tailscale 下载的临时 HTTP 链接。
   */
  async registerFile(
    rawPath: string,
    options?: { cwd?: string | null },
  ): Promise<RegisterFileResult> {
    const prefs = await this.getPrefs();
    const resolvedPath = resolveTargetPath(rawPath, options?.cwd);

    let fileStats;
    try {
      fileStats = await stat(resolvedPath);
    } catch {
      throw new Error(`找不到目标文件：${resolvedPath}`);
    }
    if (!fileStats.isFile()) {
      throw new Error(`目标路径不是常规文件，无法直接下载：${resolvedPath}`);
    }

    this.pruneExpired();
    const host = await resolveDownloadHost(prefs.hostOverride);
    const port = await this.ensureStarted(prefs.port);

    const token = crypto.randomBytes(16).toString("hex");
    const fileName = path.basename(resolvedPath);
    const createdAtMs = this.now();
    const expiresAtMs = createdAtMs + prefs.linkTtlMinutes * 60_000;

    this.tokens.set(token, {
      token,
      filePath: resolvedPath,
      fileName,
      sizeBytes: fileStats.size,
      createdAtMs,
      expiresAtMs,
    });

    this.scheduleIdleShutdown(prefs.idleShutdownMinutes);

    const encodedFileName = encodeURIComponent(fileName);
    const downloadUrl = `http://${host}:${port}/d/${token}/${encodedFileName}`;

    return {
      downloadUrl,
      filePath: resolvedPath,
      fileName,
      sizeBytes: fileStats.size,
      expiresAt: new Date(expiresAtMs).toISOString(),
      port,
    };
  }

  async getStatus(): Promise<DropServerStatus> {
    const prefs = await this.getPrefs();
    this.pruneExpired();

    let resolvedHost: string | null = null;
    let hostError: string | null = null;
    try {
      resolvedHost = await resolveDownloadHost(prefs.hostOverride);
    } catch (err) {
      hostError = err instanceof Error ? err.message : String(err);
    }

    return {
      running: this.server !== null,
      port: this.listeningPort,
      resolvedHost,
      hostError,
      activeLinkCount: this.tokens.size,
    };
  }

  async stop(options?: { force?: boolean }): Promise<boolean> {
    return this.enqueueLifecycle(async () => {
      this.clearIdleTimer();
      this.tokens.clear();
      const currentServer = this.server;
      this.server = null;
      this.listeningPort = null;

      if (!currentServer) {
        return false;
      }

      if (options?.force !== false) {
        currentServer.closeAllConnections?.();
      }
      await new Promise<void>((resolve) => {
        currentServer.close(() => resolve());
      });
      return true;
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? "/").split("?")[0];

    if ((req.method !== "GET" && req.method !== "HEAD") || !urlPath.startsWith("/d/")) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const parts = urlPath.slice("/d/".length).split("/");
    const token = parts[0] ?? "";
    if (!token) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const entry = this.tokens.get(token);
    if (!entry) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Download link not found or expired.");
      return;
    }
    if (entry.expiresAtMs <= this.now()) {
      this.tokens.delete(token);
      res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Download link expired.");
      return;
    }

    let currentStat;
    try {
      currentStat = await stat(entry.filePath);
    } catch {
      this.tokens.delete(token);
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("File no longer exists on host.");
      return;
    }
    if (!currentStat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Target is not a regular file.");
      return;
    }

    const totalSize = currentStat.size;
    const etag = buildFileEtag(totalSize, currentStat.mtimeMs);
    const lastModified = new Date(currentStat.mtimeMs).toUTCString();

    const headers: Record<string, string | number> = {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": buildContentDisposition(entry.fileName),
      "Accept-Ranges": "bytes",
      ETag: etag,
      "Last-Modified": lastModified,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    };

    if (req.method === "HEAD") {
      headers["Content-Length"] = totalSize;
      res.writeHead(200, headers);
      res.end();
      const prefs = await this.getPrefs();
      this.scheduleIdleShutdown(prefs.idleShutdownMinutes);
      return;
    }

    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const ifRangeHeader =
      typeof req.headers["if-range"] === "string" ? req.headers["if-range"] : undefined;

    let range: ParsedByteRange | null = null;
    const applyRange =
      Boolean(rangeHeader) && (!ifRangeHeader || isIfRangeSatisfied(ifRangeHeader, etag));

    if (applyRange && rangeHeader) {
      range = parseByteRange(rangeHeader, totalSize);
      if (!range) {
        res.writeHead(416, {
          "Content-Range": `bytes */${totalSize}`,
          "Accept-Ranges": "bytes",
        });
        res.end();
        return;
      }
    }

    if (range) {
      const chunkSize = range.end - range.start + 1;
      headers["Content-Range"] = `bytes ${range.start}-${range.end}/${totalSize}`;
      headers["Content-Length"] = chunkSize;
      res.writeHead(206, headers);
    } else {
      headers["Content-Length"] = totalSize;
      res.writeHead(200, headers);
    }

    this.activeDownloads += 1;
    this.clearIdleTimer();

    const streamOptions = range ? { start: range.start, end: range.end } : {};
    const fileStream = fs.createReadStream(entry.filePath, streamOptions);

    let finished = false;
    const finalize = async () => {
      if (finished) return;
      finished = true;
      this.activeDownloads = Math.max(0, this.activeDownloads - 1);
      try {
        const prefs = await this.getPrefs();
        this.scheduleIdleShutdown(prefs.idleShutdownMinutes);
      } catch {
        // 忽略清理定时器时的配置读取异常
      }
    };

    fileStream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.destroy();
      void finalize();
    });

    res.on("close", () => {
      fileStream.destroy();
      void finalize();
    });

    fileStream.pipe(res);
  }
}

/**
 * 仅监听本机回环地址（127.0.0.1:0）的控制桥接服务，使 CLI 兜底脚本在下载服务休眠或切端口时仍可安全唤醒注册。
 */
export class BridgeControlServer {
  private server: http.Server | null = null;
  private listeningPort: number | null = null;
  private readonly manager: DropServerManager;
  private readonly bridgeDir: string;
  private readonly bridgeFilePath: string;
  private readonly secret = crypto.randomBytes(24).toString("hex");

  constructor(manager: DropServerManager, options?: BridgeControlServerOptions) {
    this.manager = manager;
    this.bridgeDir = options?.bridgeDir ?? DEFAULT_BRIDGE_DIR;
    this.bridgeFilePath = path.join(this.bridgeDir, "bridge.json");
  }

  getBridgeFilePath(): string {
    return this.bridgeFilePath;
  }

  getPort(): number | null {
    return this.listeningPort;
  }

  async start(): Promise<number> {
    if (this.server && this.listeningPort !== null) {
      return this.listeningPort;
    }

    await ensurePrivateDirectory(this.bridgeDir);

    const port = await new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res).catch((err) => {
          console.error("[mobile-file-drop] Unhandled bridge request error:", err);
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "Internal Server Error" }));
          } else {
            res.destroy();
          }
        });
      });

      server.once("error", reject);
      server.once("listening", () => {
        const addr = server.address();
        const actualPort = typeof addr === "object" && addr ? addr.port : 0;
        this.server = server;
        this.listeningPort = actualPort;
        resolve(actualPort);
      });
      server.listen(0, "127.0.0.1");
    });

    await writeFile(
      this.bridgeFilePath,
      JSON.stringify({ port, secret: this.secret, pid: process.pid }),
      { encoding: "utf8", mode: 0o600 },
    );
    if (process.platform !== "win32") {
      await chmod(this.bridgeFilePath, 0o600);
    }

    return port;
  }

  async stop(): Promise<void> {
    const currentServer = this.server;
    this.server = null;
    this.listeningPort = null;

    try {
      const raw = await readFile(this.bridgeFilePath, "utf8");
      const parsed = JSON.parse(raw) as { secret?: string };
      if (parsed.secret === this.secret) {
        await rm(this.bridgeFilePath, { force: true });
      }
    } catch {
      // 文件不存在或已属于其他实例时不删除
    }

    if (currentServer) {
      currentServer.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        currentServer.close(() => resolve());
      });
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (req.method !== "POST" || urlPath !== "/_internal/register") {
      req.resume();
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not Found" }));
      return;
    }

    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      req.resume();
      res.writeHead(403, {
        "Content-Type": "application/json; charset=utf-8",
        Connection: "close",
      });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }

    const secretHeader =
      typeof req.headers["x-bridge-secret"] === "string" ? req.headers["x-bridge-secret"] : "";
    if (!secretHeader || !constantTimeEqual(secretHeader, this.secret)) {
      req.resume();
      res.writeHead(401, {
        "Content-Type": "application/json; charset=utf-8",
        Connection: "close",
      });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_INTERNAL_BODY_BYTES) {
          res.writeHead(413, {
            "Content-Type": "application/json; charset=utf-8",
            Connection: "close",
          });
          res.end(JSON.stringify({ error: "Payload too large" }));
          req.destroy();
          return;
        }
        chunks.push(buf);
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, {
          "Content-Type": "application/json; charset=utf-8",
          Connection: "close",
        });
        res.end(JSON.stringify({ error: "Invalid request stream" }));
      }
      return;
    }

    try {
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        filePath?: unknown;
        cwd?: unknown;
      };
      if (typeof payload.filePath !== "string" || !payload.filePath.trim()) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Missing filePath" }));
        return;
      }
      const cwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
      const result = await this.manager.registerFile(payload.filePath, { cwd });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(result));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: message }));
    }
  }
}
