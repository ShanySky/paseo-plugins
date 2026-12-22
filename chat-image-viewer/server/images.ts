import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  baseName,
  classifyImageSource,
  extractImagesFromMarkdown,
  imageLabel,
  isImagePath,
  mimeForExtension,
  type ImageItem,
  type readImageFileRpc,
  type scanWorkspaceImagesRpc,
} from "../shared/images";

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const PAGE_SIZE = 500;
const MAX_PAGES_PER_AGENT = 20;

function resolveLocalPath(cwd: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(homedir(), trimmed.slice(2));
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return path.resolve(trimmed);
  }
  return cwd ? path.resolve(cwd, trimmed) : path.resolve(trimmed);
}

function normalizeImageKey(kind: ImageItem["kind"], src: string, filePath: string | null): string {
  if (kind === "file" && filePath) return `file:${filePath.toLowerCase()}`;
  return `${kind}:${src}`;
}

interface ExtractedAttachment {
  rawSrc: string;
  alt: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const NON_PATH_KEYS = new Set([
  "text",
  "fileName",
  "filename",
  "name",
  "alt",
  "title",
  "command",
  "stdout",
  "stderr",
  "output",
  "message",
  "id",
  "messageId",
  "clientMessageId",
  "turnId",
  "callId",
]);

/**
 * Recursively extracts attached image payloads from `user_message` or `tool_call` blocks,
 * supporting `path`, `uri`/`url`, `file://`, and `{ mimeType, data/base64 }` shapes.
 */
function extractStructuredImages(
  value: unknown,
  out: ExtractedAttachment[],
  depth = 0,
): void {
  if (depth > 5 || value === null || value === undefined) return;

  if (Array.isArray(value)) {
    for (const entry of value) {
      extractStructuredImages(entry, out, depth + 1);
    }
    return;
  }

  const record = asRecord(value);
  if (!record) return;

  const mime = record.mimeType ?? record.mediaType ?? (typeof record.type === "string" && record.type.startsWith("image/") ? record.type : undefined);
  const rawData = record.data ?? record.base64;
  if (typeof mime === "string" && mime.startsWith("image/") && typeof rawData === "string" && rawData.length > 0) {
    const dataUri = rawData.startsWith("data:") ? rawData : `data:${mime};base64,${rawData}`;
    const alt = typeof record.fileName === "string" ? record.fileName : "";
    out.push({ rawSrc: dataUri, alt });
    return;
  }

  const candidatePath =
    typeof record.path === "string"
      ? record.path
      : typeof record.filePath === "string"
        ? record.filePath
        : typeof record.url === "string"
          ? record.url
          : typeof record.uri === "string"
            ? record.uri
            : null;
  if (candidatePath && candidatePath.trim()) {
    const classified = classifyImageSource(candidatePath);
    if (classified.kind !== "none" || (typeof mime === "string" && mime.startsWith("image/"))) {
      const alt =
        typeof record.fileName === "string" && record.fileName.trim()
          ? record.fileName.trim()
          : typeof record.alt === "string"
            ? record.alt
            : baseName(candidatePath);
      out.push({ rawSrc: candidatePath, alt });
      return;
    }
  }

  for (const [key, nested] of Object.entries(record)) {
    if (NON_PATH_KEYS.has(key)) continue;
    extractStructuredImages(nested, out, depth + 1);
  }
}

async function isReadableLocalImage(filePath: string): Promise<boolean> {
  try {
    const resolved = await realpath(filePath);
    const info = await stat(resolved);
    return info.isFile() && info.size > 0 && info.size <= MAX_IMAGE_BYTES;
  } catch {
    return false;
  }
}

export async function scanWorkspaceImages(
  { workspaceId }: RpcInput<typeof scanWorkspaceImagesRpc>,
  { paseo }: PluginHandlerContext,
): Promise<{ images: ImageItem[] }> {
  const { entries } = await paseo.agents.list({ page: { limit: 200 } });
  const workspaceAgents = entries
    .map((entry) => entry.agent)
    .filter((agent) => agent.workspaceId === workspaceId && !agent.archivedAt && !agent.background);

  const collected: Array<ImageItem & { orderSeq: number }> = [];
  let seqCounter = 0;

  for (const agent of workspaceAgents) {
    const agentTitle = agent.title ?? agent.id.slice(0, 8);
    const timeline = paseo.agents.ref(agent.id).timeline;
    const pages: Array<{ entries: Array<{ item: unknown; timestamp?: string }> }> = [];

    try {
      let page = await timeline.refetch({
        direction: "tail",
        limit: PAGE_SIZE,
        projection: "canonical",
      });
      pages.unshift(page);
      let guard = 1;
      while (page.hasOlder && page.startCursor && guard < MAX_PAGES_PER_AGENT) {
        page = await timeline.refetch({
          direction: "before",
          cursor: page.startCursor,
          limit: PAGE_SIZE,
          projection: "canonical",
        });
        pages.unshift(page);
        guard += 1;
      }
    } catch {
      continue;
    }

    const seen = new Set<string>();
    const pushCandidate = (
      rawSrc: string,
      alt: string,
      source: ImageItem["source"],
      timestamp: string,
      messageId: string | null,
      messageImageIndex: number,
    ) => {
      const classified = classifyImageSource(rawSrc);
      if (classified.kind === "none") return;

      let filePath: string | null = null;
      let normalizedSrc = "";
      if (classified.kind === "file") {
        filePath = resolveLocalPath(agent.cwd, classified.path);
        normalizedSrc = filePath;
      } else {
        normalizedSrc = classified.src;
      }

      const key = `${agent.id}::${normalizeImageKey(classified.kind, normalizedSrc, filePath)}`;
      if (seen.has(key)) return;
      seen.add(key);

      seqCounter += 1;
      collected.push({
        id: `${agent.id}:${seqCounter}`,
        agentId: agent.id,
        agentTitle,
        cwd: agent.cwd,
        kind: classified.kind,
        src: normalizedSrc,
        filePath,
        label: imageLabel(normalizedSrc, alt),
        source,
        timestamp,
        messageId,
        messageImageIndex,
        orderSeq: seqCounter,
      });
    };

    for (const page of pages) {
      for (const entry of page.entries) {
        const item = entry.item as Record<string, unknown> | undefined;
        if (!item || typeof item.type !== "string") continue;
        const ts = typeof entry.timestamp === "string" ? entry.timestamp : "";
        const messageId =
          typeof item.messageId === "string" && item.messageId.trim()
            ? item.messageId.trim()
            : typeof item.clientMessageId === "string" && item.clientMessageId.trim()
              ? item.clientMessageId.trim()
              : null;
        let msgImageSeq = 0;

        if (item.type === "assistant_message" && typeof item.text === "string") {
          for (const img of extractImagesFromMarkdown(item.text)) {
            pushCandidate(img.src, img.alt, "assistant", ts, messageId, msgImageSeq++);
          }
        } else if (item.type === "user_message") {
          const attached: ExtractedAttachment[] = [];
          extractStructuredImages(item, attached, 0);
          for (const img of attached) {
            pushCandidate(img.rawSrc, img.alt, "user", ts, messageId, msgImageSeq++);
          }
          if (typeof item.text === "string") {
            for (const img of extractImagesFromMarkdown(item.text)) {
              pushCandidate(img.src, img.alt, "user", ts, messageId, msgImageSeq++);
            }
          }
        } else if (item.type === "tool_call") {
          const detail = item.detail as Record<string, unknown> | undefined;
          if (detail && (detail.type === "read" || detail.type === "write") && typeof detail.filePath === "string") {
            if (isImagePath(detail.filePath)) {
              pushCandidate(detail.filePath, baseName(detail.filePath), "tool", ts, messageId, msgImageSeq++);
            }
          }
          const toolImgs: ExtractedAttachment[] = [];
          extractStructuredImages(item.detail ?? item, toolImgs, 0);
          for (const img of toolImgs) {
            pushCandidate(img.rawSrc, img.alt, "tool", ts, messageId, msgImageSeq++);
          }
        }
      }
    }
  }

  const existenceChecks = await Promise.all(
    collected.map((img) =>
      img.kind === "file" && img.filePath ? isReadableLocalImage(img.filePath) : Promise.resolve(true),
    ),
  );
  const validImages = collected.filter((_, index) => existenceChecks[index]);

  validImages.sort((a, b) => {
    if (a.timestamp && b.timestamp && a.timestamp !== b.timestamp) {
      return a.timestamp.localeCompare(b.timestamp);
    }
    return a.orderSeq - b.orderSeq;
  });

  return {
    images: validImages.map(({ orderSeq: _seq, ...rest }) => rest),
  };
}

function detectMimeAndSize(
  buf: Buffer,
  ext: string,
): { mime: string; width: number | null; height: number | null } | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const width = buf.length >= 24 ? buf.readUInt32BE(16) : null;
    const height = buf.length >= 24 ? buf.readUInt32BE(20) : null;
    return { mime: "image/png", width, height };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: "image/jpeg", ...readJpegSize(buf) };
  }
  if (buf.length >= 10 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return { mime: "image/gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return { mime: "image/webp", ...readWebpSize(buf) };
  }
  if (buf.length >= 26 && buf.subarray(0, 2).toString("ascii") === "BM") {
    return { mime: "image/bmp", width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) };
  }
  if (ext === "svg" && buf.subarray(0, 512).toString("utf8").toLowerCase().includes("<svg")) {
    return { mime: "image/svg+xml", width: null, height: null };
  }
  const byExt = mimeForExtension(ext);
  if (byExt) return { mime: byExt, width: null, height: null };
  return null;
}

function readJpegSize(buf: Buffer): { width: number | null; height: number | null } {
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1]!;
    if (marker === 0xd9 || marker === 0xda) break;
    const len = buf.readUInt16BE(offset + 2);
    if (len < 2 || offset + 2 + len > buf.length) break;
    const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7);
    if (isSof && offset + 9 <= buf.length) {
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    offset += 2 + len;
  }
  return { width: null, height: null };
}

function readWebpSize(buf: Buffer): { width: number | null; height: number | null } {
  if (buf.length < 30) return { width: null, height: null };
  const chunk = buf.subarray(12, 16).toString("ascii");
  if (chunk === "VP8 " && buf.length >= 30) {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L" && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X" && buf.length >= 30) {
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return { width, height };
  }
  return { width: null, height: null };
}

export async function readImageFile({
  path: rawPath,
  cwd,
}: RpcInput<typeof readImageFileRpc>): Promise<{
  dataUri: string;
  mime: string;
  width: number | null;
  height: number | null;
  bytes: number;
}> {
  if (rawPath.includes("\0") || cwd.includes("\0")) {
    throw new Error("Invalid image path.");
  }
  const target = resolveLocalPath(cwd, rawPath);
  const resolved = await realpath(target).catch(() => {
    throw new Error("Image file not found.");
  });
  const info = await stat(resolved);
  if (!info.isFile()) throw new Error("Target path is not a file.");
  if (info.size === 0) throw new Error("Image file is empty.");
  if (info.size > MAX_IMAGE_BYTES) throw new Error("Image file exceeds 25 MB limit.");

  const ext = path.extname(resolved).slice(1).toLowerCase();
  if (ext !== "" && mimeForExtension(ext) === null) {
    throw new Error("Unsupported image format.");
  }

  const bytes = await readFile(resolved);
  const detected = detectMimeAndSize(bytes, ext);
  if (!detected) {
    throw new Error("File does not appear to be a valid image.");
  }

  return {
    dataUri: `data:${detected.mime};base64,${bytes.toString("base64")}`,
    mime: detected.mime,
    width: detected.width,
    height: detected.height,
    bytes: info.size,
  };
}
