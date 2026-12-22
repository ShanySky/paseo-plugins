import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const ImageKindSchema = z.enum(["file", "remote", "data"]);
export type ImageKind = z.output<typeof ImageKindSchema>;

export const ImageItemSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  agentTitle: z.string(),
  cwd: z.string(),
  kind: ImageKindSchema,
  src: z.string(),
  /** Canonical file path on daemon host when kind === "file", else null. */
  filePath: z.string().nullable(),
  label: z.string(),
  source: z.enum(["assistant", "user", "tool"]),
  timestamp: z.string(),
  messageId: z.string().nullable().optional(),
  messageImageIndex: z.number().int().nonnegative().optional(),
});
export type ImageItem = z.output<typeof ImageItemSchema>;

export const scanWorkspaceImagesRpc = defineRpc({
  name: "images.scan-workspace",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: z.object({
    images: z.array(ImageItemSchema),
  }),
});

export const readImageFileRpc = defineRpc({
  name: "images.read-file",
  input: z.object({
    path: z.string().min(1),
    cwd: z.string(),
  }),
  output: z.object({
    dataUri: z.string(),
    mime: z.string(),
    width: z.number().nullable(),
    height: z.number().nullable(),
    bytes: z.number(),
  }),
});

export const viewerEventsSubscription = defineSubscription({
  name: "images.events",
  input: z.object({}),
  event: z.object({
    type: z.enum(["turn_before", "turn_after", "workspace_created", "workspace_archived"]),
    workspaceId: z.string().nullable(),
    agentId: z.string().nullable(),
  }),
});

export const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "bmp",
  "ico",
  "svg",
  "heic",
  "heif",
]);

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  heic: "image/heic",
  heif: "image/heif",
};

export function extensionOf(target: string): string {
  const clean = target.split("?")[0]?.split("#")[0] ?? target;
  const base = clean.split(/[/\\]/).pop() ?? clean;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isImagePath(target: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(target));
}

export function mimeForExtension(extension: string): string | null {
  return MIME_BY_EXTENSION[extension.toLowerCase()] ?? null;
}

export function baseName(target: string): string {
  const clean = target.split("?")[0]?.split("#")[0] ?? target;
  return clean.split(/[/\\]/).pop() || clean;
}

export function imageLabel(src: string, alt: string): string {
  const trimmed = alt.trim();
  if (trimmed !== "" && trimmed.toLowerCase() !== "image") return trimmed;
  if (src.startsWith("data:")) return "Inline image";
  const name = baseName(src);
  try {
    return decodeURIComponent(name) || "Image";
  } catch {
    return name || "Image";
  }
}

export type ClassifiedSource =
  | { kind: "remote"; src: string }
  | { kind: "data"; src: string }
  | { kind: "file"; path: string }
  | { kind: "none" };

export function classifyImageSource(raw: string): ClassifiedSource {
  if (raw.includes("\n") || raw.includes("\r")) return { kind: "none" };
  const trimmed = raw.trim();
  if (trimmed === "") return { kind: "none" };
  if (/^data:image\//i.test(trimmed)) return { kind: "data", src: trimmed };
  if (/^https?:\/\//i.test(trimmed)) return { kind: "remote", src: trimmed };
  if (trimmed.length > 1024) return { kind: "none" };

  if (/^file:\/\//i.test(trimmed)) {
    let filePath = trimmed.replace(/^file:\/\//i, "");
    try {
      filePath = decodeURIComponent(filePath);
    } catch {
      // Keep raw path when percent-encoding is malformed.
    }
    if (/^\/[A-Za-z]:[\\/]/.test(filePath)) filePath = filePath.slice(1);
    return filePath === "" || !isImagePath(filePath) ? { kind: "none" } : { kind: "file", path: filePath };
  }

  if (!isImagePath(trimmed)) return { kind: "none" };
  try {
    return { kind: "file", path: decodeURIComponent(trimmed) };
  } catch {
    return { kind: "file", path: trimmed };
  }
}

export interface ExtractedMarkdownImage {
  alt: string;
  src: string;
}

/**
 * Extracts Markdown `![alt](src)` and HTML `<img src="...">` images outside
 * fenced code blocks and inline code spans.
 */
export function extractImagesFromMarkdown(markdown: string): ExtractedMarkdownImage[] {
  if (!markdown || markdown.length > 500_000) return [];
  const covered = computeCodeRanges(markdown);
  const results: ExtractedMarkdownImage[] = [];
  let index = 0;

  while (index < markdown.length) {
    if (isIndexCovered(covered, index)) {
      index += 1;
      continue;
    }
    const found = readMarkdownImage(markdown, index) ?? readHtmlImage(markdown, index);
    if (!found) {
      index += 1;
      continue;
    }
    if (!overlapsCovered(covered, found.start, found.end) && classifyImageSource(found.src).kind !== "none") {
      results.push({ alt: found.alt, src: found.src });
    }
    index = found.end;
  }

  return results;
}

interface FoundSpan {
  start: number;
  end: number;
  alt: string;
  src: string;
}

function readMarkdownImage(markdown: string, index: number): FoundSpan | null {
  if (markdown[index] !== "!" || markdown[index + 1] !== "[") return null;
  if (index > 0 && markdown[index - 1] === "\\") return null;
  const altEnd = markdown.indexOf("]", index + 2);
  if (altEnd < 0 || markdown[altEnd + 1] !== "(") return null;

  let cursor = altEnd + 2;
  while (cursor < markdown.length && /[ \t]/.test(markdown[cursor] ?? "")) cursor += 1;

  if (markdown[cursor] === "<") {
    const close = markdown.indexOf(">", cursor + 1);
    if (close < 0) return null;
    const paren = markdown.indexOf(")", close + 1);
    if (paren < 0) return null;
    const src = markdown.slice(cursor + 1, close).trim();
    if (!src) return null;
    return { start: index, end: paren + 1, alt: markdown.slice(index + 2, altEnd), src };
  }

  const srcStart = cursor;
  while (cursor < markdown.length && markdown[cursor] !== ")" && !/\s/.test(markdown[cursor] ?? "")) {
    cursor += 1;
  }
  const src = markdown.slice(srcStart, cursor).trim();
  if (!src) return null;
  while (cursor < markdown.length && markdown[cursor] !== ")") cursor += 1;
  if (cursor >= markdown.length) return null;
  return { start: index, end: cursor + 1, alt: markdown.slice(index + 2, altEnd), src };
}

function readHtmlImage(markdown: string, index: number): FoundSpan | null {
  if (markdown.slice(index, index + 4).toLowerCase() !== "<img") return null;
  const next = markdown[index + 4];
  if (next !== undefined && /[A-Za-z0-9]/.test(next)) return null;
  const end = markdown.indexOf(">", index + 4);
  if (end < 0) return null;
  const tag = markdown.slice(index, end + 1);
  const src = htmlAttr(tag, "src");
  if (!src) return null;
  return { start: index, end: end + 1, alt: htmlAttr(tag, "alt"), src };
}

function htmlAttr(tag: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  const value = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function computeCodeRanges(markdown: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let fence: { mark: string; length: number } | null = null;
  let lineStart = 0;

  for (let i = 0; i <= markdown.length; i += 1) {
    if (i !== markdown.length && markdown[i] !== "\n") continue;
    const line = markdown.slice(lineStart, i);
    if (fence) {
      ranges.push([lineStart, Math.min(markdown.length, i + 1)]);
      if (new RegExp(`^ {0,3}${fence.mark}{${fence.length},}\\s*$`).test(line.trimEnd())) {
        fence = null;
      }
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (open?.[1]) {
        fence = { mark: open[1][0] === "~" ? "~" : "`", length: open[1].length };
        ranges.push([lineStart, Math.min(markdown.length, i + 1)]);
      } else {
        coverInlineCode(markdown, lineStart, i, ranges);
      }
    }
    lineStart = i + 1;
  }
  return ranges;
}

function coverInlineCode(markdown: string, start: number, end: number, ranges: Array<[number, number]>): void {
  let i = start;
  while (i < end) {
    if (markdown[i] !== "`") {
      i += 1;
      continue;
    }
    let len = 0;
    while (i + len < end && markdown[i + len] === "`") len += 1;
    const close = markdown.indexOf("`".repeat(len), i + len);
    if (close < 0 || close >= end) {
      i += len;
      continue;
    }
    ranges.push([i, close + len]);
    i = close + len;
  }
}

function isIndexCovered(ranges: readonly (readonly [number, number])[], index: number): boolean {
  for (const [s, e] of ranges) {
    if (index < s) return false;
    if (index < e) return true;
  }
  return false;
}

function overlapsCovered(ranges: readonly (readonly [number, number])[], start: number, end: number): boolean {
  return ranges.some(([s, e]) => start < e && end > s);
}
