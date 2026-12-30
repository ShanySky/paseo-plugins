import { z } from "zod";
import { getSameOriginHostScriptUrls, loadHostBundle } from "./host-bundle-cache";
import {
  quoteAttachmentSchema,
  resolveModuleIds,
  type DraftInput,
  type QuoteAttachment,
} from "./host-draft-bridge";

export const COMPOSER_IMAGE_CORE_MODULES = {
  composerCompact: ["ComposerCompactAttachments"],
  compact: ["CompactAttachments"],
  chips: ["AttachmentChips"],
  chip: ["AttachmentChip"],
} as const;

export const COMPOSER_IMAGE_PREVIEW_MODULES = {
  preview: ["resolveAttachmentPreviewUrl", "releaseAttachmentPreviewUrl"],
} as const;

export const MAX_OWNED_PREVIEW_ENTRIES = 48;
export const MAX_OWNED_PREVIEW_BYTES = 48 * 1024 * 1024;
export const MAX_SINGLE_OWNED_PREVIEW_BYTES = 16 * 1024 * 1024;
export const MAX_CONCURRENT_PREVIEW_RESOLVES = 3;
export const MAX_VISIBLE_IMAGES = 6;
export const MAX_VISIBLE_QUOTES = 4;

const TRAY_HORIZONTAL_PADDING = 20;
const TRAY_GAP = 8;
const IMAGE_CARD_WIDTH = 68;
const QUOTE_CARD_MIN_WIDTH = 108;
const OVERFLOW_MIN_WIDTH = 34;

const callable = z.custom<(...args: unknown[]) => unknown>((value) => typeof value === "function");
const fiberSchema = z.object({
  tag: z.number().int(),
  child: z.unknown(),
  sibling: z.unknown(),
  return: z.unknown(),
  stateNode: z.unknown(),
  elementType: z.unknown(),
  memoizedProps: z.unknown(),
  memoizedState: z.unknown(),
});
type Fiber = z.infer<typeof fiberSchema>;
type FiberRoot = { current: unknown };

function isFiber(value: unknown): value is Fiber {
  return (
    typeof value === "object" &&
    value !== null &&
    ["child", "sibling", "return", "stateNode", "elementType", "memoizedProps", "memoizedState"].every((key) => key in value) &&
    fiberSchema.safeParse(value).success
  );
}

export interface ComposerImageMetadata extends Record<string, unknown> {
  id: string;
  storageType?: string;
  storageKey?: string;
  mimeType?: string;
  fileName?: string;
  byteSize?: number;
  size?: number;
}

export interface ComposerImageAttachment {
  readonly key: string;
  readonly kind: "image" | "restored";
  readonly attachmentIndex: number;
  readonly id: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly metadata: ComposerImageMetadata | null;
}

export interface NativeCompactEntry {
  readonly key: string;
  readonly title?: string;
  readonly type?: string;
  readonly lead?: { type?: string; metadata?: ComposerImageMetadata | null };
  readonly open?: { type?: string; metadata?: ComposerImageMetadata | null; run?: () => void } | null;
  readonly onRemove?: (() => void) | null;
}

export interface ComposerImageHost {
  readonly composerCompact: unknown;
  readonly compact: unknown;
  readonly chips: unknown;
  readonly chip: unknown;
  readonly resolvePreviewUrl?: (metadata: unknown) => Promise<string>;
  readonly releasePreviewUrl?: (input: { attachment: unknown; url: string }) => Promise<void>;
}

export interface NativeComposerAttachmentSnapshot {
  readonly tray: HTMLElement;
  readonly composerAttachments: readonly unknown[] | null;
  readonly entries: readonly NativeCompactEntry[];
  readonly disabled: boolean;
  readonly openChip: ((entry: NativeCompactEntry) => void) | null;
  readonly mountedChipKeys: ReadonlySet<string>;
  readonly borrowedSrcByKey: ReadonlyMap<string, string>;
  readonly visibleChipsByKey: ReadonlyMap<string, readonly HTMLElement[]>;
}

export type TrayConcealmentDecision =
  | { readonly mode: "hide-tray"; readonly targets: readonly HTMLElement[] }
  | { readonly mode: "hide-chips"; readonly targets: readonly HTMLElement[] }
  | { readonly mode: "fallback-legacy" };

export interface MixedTrayLayout {
  readonly visibleImages: number;
  readonly visibleQuotes: number;
  readonly overflowCount: number;
}

const localImageSchema = z.object({
  kind: z.literal("image"),
  metadata: z.object({
    id: z.string().min(1),
    fileName: z.string().optional(),
    mimeType: z.string().optional(),
    storageType: z.string().optional(),
    storageKey: z.string().optional(),
    byteSize: z.number().optional(),
    size: z.number().optional(),
  }).passthrough(),
}).passthrough();

const restoredImageSchema = z.object({
  kind: z.literal("agent_attachment"),
  attachment: z.object({
    type: z.literal("uploaded_file"),
    role: z.literal("image"),
    id: z.string().min(1),
    fileName: z.string().optional(),
    mimeType: z.string().optional(),
    size: z.number().optional(),
  }).passthrough(),
}).passthrough();

export function readDraftImages(input: DraftInput | undefined): ComposerImageAttachment[] {
  const result: ComposerImageAttachment[] = [];
  const attachments = input?.attachments;
  if (!Array.isArray(attachments)) return result;
  for (let index = 0; index < attachments.length; index += 1) {
    const raw = attachments[index];
    const local = localImageSchema.safeParse(raw);
    if (local.success) {
      const meta = local.data.metadata;
      result.push({
        key: `image:${meta.id}`,
        kind: "image",
        attachmentIndex: index,
        id: meta.id,
        fileName: meta.fileName?.trim() || "图片",
        mimeType: meta.mimeType?.trim() || "image/png",
        metadata: meta as ComposerImageMetadata,
      });
      continue;
    }
    const restored = restoredImageSchema.safeParse(raw);
    if (restored.success) {
      const att = restored.data.attachment;
      result.push({
        key: `restored:${att.id}`,
        kind: "restored",
        attachmentIndex: index,
        id: att.id,
        fileName: att.fileName?.trim() || "图片",
        mimeType: att.mimeType?.trim() || "image/png",
        metadata: null,
      });
    }
  }
  return result;
}

export function quoteEntryKey(attachment: QuoteAttachment): string {
  return `${attachment.pluginId}:${attachment.sourceId}:${attachment.item.id}`;
}

export function draftAttachmentIdentity(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const local = localImageSchema.safeParse(raw);
  if (local.success) return `image:${local.data.metadata.id}`;
  const restored = restoredImageSchema.safeParse(raw);
  if (restored.success) return `restored:${restored.data.attachment.id}`;
  const quote = quoteAttachmentSchema.safeParse(raw);
  if (quote.success) return quoteEntryKey(quote.data);
  const record = raw as Record<string, unknown>;
  const kind = typeof record.kind === "string" ? record.kind : null;
  if (!kind) return null;
  if (kind === "plugin_resource") {
    const pluginId = typeof record.pluginId === "string" ? record.pluginId : "";
    const sourceId = typeof record.sourceId === "string" ? record.sourceId : "";
    const item = record.item && typeof record.item === "object" ? (record.item as Record<string, unknown>) : null;
    const itemId = item && typeof item.id === "string" ? item.id : "";
    return pluginId && sourceId && itemId ? `${pluginId}:${sourceId}:${itemId}` : null;
  }
  if (kind === "file") {
    const att = record.attachment && typeof record.attachment === "object" ? (record.attachment as Record<string, unknown>) : null;
    return att && typeof att.id === "string" ? `file:${att.id}` : null;
  }
  if (kind === "workspace_file") {
    const path = typeof record.path === "string" ? record.path : (typeof record.relativePath === "string" ? record.relativePath : "");
    const start = typeof record.startLine === "number" ? record.startLine : "";
    const end = typeof record.endLine === "number" ? record.endLine : "";
    return path ? `workspace-file:${path}:${start}:${end}` : null;
  }
  if (kind === "agent_attachment") {
    const att = record.attachment && typeof record.attachment === "object" ? (record.attachment as Record<string, unknown>) : null;
    const type = att && typeof att.type === "string" ? att.type : "";
    const id = att && typeof att.id === "string" ? att.id : (att && typeof att.number === "number" ? String(att.number) : "");
    return type ? `agent:${type}:${id}` : null;
  }
  const item = record.item && typeof record.item === "object" ? (record.item as Record<string, unknown>) : null;
  if (item && typeof item.kind === "string" && (typeof item.number === "number" || typeof item.id === "string")) {
    return `${kind}:${item.kind}:${String(item.number ?? item.id)}`;
  }
  if (typeof record.id === "string" && record.id) return `${kind}:${record.id}`;
  return null;
}

export function previewCacheKey(metadata: ComposerImageMetadata): string {
  return [
    metadata.id,
    typeof metadata.storageType === "string" ? metadata.storageType : "",
    typeof metadata.storageKey === "string" ? metadata.storageKey : "",
    typeof metadata.mimeType === "string" ? metadata.mimeType : "",
  ].join("\0");
}

export function knownImageByteSize(metadata: ComposerImageMetadata | null | undefined): number | null {
  if (!metadata || typeof metadata !== "object") return null;
  const candidate = metadata.byteSize;
  if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate <= 0) return null;
  return candidate;
}

export function isUsableImageUrl(url: string | null | undefined): url is string {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  return /^(blob:|data:image\/|https?:|file:)/i.test(trimmed);
}

export function inspectComposerImageHost(modules: {
  composerCompact: unknown;
  compact: unknown;
  chips: unknown;
  chip: unknown;
  preview?: unknown;
}): ComposerImageHost {
  const composerCompactMod = z.object({ ComposerCompactAttachments: callable }).parse(modules.composerCompact);
  const compactMod = z.object({ CompactAttachments: callable }).parse(modules.compact);
  const chipsMod = z.object({ AttachmentChips: callable }).parse(modules.chips);
  const chipMod = z.object({ AttachmentChip: callable }).parse(modules.chip);

  const composerSource = Function.prototype.toString.call(composerCompactMod.ComposerCompactAttachments);
  const compactSource = Function.prototype.toString.call(compactMod.CompactAttachments);
  const chipsSource = Function.prototype.toString.call(chipsMod.AttachmentChips);
  const chipSource = Function.prototype.toString.call(chipMod.AttachmentChip);

  if (
    !composerSource.includes("composer-attachment-tray") ||
    !compactSource.includes("AttachmentLightbox") ||
    !chipsSource.includes("AttachmentChip") ||
    !["entry", "onOpen", "hidden"].every((term) => chipSource.includes(term))
  ) {
    throw new Error("Paseo 原生输入框附件组件已变化，降级保留原生图片栏。");
  }

  let resolvePreviewUrl: ComposerImageHost["resolvePreviewUrl"];
  let releasePreviewUrl: ComposerImageHost["releasePreviewUrl"];
  if (modules.preview && typeof modules.preview === "object") {
    const parsedPreview = z.object({
      resolveAttachmentPreviewUrl: callable,
      releaseAttachmentPreviewUrl: callable,
    }).safeParse(modules.preview);
    if (parsedPreview.success) {
      resolvePreviewUrl = (metadata: unknown) =>
        Promise.resolve(parsedPreview.data.resolveAttachmentPreviewUrl(metadata)).then((value) => {
          if (typeof value !== "string" || !value) throw new Error("无效的图片预览地址");
          return value;
        });
      releasePreviewUrl = (input: { attachment: unknown; url: string }) =>
        Promise.resolve(parsedPreview.data.releaseAttachmentPreviewUrl(input)).then(() => undefined);
    }
  }

  return {
    composerCompact: composerCompactMod.ComposerCompactAttachments,
    compact: compactMod.CompactAttachments,
    chips: chipsMod.AttachmentChips,
    chip: chipMod.AttachmentChip,
    resolvePreviewUrl,
    releasePreviewUrl,
  };
}

export async function discoverComposerImageHost(signal: AbortSignal): Promise<ComposerImageHost> {
  const requireModule = callable.parse(Reflect.get(globalThis, "__r"));
  const urls = getSameOriginHostScriptUrls();
  let lastError: unknown = null;
  for (const url of urls) {
    const bundle = await loadHostBundle(url, signal, "引用插件已关闭。");
    if (!bundle) continue;
    const { source } = bundle;
    if (!source.includes("ComposerCompactAttachments")) continue;
    let coreIds: Record<string, number>;
    try {
      coreIds = resolveModuleIds(source, COMPOSER_IMAGE_CORE_MODULES);
    } catch (error) {
      lastError = error;
      continue;
    }
    let previewMod: unknown;
    try {
      const previewIds = resolveModuleIds(source, COMPOSER_IMAGE_PREVIEW_MODULES);
      previewMod = requireModule(previewIds.preview);
    } catch {
      previewMod = undefined;
    }
    try {
      return inspectComposerImageHost({
        composerCompact: requireModule(coreIds.composerCompact),
        compact: requireModule(coreIds.compact),
        chips: requireModule(coreIds.chips),
        chip: requireModule(coreIds.chip),
        preview: previewMod,
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("未找到 Paseo 原生输入框附件组件，降级保留原生图片栏。");
}

function findCommittedFiberRoot(element: HTMLElement): FiberRoot | null {
  const keys = Object.keys(element).filter((key) => key.startsWith("__reactFiber$"));
  if (keys.length !== 1) return null;
  let node: unknown = Reflect.get(element, keys[0]!);
  const seen = new Set<unknown>();
  while (isFiber(node) && !seen.has(node)) {
    seen.add(node);
    if (node.tag === 3) {
      const root = node.stateNode;
      if (
        typeof root === "object" &&
        root !== null &&
        "current" in root &&
        isFiber((root as FiberRoot).current) &&
        ((root as FiberRoot).current as Fiber).tag === 3 &&
        ((root as FiberRoot).current as Fiber).stateNode === root
      ) {
        return root as FiberRoot;
      }
      return null;
    }
    node = node.return;
  }
  return null;
}

function findCommittedFiberForElement(root: FiberRoot, target: HTMLElement): Fiber | null {
  const ancestors = new Set<HTMLElement>();
  for (let el: HTMLElement | null = target; el; el = el.parentElement) ancestors.add(el);
  const stack: unknown[] = [root.current];
  const seen = new Set<unknown>();
  const matches: Fiber[] = [];
  while (stack.length > 0) {
    const raw = stack.pop();
    if (!raw) continue;
    if (!isFiber(raw) || seen.has(raw)) return null;
    seen.add(raw);
    if (raw.sibling !== null) stack.push(raw.sibling);
    if (raw.tag === 4) continue;
    if ((raw.tag === 22 || raw.tag === 23) && raw.memoizedState !== null) continue;
    if (raw.stateNode instanceof HTMLElement) {
      if (raw.stateNode === target) {
        matches.push(raw);
        continue;
      }
      if (!ancestors.has(raw.stateNode)) continue;
    }
    if (raw.child !== null) stack.push(raw.child);
  }
  return matches.length === 1 ? matches[0]! : null;
}

function parseEntry(raw: unknown): NativeCompactEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.key !== "string" || !record.key) return null;
  const leadRaw = record.lead && typeof record.lead === "object" ? (record.lead as Record<string, unknown>) : undefined;
  const openRaw = record.open && typeof record.open === "object" ? (record.open as Record<string, unknown>) : null;
  return {
    key: record.key,
    title: typeof record.title === "string" ? record.title : undefined,
    type: typeof record.type === "string" ? record.type : undefined,
    lead: leadRaw
      ? {
          type: typeof leadRaw.type === "string" ? leadRaw.type : undefined,
          metadata: leadRaw.metadata && typeof leadRaw.metadata === "object" ? (leadRaw.metadata as ComposerImageMetadata) : null,
        }
      : undefined,
    open: openRaw
      ? {
          type: typeof openRaw.type === "string" ? openRaw.type : undefined,
          metadata: openRaw.metadata && typeof openRaw.metadata === "object" ? (openRaw.metadata as ComposerImageMetadata) : null,
          run: typeof openRaw.run === "function" ? (openRaw.run as () => void) : undefined,
        }
      : null,
    onRemove: typeof record.onRemove === "function" ? (record.onRemove as () => void) : null,
  };
}

export function inspectNativeComposerAttachments(
  rootElement: HTMLElement,
  host: ComposerImageHost,
): NativeComposerAttachmentSnapshot | null {
  const trays = Array.from(rootElement.querySelectorAll<HTMLElement>('[data-testid="composer-attachment-tray"]'));
  if (trays.length !== 1) return null;
  const tray = trays[0]!;
  const fiberRoot = findCommittedFiberRoot(tray);
  if (!fiberRoot) return null;
  const current = fiberRoot.current;
  const trayFiber = findCommittedFiberForElement(fiberRoot, tray);
  if (!trayFiber || fiberRoot.current !== current) return null;

  // Locate enclosing ComposerCompactAttachments fiber on the committed ancestor chain.
  let composerAttachments: readonly unknown[] | null = null;
  let ancestor: unknown = trayFiber.return;
  const seenAncestors = new Set<unknown>();
  let composerHits = 0;
  while (isFiber(ancestor) && !seenAncestors.has(ancestor)) {
    seenAncestors.add(ancestor);
    if (ancestor.elementType === host.composerCompact) {
      composerHits += 1;
      const props = ancestor.memoizedProps;
      if (props && typeof props === "object" && Array.isArray((props as Record<string, unknown>).attachments)) {
        composerAttachments = (props as Record<string, unknown>).attachments as readonly unknown[];
      }
    }
    ancestor = ancestor.return;
  }
  if (composerHits > 1) composerAttachments = null;

  // Traverse committed subtree inside trayFiber to find unique CompactAttachments, AttachmentChips.onOpen, and AttachmentChip nodes.
  const compactFibers: Fiber[] = [];
  let openChip: ((entry: NativeCompactEntry) => void) | null = null;
  let openChipEntriesRef: unknown = null;
  const mountedChipKeys = new Set<string>();
  const borrowedSrcByKey = new Map<string, string>();
  const visibleChipsByKey = new Map<string, HTMLElement[]>();

  const stack: Array<{ node: unknown; inCompact: boolean; chipKey: string | null; chipHidden: boolean; chipHostCaptured: boolean }> = [
    { node: trayFiber.child, inCompact: false, chipKey: null, chipHidden: false, chipHostCaptured: false },
  ];
  const seen = new Set<unknown>();
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (!item.node) continue;
    if (!isFiber(item.node) || seen.has(item.node)) return null;
    const node = item.node;
    seen.add(node);
    if (node.sibling !== null) stack.push({ ...item, node: node.sibling });
    if (node.tag === 4) continue;
    if ((node.tag === 22 || node.tag === 23) && node.memoizedState !== null) continue;

    let inCompact = item.inCompact;
    if (node.elementType === host.compact) {
      compactFibers.push(node);
      inCompact = true;
    }

    if (inCompact && node.elementType === host.chips) {
      const props = node.memoizedProps;
      if (props && typeof props === "object") {
        const record = props as Record<string, unknown>;
        if (typeof record.onOpen === "function") {
          const compactProps = compactFibers.length === 1 && compactFibers[0]!.memoizedProps && typeof compactFibers[0]!.memoizedProps === "object"
            ? (compactFibers[0]!.memoizedProps as Record<string, unknown>)
            : null;
          if (!compactProps || record.entries === compactProps.entries) {
            openChip = record.onOpen as (entry: NativeCompactEntry) => void;
            openChipEntriesRef = record.entries;
          }
        }
      }
    }

    let chipKey = item.chipKey;
    let chipHidden = item.chipHidden;
    let chipHostCaptured = item.chipHostCaptured;
    if (inCompact && node.elementType === host.chip) {
      const props = node.memoizedProps;
      if (props && typeof props === "object") {
        const record = props as Record<string, unknown>;
        const entry = parseEntry(record.entry);
        if (entry) {
          chipKey = entry.key;
          chipHidden = record.hidden === true;
          chipHostCaptured = false;
          mountedChipKeys.add(entry.key);
        }
      }
    }

    if (chipKey && node.stateNode instanceof HTMLElement) {
      if (!chipHidden && !chipHostCaptured) {
        const list = visibleChipsByKey.get(chipKey) ?? [];
        list.push(node.stateNode);
        visibleChipsByKey.set(chipKey, list);
      }
      chipHostCaptured = true;
      if (!borrowedSrcByKey.has(chipKey)) {
        const img = node.stateNode.tagName === "IMG" ? node.stateNode : node.stateNode.querySelector("img");
        const src = img?.getAttribute("src") ?? (img instanceof HTMLImageElement ? img.src : "");
        if (isUsableImageUrl(src)) {
          borrowedSrcByKey.set(chipKey, src);
        }
      }
    }

    if (node.child !== null) {
      stack.push({ node: node.child, inCompact, chipKey, chipHidden, chipHostCaptured });
    }
  }

  if (fiberRoot.current !== current || compactFibers.length !== 1) return null;
  const compactProps = compactFibers[0]!.memoizedProps;
  if (!compactProps || typeof compactProps !== "object") return null;
  const rawEntries = (compactProps as Record<string, unknown>).entries;
  if (!Array.isArray(rawEntries)) return null;
  const entries: NativeCompactEntry[] = [];
  for (const raw of rawEntries) {
    const parsed = parseEntry(raw);
    if (!parsed) return null;
    entries.push(parsed);
  }
  if (openChip && openChipEntriesRef !== null && openChipEntriesRef !== rawEntries) {
    openChip = null;
  }

  return {
    tray,
    composerAttachments,
    entries,
    disabled: (compactProps as Record<string, unknown>).disabled === true,
    openChip,
    mountedChipKeys,
    borrowedSrcByKey,
    visibleChipsByKey,
  };
}

export function evaluateNativeTrayConcealment(options: {
  snapshot: NativeComposerAttachmentSnapshot | null;
  draftImages: readonly ComposerImageAttachment[];
  quotes: readonly QuoteAttachment[];
  hasImageHost: boolean;
  imageTakeoverReady: boolean;
  forcedNativeFallback: boolean;
}): TrayConcealmentDecision {
  const { snapshot, draftImages, quotes, hasImageHost, imageTakeoverReady, forcedNativeFallback } = options;
  if (forcedNativeFallback) {
    return { mode: "hide-chips", targets: [] };
  }
  if (!hasImageHost) {
    return { mode: "fallback-legacy" };
  }
  if (!imageTakeoverReady || !snapshot) {
    // Modern host detected but Fiber snapshot is currently unconfirmed: do NOT fall back to blind hiding.
    return { mode: "hide-chips", targets: [] };
  }
  if (snapshot.entries.length === 0) {
    return { mode: "hide-chips", targets: [] };
  }

  const imageKeys = new Set<string>();
  for (const img of draftImages) {
    if (imageKeys.has(img.key)) return { mode: "hide-chips", targets: [] };
    imageKeys.add(img.key);
  }
  const quoteKeys = new Set<string>();
  for (const quote of quotes) {
    const key = quoteEntryKey(quote);
    if (quoteKeys.has(key) || imageKeys.has(key)) return { mode: "hide-chips", targets: [] };
    quoteKeys.add(key);
  }

  const expectedCount = imageKeys.size + quoteKeys.size;
  const seenEntryKeys = new Set<string>();
  const duplicateKeys = new Set<string>();
  let allHandledAndReady = expectedCount > 0 && snapshot.entries.length === expectedCount;

  const readyHandledKeys = new Set<string>();
  for (const entry of snapshot.entries) {
    if (seenEntryKeys.has(entry.key)) {
      allHandledAndReady = false;
      duplicateKeys.add(entry.key);
      continue;
    }
    if (entry.key.startsWith("pending:")) {
      allHandledAndReady = false;
      continue;
    }
    seenEntryKeys.add(entry.key);
    if (imageKeys.has(entry.key)) {
      const ready = entry.lead?.type === "image" && entry.lead.metadata !== null && typeof entry.lead.metadata === "object";
      if (ready) readyHandledKeys.add(entry.key);
      else allHandledAndReady = false;
      continue;
    }
    if (quoteKeys.has(entry.key)) {
      readyHandledKeys.add(entry.key);
      continue;
    }
    allHandledAndReady = false;
  }

  for (const dup of duplicateKeys) {
    readyHandledKeys.delete(dup);
  }

  if (allHandledAndReady && readyHandledKeys.size === expectedCount) {
    return { mode: "hide-tray", targets: [snapshot.tray] };
  }

  // Mixed attachments (e.g., pending files, workspace attachments, regular files):
  // Never hide the tray or measurement row; only hide uniquely confirmed visible chips for ready handled items.
  const chipTargets: HTMLElement[] = [];
  for (const key of readyHandledKeys) {
    const nodes = snapshot.visibleChipsByKey.get(key) ?? [];
    if (nodes.length === 1 && snapshot.tray.contains(nodes[0]!)) {
      chipTargets.push(nodes[0]!);
    }
  }
  return { mode: "hide-chips", targets: chipTargets };
}

export function invokeSafeNativeImageRemove(options: {
  rootElement: HTMLElement;
  host: ComposerImageHost;
  draftAttachments: readonly unknown[];
  targetKey: string;
  targetAttachmentIndex: number;
}): { ok: true } | { ok: false; reason: string } {
  const { rootElement, host, draftAttachments, targetKey, targetAttachmentIndex } = options;
  const snapshot = inspectNativeComposerAttachments(rootElement, host);
  if (!snapshot) return { ok: false, reason: "未找到已提交的原生附件组件" };
  if (snapshot.disabled) return { ok: false, reason: "原生附件栏处于锁定状态" };
  if (!snapshot.composerAttachments) return { ok: false, reason: "未读取到原生源附件数组" };
  if (
    targetAttachmentIndex < 0 ||
    targetAttachmentIndex >= draftAttachments.length ||
    snapshot.composerAttachments.length < draftAttachments.length
  ) {
    return { ok: false, reason: "草稿与原生附件数组长度不一致" };
  }

  // Verify the entire draft attachment prefix matches ComposerCompactAttachments.attachments in order
  // (4016 only appends workspace attachments at the tail).
  for (let i = 0; i < draftAttachments.length; i += 1) {
    if (draftAttachments[i] === snapshot.composerAttachments[i]) continue;
    const draftId = draftAttachmentIdentity(draftAttachments[i]);
    const nativeId = draftAttachmentIdentity(snapshot.composerAttachments[i]);
    if (!draftId || !nativeId || draftId !== nativeId) {
      return { ok: false, reason: "草稿与原生附件顺序不同步" };
    }
  }
  if (draftAttachmentIdentity(draftAttachments[targetAttachmentIndex]) !== targetKey) {
    return { ok: false, reason: "目标图片在草稿中的位置已变化" };
  }

  const matchingEntries = snapshot.entries.filter((entry) => entry.key === targetKey);
  if (matchingEntries.length !== 1 || typeof matchingEntries[0]!.onRemove !== "function") {
    return { ok: false, reason: "未找到唯一的原生图片删除回调" };
  }
  try {
    matchingEntries[0]!.onRemove();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export function invokeSafeNativeImageOpen(options: {
  rootElement: HTMLElement;
  host: ComposerImageHost;
  targetKey: string;
}): boolean {
  const { rootElement, host, targetKey } = options;
  const snapshot = inspectNativeComposerAttachments(rootElement, host);
  if (!snapshot || !snapshot.openChip) return false;
  const matches = snapshot.entries.filter((entry) => entry.key === targetKey);
  if (matches.length !== 1) return false;
  const entry = matches[0]!;
  if (entry.open?.type !== "image" || !entry.open.metadata) return false;
  snapshot.openChip(entry);
  return true;
}

export function computeMixedTrayLayout(options: {
  containerWidth: number;
  imageCount: number;
  quoteCount: number;
}): MixedTrayLayout {
  const { imageCount, quoteCount } = options;
  if (imageCount <= 0 && quoteCount <= 0) {
    return { visibleImages: 0, visibleQuotes: 0, overflowCount: 0 };
  }
  const available =
    options.containerWidth > 0 && Number.isFinite(options.containerWidth)
      ? Math.max(0, options.containerWidth - TRAY_HORIZONTAL_PADDING)
      : 640;

  const widthFor = (imgs: number, quotes: number): number => {
    const items = imgs + quotes;
    if (items <= 0) return 0;
    return imgs * IMAGE_CARD_WIDTH + quotes * QUOTE_CARD_MIN_WIDTH + (items - 1) * TRAY_GAP;
  };

  if (
    imageCount <= MAX_VISIBLE_IMAGES &&
    quoteCount <= MAX_VISIBLE_QUOTES &&
    widthFor(imageCount, quoteCount) <= available
  ) {
    return { visibleImages: imageCount, visibleQuotes: quoteCount, overflowCount: 0 };
  }

  const budget = Math.max(0, available - OVERFLOW_MIN_WIDTH - TRAY_GAP);

  if (quoteCount === 0) {
    const fitImages = Math.max(1, Math.min(imageCount, MAX_VISIBLE_IMAGES, Math.floor((budget + TRAY_GAP) / (IMAGE_CARD_WIDTH + TRAY_GAP))));
    return { visibleImages: fitImages, visibleQuotes: 0, overflowCount: Math.max(0, imageCount - fitImages) };
  }

  if (imageCount === 0) {
    const fitQuotes = Math.max(1, Math.min(quoteCount, MAX_VISIBLE_QUOTES, Math.floor((budget + TRAY_GAP) / (QUOTE_CARD_MIN_WIDTH + TRAY_GAP))));
    return { visibleImages: 0, visibleQuotes: fitQuotes, overflowCount: Math.max(0, quoteCount - fitQuotes) };
  }

  // Both images and quotes exist and overflow:
  // Always reserve at least 1 rightmost slot for quotes; fill remaining budget with leftmost images first,
  // and if all images fit with room to spare, expand visible quotes.
  let visibleQuotes = 1;
  const remainingForImages = budget - QUOTE_CARD_MIN_WIDTH - TRAY_GAP;
  const visibleImages = remainingForImages >= IMAGE_CARD_WIDTH
    ? Math.min(imageCount, MAX_VISIBLE_IMAGES, Math.floor((remainingForImages + TRAY_GAP) / (IMAGE_CARD_WIDTH + TRAY_GAP)))
    : 0;

  if (visibleImages === imageCount) {
    while (
      visibleQuotes < Math.min(quoteCount, MAX_VISIBLE_QUOTES) &&
      widthFor(visibleImages, visibleQuotes + 1) <= budget
    ) {
      visibleQuotes += 1;
    }
  }

  const overflowCount = Math.max(0, (imageCount - visibleImages) + (quoteCount - visibleQuotes));
  return { visibleImages, visibleQuotes, overflowCount };
}

export interface PreviewUrlPoolOptions {
  readonly resolvePreviewUrl: (metadata: unknown) => Promise<string>;
  readonly releasePreviewUrl?: (input: { attachment: unknown; url: string }) => Promise<void>;
  readonly onChange: () => void;
  readonly onRelease?: (key: string, token: number) => void;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxSingleBytes?: number;
  readonly maxConcurrent?: number;
}

interface ResolvedPreviewRecord {
  readonly url: string;
  readonly attachment: ComposerImageMetadata;
  readonly bytes: number;
  readonly token: number;
}

interface InFlightPreviewRecord {
  readonly token: number;
  readonly attachment: ComposerImageMetadata;
  readonly bytes: number;
  cancelled: boolean;
}

export type PreviewAcquireResult =
  | { readonly status: "ready"; readonly url: string; readonly token: number }
  | { readonly status: "loading"; readonly token: number }
  | { readonly status: "placeholder" };

/**
 * Bounded pool strictly for plugin-owned fallback preview URLs (when native <img> src is unavailable).
 * Borrowed native URLs never enter this pool and are never released by the plugin.
 * Budget bounds apply to plugin-owned source byteSize only.
 */
export class PreviewUrlPool {
  private readonly resolvePreviewUrl: (metadata: unknown) => Promise<string>;
  private readonly releasePreviewUrl?: (input: { attachment: unknown; url: string }) => Promise<void>;
  private readonly onChange: () => void;
  private readonly onRelease?: (key: string, token: number) => void;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxSingleBytes: number;
  private readonly maxConcurrent: number;

  private readonly resolved = new Map<string, ResolvedPreviewRecord>();
  private readonly inFlight = new Map<string, InFlightPreviewRecord>();
  private readonly failed = new Set<string>();
  private activeKeys = new Set<string>();
  private hasBudgetDeferredWaiter = false;
  private resolvedBytes = 0;
  private inFlightBytes = 0;
  private inFlightCount = 0;
  private nextToken = 0;
  private disposed = false;

  constructor(options: PreviewUrlPoolOptions) {
    this.resolvePreviewUrl = options.resolvePreviewUrl;
    this.releasePreviewUrl = options.releasePreviewUrl;
    this.onChange = options.onChange;
    this.onRelease = options.onRelease;
    this.maxEntries = options.maxEntries ?? MAX_OWNED_PREVIEW_ENTRIES;
    this.maxBytes = options.maxBytes ?? MAX_OWNED_PREVIEW_BYTES;
    this.maxSingleBytes = options.maxSingleBytes ?? MAX_SINGLE_OWNED_PREVIEW_BYTES;
    this.maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_PREVIEW_RESOLVES;
  }

  private safeRelease(attachment: ComposerImageMetadata, url: string) {
    if (!this.releasePreviewUrl) return;
    void Promise.resolve(this.releasePreviewUrl({ attachment, url })).catch(() => {});
  }

  private evictInactive(neededBytes: number, neededSlots: number): boolean {
    for (const [key, record] of this.resolved) {
      if (this.activeKeys.has(key)) continue;
      if (
        this.resolved.size + this.inFlightCount + neededSlots <= this.maxEntries &&
        this.resolvedBytes + this.inFlightBytes + neededBytes <= this.maxBytes
      ) {
        break;
      }
      this.resolved.delete(key);
      this.resolvedBytes -= record.bytes;
      this.onRelease?.(key, record.token);
      this.safeRelease(record.attachment, record.url);
    }
    return (
      this.resolved.size + this.inFlightCount + neededSlots <= this.maxEntries &&
      this.resolvedBytes + this.inFlightBytes + neededBytes <= this.maxBytes
    );
  }

  acquire(metadata: ComposerImageMetadata | null | undefined): PreviewAcquireResult {
    if (this.disposed || !metadata) return { status: "placeholder" };
    const key = previewCacheKey(metadata);
    const existing = this.resolved.get(key);
    if (existing) {
      this.activeKeys.add(key);
      // Refresh LRU position.
      this.resolved.delete(key);
      this.resolved.set(key, existing);
      return { status: "ready", url: existing.url, token: existing.token };
    }

    const bytes = knownImageByteSize(metadata);
    if (bytes === null || bytes > this.maxSingleBytes) {
      return { status: "placeholder" };
    }

    const running = this.inFlight.get(key);
    if (running && !running.cancelled) {
      this.activeKeys.add(key);
      return { status: "loading", token: running.token };
    }

    if (this.failed.has(key)) {
      return { status: "placeholder" };
    }

    if (this.inFlightCount >= this.maxConcurrent) {
      this.hasBudgetDeferredWaiter = true;
      return { status: "placeholder" };
    }

    if (!this.evictInactive(bytes, 1)) {
      this.hasBudgetDeferredWaiter = true;
      return { status: "placeholder" };
    }
    this.activeKeys.add(key);

    const token = ++this.nextToken;
    const record: InFlightPreviewRecord = { token, attachment: metadata, bytes, cancelled: false };
    this.inFlight.set(key, record);
    this.inFlightCount += 1;
    this.inFlightBytes += bytes;

    let shouldNotify = false;
    void this.resolvePreviewUrl(metadata)
      .then((url) => {
        const isCurrent = !this.disposed && !record.cancelled && this.activeKeys.has(key) && this.inFlight.get(key) === record;
        if (!isUsableImageUrl(url)) {
          if (isCurrent) {
            this.failed.add(key);
          }
          return;
        }
        if (!isCurrent) {
          this.safeRelease(metadata, url);
          return;
        }
        const prev = this.resolved.get(key);
        if (prev) {
          this.resolved.delete(key);
          this.resolvedBytes -= prev.bytes;
          this.onRelease?.(key, prev.token);
          this.safeRelease(prev.attachment, prev.url);
        }
        this.resolved.set(key, { url, attachment: metadata, bytes, token });
        this.resolvedBytes += bytes;
        shouldNotify = true;
      })
      .catch(() => {
        if (!this.disposed && !record.cancelled && this.activeKeys.has(key) && this.inFlight.get(key) === record) {
          this.failed.add(key);
        }
      })
      .finally(() => {
        if (this.inFlight.get(key) === record) {
          this.inFlight.delete(key);
        }
        this.inFlightCount = Math.max(0, this.inFlightCount - 1);
        this.inFlightBytes = Math.max(0, this.inFlightBytes - bytes);
        if (!this.disposed && (shouldNotify || (this.hasBudgetDeferredWaiter && this.activeKeys.size > 0))) {
          this.hasBudgetDeferredWaiter = false;
          this.onChange();
        }
      });

    return { status: "loading", token };
  }

  retain(nextActiveKeys: ReadonlySet<string>) {
    this.activeKeys = new Set(nextActiveKeys);
    for (const [key, running] of this.inFlight) {
      if (!this.activeKeys.has(key)) {
        running.cancelled = true;
      }
    }
    for (const key of this.failed) {
      if (!this.activeKeys.has(key)) this.failed.delete(key);
    }
    let releasedAny = false;
    for (const [key, record] of this.resolved) {
      if (!this.activeKeys.has(key)) {
        this.resolved.delete(key);
        this.resolvedBytes -= record.bytes;
        this.onRelease?.(key, record.token);
        this.safeRelease(record.attachment, record.url);
        releasedAny = true;
      }
    }
    if (!this.disposed && releasedAny && this.hasBudgetDeferredWaiter && this.activeKeys.size > 0) {
      this.hasBudgetDeferredWaiter = false;
      this.onChange();
    }
  }

  stats(): Readonly<{ resolvedCount: number; resolvedBytes: number; inFlightCount: number; inFlightBytes: number }> {
    return {
      resolvedCount: this.resolved.size,
      resolvedBytes: this.resolvedBytes,
      inFlightCount: this.inFlightCount,
      inFlightBytes: this.inFlightBytes,
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.activeKeys.clear();
    this.failed.clear();
    for (const running of this.inFlight.values()) {
      running.cancelled = true;
    }
    for (const [key, record] of this.resolved) {
      this.onRelease?.(key, record.token);
      this.safeRelease(record.attachment, record.url);
    }
    this.resolved.clear();
    this.resolvedBytes = 0;
  }
}
