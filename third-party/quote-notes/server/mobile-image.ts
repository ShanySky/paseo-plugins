import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { MobileImageInput, MobileImageOutput, MobileImageReason } from "../shared/mobile-rpc";

export const THUMB_MAX_BYTES = Math.round(1.5 * 1024 * 1024);
export const FULL_MAX_BYTES = 4 * 1024 * 1024;
export const THUMB_MAX_PIXELS = 6_000_000;
export const THUMB_MAX_DIMENSION = 6_000;
export const FULL_MAX_PIXELS = 25_000_000;
export const FULL_MAX_DIMENSION = 12_000;

const MAX_SCAN_PAGES = 5;
const SCAN_PAGE_SIZE = 100;
const MAX_CONCURRENT_READS = 3;

const UPLOAD_DIR_RE = /^upload_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ATTACHMENT_FILE_RE = /^[0-9a-f]{64}\.[a-z0-9]+$/;
const ALLOWED_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"]);

let activeReads = 0;
const waitQueue: Array<() => void> = [];

async function withConcurrencyLimit<T>(task: () => Promise<T>): Promise<T> {
  if (activeReads >= MAX_CONCURRENT_READS) {
    await new Promise<void>((resolve) => {
      waitQueue.push(resolve);
    });
  }
  activeReads += 1;
  try {
    return await task();
  } finally {
    activeReads -= 1;
    const next = waitQueue.shift();
    if (next) next();
  }
}

function emptyOutput(reason: MobileImageReason, error: string, bytes: number | null = null): MobileImageOutput {
  return {
    dataUri: null,
    mime: null,
    width: null,
    height: null,
    bytes,
    reason,
    error,
  };
}

function resolvePaseoHome(override?: string): string {
  if (override && override.trim()) return path.resolve(override.trim());
  const envHome = process.env.PASEO_HOME;
  if (envHome && envHome.trim()) return path.resolve(envHome.trim());
  return path.join(homedir(), ".paseo");
}

function normalizeForBoundaryCompare(targetPath: string): string {
  const normalized = path.resolve(targetPath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const root = normalizeForBoundaryCompare(rootPath);
  const candidate = normalizeForBoundaryCompare(candidatePath);
  const sep = path.sep;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Checks whether a path strictly conforms to Paseo 0.23.0's attachment file
 * layout under `<paseoHome>`:
 * - `uploads/upload_<UUID>/<single-file-name>`
 * - `paseo-attachments/<64-lower-hex>.<ext>`
 */
export function isAllowedPaseoAttachmentRelativePath(relativePath: string): boolean {
  if (!relativePath || relativePath.includes("\0")) return false;
  const parts = relativePath.split(/[\\/]+/).filter(Boolean);
  if (parts.some((part) => part === "." || part === "..")) return false;
  if (parts.length === 3 && parts[0] === "uploads") {
    const dirName = parts[1]!;
    const fileName = parts[2]!;
    if (!UPLOAD_DIR_RE.test(dirName)) return false;
    if (!fileName || fileName.includes(":") || fileName.startsWith(".")) return false;
    const ext = path.extname(fileName).slice(1).toLowerCase();
    return ext === "" || ALLOWED_EXTENSIONS.has(ext);
  }
  if (parts.length === 2 && parts[0] === "paseo-attachments") {
    const fileName = parts[1]!;
    if (!ATTACHMENT_FILE_RE.test(fileName)) return false;
    const ext = path.extname(fileName).slice(1).toLowerCase();
    return ALLOWED_EXTENSIONS.has(ext);
  }
  return false;
}

export async function validateTrustedAttachmentPath(
  rawPath: string,
  paseoHomeOverride?: string,
): Promise<string | null> {
  if (!rawPath || typeof rawPath !== "string" || rawPath.includes("\0")) return null;
  const trimmed = rawPath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return null;

  const paseoHome = resolvePaseoHome(paseoHomeOverride);
  let realHome: string;
  try {
    realHome = await realpath(paseoHome);
  } catch {
    return null;
  }

  const candidate = path.resolve(trimmed);
  const relBeforeReal = path.relative(paseoHome, candidate);
  if (!isAllowedPaseoAttachmentRelativePath(relBeforeReal)) return null;

  // Reject symlinks/junctions at every segment inside paseoHome.
  const segments = relBeforeReal.split(/[\\/]+/).filter(Boolean);
  let current = realHome;
  for (const seg of segments) {
    current = path.join(current, seg);
    let linkStat;
    try {
      linkStat = await lstat(current);
    } catch {
      return null;
    }
    if (linkStat.isSymbolicLink()) return null;
  }

  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch {
    return null;
  }
  if (!isWithinRoot(realHome, realTarget)) return null;

  const relAfterReal = path.relative(realHome, realTarget);
  if (!isAllowedPaseoAttachmentRelativePath(relAfterReal)) return null;

  return realTarget;
}

export interface DetectedImageInfo {
  mime: string;
  width: number;
  height: number;
  animated: boolean;
}

function readJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset]!;
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const len = buf.readUInt16BE(offset);
    if (len < 2 || offset + len > buf.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= buf.length) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    offset += len;
  }
  return null;
}

function countGifFrames(buf: Buffer): number {
  let frames = 0;
  for (let i = 10; i < buf.length - 1; i += 1) {
    if (buf[i] === 0x21 && buf[i + 1] === 0xf9) {
      frames += 1;
      if (frames > 1) return frames;
    }
  }
  return Math.max(1, frames);
}

export function detectMagicAndDimensions(buf: Buffer): DetectedImageInfo | null {
  if (buf.length < 12) return null;

  // PNG
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.readUInt32BE(12) === 0x49484452
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width <= 0 || height <= 0) return null;
    return { mime: "image/png", width, height, animated: false };
  }

  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const dims = readJpegDimensions(buf);
    if (!dims) return null;
    return { mime: "image/jpeg", width: dims.width, height: dims.height, animated: false };
  }

  // GIF
  if (
    buf.length >= 10 &&
    buf.subarray(0, 4).toString("ascii") === "GIF8" &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width <= 0 || height <= 0) return null;
    return { mime: "image/gif", width, height, animated: countGifFrames(buf) > 1 };
  }

  // WebP
  if (
    buf.length >= 30 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width <= 0 || height <= 0) return null;
      return { mime: "image/webp", width, height, animated: false };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width <= 0 || height <= 0) return null;
      return { mime: "image/webp", width, height, animated: false };
    }
    if (chunk === "VP8X" && buf.length >= 30) {
      const flags = buf[20]!;
      const animated = (flags & 0x02) !== 0;
      const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      if (width <= 0 || height <= 0) return null;
      return { mime: "image/webp", width, height, animated };
    }
    return null;
  }

  // BMP
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const width = buf.readInt32LE(18);
    const height = Math.abs(buf.readInt32LE(22));
    if (width <= 0 || height <= 0) return null;
    return { mime: "image/bmp", width, height, animated: false };
  }

  return null;
}

interface TimelinePageLike {
  entries: ReadonlyArray<{
    item?: unknown;
  }>;
  hasOlder?: boolean;
  startCursor?: string | null;
}

export interface ScopedPaseoLike {
  agents: {
    ref(agentId: string): {
      timeline: {
        refetch(options: {
          direction: "tail" | "before";
          cursor?: string;
          limit: number;
        }): Promise<TimelinePageLike>;
      };
    };
  };
}

interface RawImageEntry {
  id?: string;
  path?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractImagesFromCanonicalItem(item: Record<string, unknown>): RawImageEntry[] {
  if (!Array.isArray(item.images)) return [];
  const out: RawImageEntry[] = [];
  for (const raw of item.images) {
    if (typeof raw === "string" && raw.trim()) {
      out.push({ path: raw.trim() });
      continue;
    }
    const rec = asRecord(raw);
    if (!rec) continue;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
    const imgPath = typeof rec.path === "string" && rec.path.trim() ? rec.path.trim() : undefined;
    out.push({ id, path: imgPath });
  }
  return out;
}

function selectImageFromMessage(
  images: readonly RawImageEntry[],
  imageId: string | undefined,
  imageIndex: number | undefined,
): { status: "found"; path: string } | { status: "not_found" } | { status: "conflict" } {
  if (imageId !== undefined && imageIndex !== undefined) {
    const atIndex = images[imageIndex];
    if (!atIndex || atIndex.id !== imageId || !atIndex.path) return { status: "conflict" };
    return { status: "found", path: atIndex.path };
  }
  if (imageId !== undefined) {
    const matches = images.filter((entry) => entry.id === imageId && typeof entry.path === "string");
    if (matches.length === 0) return { status: "not_found" };
    const distinctPaths = new Set(matches.map((entry) => entry.path));
    if (distinctPaths.size > 1) return { status: "conflict" };
    return { status: "found", path: matches[0]!.path! };
  }
  if (imageIndex !== undefined) {
    if (!Number.isInteger(imageIndex) || imageIndex < 0 || imageIndex >= images.length) {
      return { status: "not_found" };
    }
    const entry = images[imageIndex];
    if (!entry?.path) return { status: "not_found" };
    return { status: "found", path: entry.path };
  }
  return { status: "not_found" };
}

async function resolveAuthorizedImagePath(
  paseo: ScopedPaseoLike,
  input: MobileImageInput,
): Promise<{ status: "ok"; path: string } | { status: "unauthorized" | "not_found" }> {
  const timeline = paseo.agents.ref(input.agentId).timeline;
  let page: TimelinePageLike;
  try {
    page = await timeline.refetch({ direction: "tail", limit: SCAN_PAGE_SIZE });
  } catch {
    return { status: "unauthorized" };
  }

  let matchedImages: RawImageEntry[] | null = null;
  for (let pageNo = 1; pageNo <= MAX_SCAN_PAGES; pageNo += 1) {
    for (const entry of page.entries) {
      const item = asRecord(entry.item);
      if (!item || item.type !== "user_message") continue;
      const msgId = typeof item.messageId === "string" && item.messageId ? item.messageId : undefined;
      const cliId =
        typeof item.clientMessageId === "string" && item.clientMessageId
          ? item.clientMessageId
          : undefined;

      const matchesMessageId = input.messageId !== undefined ? msgId === input.messageId : true;
      const matchesClientId =
        input.clientMessageId !== undefined ? cliId === input.clientMessageId : true;
      if (!matchesMessageId || !matchesClientId) continue;

      const images = extractImagesFromCanonicalItem(item);
      if (matchedImages !== null) {
        // Ambiguous duplicate message selector inside same agent.
        return { status: "not_found" };
      }
      matchedImages = images;
    }

    if (matchedImages !== null) break;
    if (!page.hasOlder || !page.startCursor || pageNo >= MAX_SCAN_PAGES) break;
    try {
      page = await timeline.refetch({
        direction: "before",
        cursor: page.startCursor,
        limit: SCAN_PAGE_SIZE,
      });
    } catch {
      return { status: "unauthorized" };
    }
  }

  if (matchedImages === null) return { status: "not_found" };
  const selected = selectImageFromMessage(matchedImages, input.imageId, input.imageIndex);
  if (selected.status !== "found") return { status: "not_found" };
  return { status: "ok", path: selected.path };
}

async function readBoundedFromHandle(
  handle: FileHandle,
  maxBytes: number,
): Promise<{ status: "ok"; buffer: Buffer } | { status: "too_large" }> {
  const limit = maxBytes + 1;
  const buf = Buffer.allocUnsafe(limit);
  let total = 0;
  while (total < limit) {
    const { bytesRead } = await handle.read(buf, total, limit - total, total);
    if (bytesRead <= 0) break;
    total += bytesRead;
  }
  if (total > maxBytes) {
    return { status: "too_large" };
  }
  return { status: "ok", buffer: buf.subarray(0, total) };
}

export async function readMobileSentImage(
  input: MobileImageInput,
  context: { paseo: ScopedPaseoLike; paseoHome?: string },
): Promise<MobileImageOutput> {
  return withConcurrencyLimit(async () => {
    const auth = await resolveAuthorizedImagePath(context.paseo, input);
    if (auth.status === "unauthorized") {
      return emptyOutput("unauthorized", "无权读取该会话图片。");
    }
    if (auth.status !== "ok") {
      return emptyOutput("not_found", "未找到对应的消息图片。");
    }

    const trustedPath = await validateTrustedAttachmentPath(auth.path, context.paseoHome);
    if (!trustedPath) {
      return emptyOutput("not_found", "图片路径不在受信任的附件目录内。");
    }

    const maxBytes = input.mode === "full" ? FULL_MAX_BYTES : THUMB_MAX_BYTES;
    const maxPixels = input.mode === "full" ? FULL_MAX_PIXELS : THUMB_MAX_PIXELS;
    const maxDim = input.mode === "full" ? FULL_MAX_DIMENSION : THUMB_MAX_DIMENSION;

    const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
    const openFlags = fsConstants.O_RDONLY | noFollow;

    let handle: FileHandle | null = null;
    try {
      handle = await open(trustedPath, openFlags);
      const info = await handle.stat();
      if (!info.isFile() || info.size <= 0) {
        return emptyOutput("not_found", "图片文件不可用。");
      }
      if (info.size > maxBytes) {
        return emptyOutput(
          "too_large",
          input.mode === "thumb" ? "图片较大，点击查看大图" : "图片超过 4 MB 预览上限。",
          info.size,
        );
      }

      // Re-verify realpath on Windows before reading bytes to reduce TOCTOU window.
      if (process.platform === "win32") {
        const rechecked = await validateTrustedAttachmentPath(auth.path, context.paseoHome);
        if (!rechecked || normalizeForBoundaryCompare(rechecked) !== normalizeForBoundaryCompare(trustedPath)) {
          return emptyOutput("not_found", "图片校验已变更，请重试。");
        }
      }

      const readRes = await readBoundedFromHandle(handle, maxBytes);
      if (readRes.status === "too_large") {
        return emptyOutput(
          "too_large",
          input.mode === "thumb" ? "图片较大，点击查看大图" : "图片超过 4 MB 预览上限。",
        );
      }

      const detected = detectMagicAndDimensions(readRes.buffer);
      if (!detected) {
        return emptyOutput("unsupported", "图片格式不受支持或文件头损坏。", readRes.buffer.length);
      }

      if (input.mode === "thumb" && detected.animated) {
        return emptyOutput(
          "unsupported",
          "动图请点击查看大图预览。",
          readRes.buffer.length,
        );
      }

      const pixels = detected.width * detected.height;
      if (detected.width > maxDim || detected.height > maxDim || pixels > maxPixels) {
        return emptyOutput(
          "too_many_pixels",
          input.mode === "thumb" ? "图片分辨率较高，点击查看大图" : "图片分辨率过高，暂不预览。",
          readRes.buffer.length,
        );
      }

      return {
        dataUri: `data:${detected.mime};base64,${readRes.buffer.toString("base64")}`,
        mime: detected.mime,
        width: detected.width,
        height: detected.height,
        bytes: readRes.buffer.length,
        reason: "ok",
        error: null,
      };
    } catch {
      return emptyOutput("error", "图片读取失败，请稍后重试。");
    } finally {
      await handle?.close().catch(() => {});
    }
  });
}
