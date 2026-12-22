import type { PluginTheme } from "@getpaseo/plugin";
import { Platform, Share } from "react-native";
import { baseName, classifyImageSource, imageLabel, type ImageItem } from "../shared/images";
import { type ChatImageViewerPreferences, resolveConfiguredAccent } from "../shared/settings";
import {
  fetchWorkspaceImages,
  getCachedBitmap,
  getCurrentPreferences,
  getCurrentTheme,
  getWorkspaceImagesCache,
  resolveImageBitmap,
  subscribePreferences,
  subscribeTheme,
} from "./store";

// Minimal DOM declarations so the plugin typechecks without tsconfig "DOM" lib.
interface DomRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface DomStyle {
  [key: string]: string;
  cssText: string;
  backgroundImage: string;
  transform: string;
  cursor: string;
  position: string;
  display: string;
  opacity: string;
}

interface DomNode {
  readonly nodeType: number;
  readonly parentElement: DomElement | null;
  readonly isConnected: boolean;
}

interface DomElement extends DomNode {
  id: string;
  tagName: string;
  style: DomStyle;
  textContent: string | null;
  innerHTML: string;
  children: ArrayLike<DomElement>;
  dataset: Record<string, string | undefined>;
  readonly scrollWidth?: number;
  readonly clientWidth?: number;
  disabled?: boolean;
  src?: string;
  currentSrc?: string;
  alt?: string;
  title?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  href?: string;
  download?: string;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onclick: ((ev: DomMouseEvent) => void) | null;
  onmousedown: ((ev: DomMouseEvent) => void) | null;
  ondblclick: (() => void) | null;
  onwheel: ((ev: DomWheelEvent) => void) | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  contains?(other: DomNode | null): boolean;
  closest(selector: string): DomElement | null;
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  getBoundingClientRect(): DomRect;
  appendChild<T extends DomNode>(child: T): T;
  insertBefore<T extends DomNode>(node: T, ref: DomNode | null): T;
  remove(): void;
  click(): void;
  addEventListener(type: string, listener: (ev: unknown) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (ev: unknown) => void, capture?: boolean): void;
}

interface DomMouseEvent {
  target: DomElement | null;
  clientX: number;
  clientY: number;
  button: number;
  altKey: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

interface DomWheelEvent extends DomMouseEvent {
  deltaY: number;
}

interface DomKeyboardEvent {
  target: DomElement | null;
  key: string;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

interface DomMutationRecord {
  target: DomNode;
  addedNodes: ArrayLike<DomNode>;
  removedNodes: ArrayLike<DomNode>;
}

interface DomMutationObserver {
  observe(target: DomNode, options: Record<string, unknown>): void;
  disconnect(): void;
}

interface DomResizeObserver {
  observe(target: DomElement): void;
  disconnect(): void;
}

declare const ResizeObserver: (new (cb: () => void) => DomResizeObserver) | undefined;

declare const document: {
  head: DomElement | null;
  body: DomElement | null;
  documentElement: DomElement;
  getElementById(id: string): DomElement | null;
  createElement(tag: string): DomElement;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  elementsFromPoint(x: number, y: number): DomElement[];
};

declare const window: {
  MutationObserver: new (cb: (records: DomMutationRecord[]) => void) => DomMutationObserver;
  getComputedStyle(el: DomElement): { backgroundImage?: string; position?: string; display?: string };
  setTimeout(cb: () => void, ms: number): number;
  clearTimeout(id: number): void;
  addEventListener(type: string, listener: (ev: unknown) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (ev: unknown) => void, capture?: boolean): void;
};

interface DomBlob {
  readonly size: number;
  readonly type: string;
}

interface DomFileReader {
  result: string | ArrayBuffer | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(blob: DomBlob): void;
}

declare const fetch:
  | ((input: string) => Promise<{ ok: boolean; blob(): Promise<DomBlob> }>)
  | undefined;
declare const FileReader: (new () => DomFileReader) | undefined;

export interface LightboxImageInput {
  uri: string;
  label: string;
  rawSrc?: string;
  kind?: "file" | "remote" | "data";
  filePath?: string | null;
  cwd?: string;
  agentId?: string | null;
  workspaceId?: string | null;
  galleryItems?: ImageItem[];
  initialIndex?: number;
  hintPath?: string | null;
  messageId?: string | null;
  messageImageIndex?: number;
  virtualRowIndex?: number;
  domIndex?: number;
  domTotal?: number;
  sameHintIndex?: number;
  sameHintTotal?: number;
}

export interface WebImageBridgeOptions {
  getActiveContext: (agentIdHint?: string | null) => { workspaceId: string | null; agentId: string | null };
  onOpenSplit: (input: LightboxImageInput) => void;
}

interface DetectedChatImage {
  element: DomElement;
  uri: string;
  label: string;
  isUserMessage: boolean;
}

interface GallerySlide {
  uri: string | null;
  rawSrc: string;
  label: string;
  kind: "file" | "remote" | "data";
  filePath: string | null;
  cwd: string;
  agentId: string | null;
  messageId?: string | null;
  messageImageIndex?: number;
}

const STYLE_ID = "paseo-chat-image-viewer-style";
const ZOOM_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
const SPLIT_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><line x1="12" y1="3" x2="12" y2="21"/></svg>';

let activeSplitHandler: ((input: LightboxImageInput) => void) | null = null;
let activeContextGetter: ((agentIdHint?: string | null) => { workspaceId: string | null; agentId: string | null }) | null = null;
let closeCurrentLightbox: (() => void) | null = null;

function isValidImageUri(uri: string): boolean {
  const trimmed = uri.trim();
  if (!trimmed) return false;
  return /^(?:data:image\/|https?:\/\/|blob:|file:\/\/)/i.test(trimmed);
}

function parseBackgroundUrl(bg: string | undefined): string | null {
  if (!bg || bg === "none") return null;
  const match = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/i.exec(bg);
  const url = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
  return url ? url.trim() : null;
}

const CONVERSATION_SCROLL_SELECTOR = "[data-testid='agent-chat-scroll']";
const CONVERSATION_ROW_SELECTOR =
  "[data-history-row-id], [data-message-id], [data-testid='user-message'], [data-testid='assistant-message'], [data-umd-images='1']";
const CONVERSATION_CANDIDATE_SELECTOR =
  "[data-testid='agent-chat-scroll'] img, [data-testid='agent-chat-scroll'] [role='img']";

const OUTER_EXCLUDED_SELECTOR =
  "[data-civ-lightbox], [data-testid='civ-panel'], [data-testid='message-input-root'], [role='dialog'], nav, aside, [role='navigation'], header, [data-umd-img-hidden='1']";

function isOuterExcludedContainer(el: DomElement): boolean {
  return Boolean(el.closest(OUTER_EXCLUDED_SELECTOR));
}

function isExcludedContainer(el: DomElement): boolean {
  return isOuterExcludedContainer(el) || Boolean(el.closest("[data-civ-header-actions], [data-civ-badge]"));
}

/**
 * Only images inside an active conversation timeline row should receive viewer overlays or click interception.
 */
function isInConversationContext(el: DomElement): boolean {
  if (!el.closest(CONVERSATION_SCROLL_SELECTOR)) return false;
  return Boolean(el.closest(CONVERSATION_ROW_SELECTOR));
}

function isOwnCivNode(node: DomNode | null): boolean {
  if (!node || node.nodeType !== 1) return false;
  const el = node as DomElement;
  return Boolean(
    el.hasAttribute("data-civ-lightbox") ||
      el.hasAttribute("data-civ-header-actions") ||
      el.hasAttribute("data-civ-badge") ||
      el.closest("[data-civ-lightbox], [data-civ-header-actions], [data-civ-badge]"),
  );
}

function isElementHidden(el: DomElement): boolean {
  if (el.closest("[data-umd-img-hidden='1']")) return true;
  const cs = window.getComputedStyle(el);
  return cs.display === "none";
}

function isUserMessageElement(el: DomElement, rawLabel: string): boolean {
  if (el.closest("[data-umd-images='1'], [data-testid='user-message']")) return true;
  if (rawLabel.trim().toLowerCase() === "attached image") return true;
  return false;
}

function cleanImageLabel(uri: string, rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (trimmed && trimmed.toLowerCase() !== "attached image" && trimmed.toLowerCase() !== "image") {
    return trimmed;
  }
  return imageLabel(uri, trimmed);
}

function extractImageFromElement(el: DomElement, minW = 64, minH = 48): DetectedChatImage | null {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  if (isExcludedContainer(el) || isElementHidden(el) || !isInConversationContext(el)) return null;

  let uri = "";
  let rawLabel = "";

  if (el.tagName === "IMG") {
    uri = (el.currentSrc || el.src || "").trim();
    rawLabel = (el.alt || el.getAttribute("aria-label") || "").trim();
  } else if (el.getAttribute("role") === "img" || el.style?.backgroundImage) {
    const nestedImg = el.querySelector("img");
    if (nestedImg) {
      uri = (nestedImg.currentSrc || nestedImg.src || "").trim();
      rawLabel = (
        nestedImg.alt ||
        nestedImg.getAttribute("aria-label") ||
        el.getAttribute("aria-label") ||
        ""
      ).trim();
    }
    if (!uri) {
      const bg = el.style?.backgroundImage || window.getComputedStyle(el).backgroundImage;
      uri = parseBackgroundUrl(bg) ?? "";
      rawLabel = (el.getAttribute("aria-label") || "").trim();
    }
  }

  if (!isValidImageUri(uri)) return null;

  const rect = el.getBoundingClientRect();
  if (rect.width < minW || rect.height < minH) return null;

  return {
    element: el,
    uri,
    label: cleanImageLabel(uri, rawLabel),
    isUserMessage: isUserMessageElement(el, rawLabel),
  };
}

function normalizePathForCompare(value: string): string {
  let out = value.trim();
  if (/^file:\/\//i.test(out)) {
    out = out.replace(/^file:\/\//i, "");
    try {
      out = decodeURIComponent(out);
    } catch {
      // Keep raw string when malformed.
    }
    if (/^\/[A-Za-z]:[\\/]/.test(out)) out = out.slice(1);
  }
  out = out.replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(out)) {
    out = out[0]!.toLowerCase() + out.slice(1);
  }
  return out;
}

function extractBeautifulChatCardHint(imgEl: DomElement): string | null {
  const bcInfo = findBeautifulChatSpacer(imgEl);
  if (!bcInfo) return null;
  const header = bcInfo.card.children[0];
  if (!header) return null;
  for (let i = 0; i < header.children.length; i += 1) {
    const child = header.children[i]!;
    if (child === bcInfo.spacer || child.querySelector("[data-civ-header-actions='1']")) continue;
    const text = (child.textContent ?? "").trim();
    if (!text) continue;
    if (/^\d+(?:\.\d+)?\s*(?:B|KB|MB|GB)$/i.test(text) || /^\d+\s*[×x]\s*\d+$/i.test(text)) {
      continue;
    }
    if (/\.[a-z0-9]{2,6}(?:$|[?#])/i.test(text) || /[\\/]/.test(text)) {
      return text;
    }
  }
  return null;
}

function readFiberMetaFromElement(el: DomElement | null): { messageId: string | null; agentId: string | null } {
  if (!el) return { messageId: null, agentId: null };
  const fiberKey = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  if (!fiberKey) return { messageId: null, agentId: null };
  let current: unknown = Reflect.get(el, fiberKey);
  const visited = new Set<unknown>();
  for (let depth = 0; depth < 16 && current && typeof current === "object" && !visited.has(current); depth += 1) {
    visited.add(current);
    const rec = current as { return?: unknown; memoizedProps?: unknown };
    const props = rec.memoizedProps;
    if (props && typeof props === "object" && !Array.isArray(props)) {
      const p = props as Record<string, unknown>;
      const msgId = typeof p.messageId === "string" && p.messageId.trim() ? p.messageId.trim() : null;
      const agentId = typeof p.agentId === "string" && p.agentId.trim() ? p.agentId.trim() : null;
      if (msgId || agentId) {
        return { messageId: msgId, agentId };
      }
    }
    current = rec.return;
  }
  return { messageId: null, agentId: null };
}

function collectMessageDomContext(targetEl: DomElement): {
  messageId: string | null;
  agentId: string | null;
  messageImageIndex: number | undefined;
  virtualRowIndex: number | undefined;
} {
  const rowEl = targetEl.closest("[data-message-id], [data-history-row-id]");
  const rawMessageId = rowEl?.getAttribute("data-message-id")?.trim() || null;
  const rawIndexAttr = rowEl?.getAttribute("data-index") ?? targetEl.closest("[data-index]")?.getAttribute("data-index");
  const parsedRowIdx = rawIndexAttr !== null && rawIndexAttr !== undefined && /^\d+$/.test(rawIndexAttr)
    ? Number(rawIndexAttr)
    : undefined;

  const userMsgEl =
    targetEl.closest("[data-testid='user-message']") ??
    rowEl?.querySelector("[data-testid='user-message']") ??
    null;
  const fiberMeta = !rawMessageId || !userMsgEl ? readFiberMetaFromElement(userMsgEl ?? rowEl) : readFiberMetaFromElement(userMsgEl);
  const messageId = rawMessageId ?? fiberMeta.messageId;

  let messageImageIndex: number | undefined;
  const umdExtBtn = targetEl.closest("[data-umd-ext-img-idx]");
  if (umdExtBtn) {
    const rawIdx = umdExtBtn.getAttribute("data-umd-ext-img-idx");
    if (rawIdx !== null && /^\d+$/.test(rawIdx)) {
      messageImageIndex = Number(rawIdx);
    }
  }

  const scopeEl = rowEl ?? userMsgEl;
  if (messageImageIndex === undefined && scopeEl) {
    const imgs = scopeEl.querySelectorAll("img, [role='img']");
    let idxCounter = 0;
    for (let i = 0; i < imgs.length; i += 1) {
      const el = imgs[i]!;
      if (el.tagName === "IMG" && el.parentElement?.getAttribute("role") === "img") continue;
      if (!extractImageFromElement(el)) continue;
      if (el === targetEl || el.contains?.(targetEl) || targetEl.closest("img, [role='img']") === el) {
        messageImageIndex = idxCounter;
        break;
      }
      idxCounter += 1;
    }
  }

  return {
    messageId,
    agentId: fiberMeta.agentId,
    messageImageIndex,
    virtualRowIndex: parsedRowIdx,
  };
}

function collectDomImageContext(
  targetEl: DomElement | null,
  uri: string,
  label: string,
): {
  hintPath: string | null;
  messageId: string | null;
  agentId: string | null;
  messageImageIndex: number | undefined;
  virtualRowIndex: number | undefined;
  domIndex: number;
  domTotal: number;
  sameHintIndex: number;
  sameHintTotal: number;
} {
  if (!targetEl || typeof document === "undefined") {
    return {
      hintPath: null,
      messageId: null,
      agentId: null,
      messageImageIndex: undefined,
      virtualRowIndex: undefined,
      domIndex: -1,
      domTotal: 0,
      sameHintIndex: 0,
      sameHintTotal: 0,
    };
  }

  const msgCtx = collectMessageDomContext(targetEl);
  const hintPath = extractBeautifulChatCardHint(targetEl);
  const targetName = (hintPath ? baseName(hintPath) : baseName(uri) || label).trim().toLowerCase();
  const candidates = document.querySelectorAll(CONVERSATION_CANDIDATE_SELECTOR);

  const entries: Array<{ el: DomElement; sig: string }> = [];
  let domIndex = -1;

  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i]!;
    if (el.tagName === "IMG" && el.parentElement?.getAttribute("role") === "img") continue;
    const found = extractImageFromElement(el);
    if (!found) continue;
    const cardHint = extractBeautifulChatCardHint(el);
    const sig = (cardHint ? baseName(cardHint) : baseName(found.uri) || found.label).trim().toLowerCase();
    const currentIdx = entries.length;
    entries.push({ el, sig });
    if (el === targetEl || el.contains?.(targetEl) || (targetEl.closest && targetEl.closest("img, [role='img']") === el)) {
      domIndex = currentIdx;
    }
  }

  let sameHintIndex = 0;
  let sameHintTotal = 0;
  if (domIndex >= 0 && targetName) {
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i]!.sig === targetName) {
        if (i === domIndex) sameHintIndex = sameHintTotal;
        sameHintTotal += 1;
      }
    }
  }

  return {
    hintPath,
    messageId: msgCtx.messageId,
    agentId: msgCtx.agentId,
    messageImageIndex: msgCtx.messageImageIndex,
    virtualRowIndex: msgCtx.virtualRowIndex,
    domIndex,
    domTotal: entries.length,
    sameHintIndex,
    sameHintTotal,
  };
}

function toLightboxInput(
  found: { uri: string; label: string; element?: DomElement },
): LightboxImageInput {
  const classified = classifyImageSource(found.uri);
  const domCtx = found.element
    ? collectDomImageContext(found.element, found.uri, found.label)
    : {
        hintPath: null,
        messageId: null,
        agentId: null,
        messageImageIndex: undefined,
        virtualRowIndex: undefined,
        domIndex: -1,
        domTotal: 0,
        sameHintIndex: 0,
        sameHintTotal: 0,
      };
  const ctx = activeContextGetter?.(domCtx.agentId) ?? { workspaceId: null, agentId: null };

  const hintClassified = domCtx.hintPath ? classifyImageSource(domCtx.hintPath) : null;
  const resolvedKind =
    classified.kind !== "none"
      ? classified.kind
      : hintClassified && hintClassified.kind !== "none"
        ? hintClassified.kind
        : "remote";
  const resolvedFilePath =
    classified.kind === "file"
      ? classified.path
      : hintClassified?.kind === "file"
        ? hintClassified.path
        : null;

  return {
    uri: found.uri,
    label: domCtx.hintPath ? baseName(domCtx.hintPath) : found.label,
    rawSrc: domCtx.hintPath ?? found.uri,
    kind: resolvedKind,
    filePath: resolvedFilePath,
    cwd: "",
    workspaceId: ctx.workspaceId,
    agentId: domCtx.agentId ?? ctx.agentId,
    hintPath: domCtx.hintPath,
    messageId: domCtx.messageId,
    messageImageIndex: domCtx.messageImageIndex,
    virtualRowIndex: domCtx.virtualRowIndex,
    domIndex: domCtx.domIndex,
    domTotal: domCtx.domTotal,
    sameHintIndex: domCtx.sameHintIndex,
    sameHintTotal: domCtx.sameHintTotal,
  };
}

function detectChatImageAtPoint(x: number, y: number, directTarget: DomElement | null): DetectedChatImage | null {
  if (directTarget) {
    if (isExcludedContainer(directTarget) || !directTarget.closest(CONVERSATION_SCROLL_SELECTOR)) return null;
    const umdBtn = directTarget.closest(".umd-ext-img-btn");
    if (umdBtn) {
      const img = umdBtn.querySelector("img.umd-ext-img");
      if (img) {
        const found = extractImageFromElement(img);
        if (found) return found;
      }
    }
    const directImg = directTarget.tagName === "IMG" ? directTarget : directTarget.closest("img, [role='img']");
    if (directImg) {
      const found = extractImageFromElement(directImg);
      if (found) return found;
    }
  }

  const stack = document.elementsFromPoint(x, y);
  for (const el of stack) {
    if (el.closest("[data-civ-lightbox], [data-civ-header-actions], [data-civ-badge], [role='dialog']")) {
      return null;
    }
    if (isExcludedContainer(el)) continue;
    const found = extractImageFromElement(el);
    if (found) return found;
  }

  return null;
}

function makeDownloadFilename(uri: string, label: string): string {
  const cleanLabel = label.replace(/[^\w.\-\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "");
  const fallbackName = cleanLabel || baseName(uri) || "image";
  if (/\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i.test(fallbackName)) {
    return fallbackName.slice(0, 120);
  }
  const mimeMatch = /^data:image\/([a-z0-9+.-]+);/i.exec(uri);
  const ext = mimeMatch?.[1]?.replace("jpeg", "jpg").replace("svg+xml", "svg") ?? "png";
  return `${fallbackName}.${ext}`.slice(0, 120);
}

export async function saveImageAsset(uri: string, label: string): Promise<boolean> {
  if (Platform.OS !== "web") {
    await Share.share({ url: uri, message: label });
    return true;
  }
  if (!document.body) return false;
  const link = document.createElement("a");
  link.href = uri;
  link.download = makeDownloadFilename(uri, label);
  link.style.cssText = "display:none;";
  document.body.appendChild(link);
  link.click();
  link.remove();
  return true;
}

function resolvePalette(theme: PluginTheme | null, prefs: ChatImageViewerPreferences) {
  const rawAccent = theme?.colors.accent ?? "#3b82f6";
  const rawAccentFg = theme?.colors.accentForeground ?? "#ffffff";
  const configured = resolveConfiguredAccent(prefs, rawAccent, rawAccentFg);
  const borderRadius =
    prefs.uiStyle === "pill" ? "999px" : prefs.uiStyle === "minimal" ? "4px" : prefs.uiStyle === "glass" ? "8px" : "6px";
  const secondaryBg =
    prefs.buttonTone === "ghost"
      ? "transparent"
      : prefs.uiStyle === "glass"
        ? "rgba(128,136,156,0.16)"
        : (theme?.colors.surface2 ?? "#252932");
  const backdropBg =
    prefs.lightboxBackdrop === "black"
      ? "rgba(0,0,0,0.96)"
      : prefs.lightboxBackdrop === "soft"
        ? "rgba(18,22,30,0.68)"
        : "rgba(10,12,16,0.86)";
  const backdropBlur = prefs.lightboxBackdrop === "soft" ? "blur(4px)" : "blur(6px)";

  return {
    bg: theme?.colors.surface1 ?? "#1c1f26",
    bar: secondaryBg,
    solidBar: theme?.colors.surface2 ?? "#252932",
    border: prefs.uiStyle === "minimal" ? "rgba(128,136,156,0.22)" : (theme?.colors.border ?? "rgba(255,255,255,0.16)"),
    fg: theme?.colors.foreground ?? "#f3f4f6",
    muted: theme?.colors.foregroundMuted ?? "#9ca3af",
    accent: configured.accent,
    accentFg: configured.accentForeground,
    borderRadius,
    backdropBg,
    backdropBlur,
  };
}

function ensureInjectedStyles(): void {
  if (!document.head) return;
  const theme = getCurrentTheme();
  const prefs = getCurrentPreferences();
  const colors = resolvePalette(theme, prefs);

  let styleEl = document.getElementById(STYLE_ID);
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = STYLE_ID;
    document.head.appendChild(styleEl);
  }

  const hdrDisplay = prefs.headerButtonMode === "hidden" ? "none" : "inline-flex";
  const hdrLabelDisplay = prefs.headerButtonMode === "icon-only" ? "none" : "inline";
  const hdrPadding = prefs.headerButtonMode === "icon-only" ? "0 5px" : "0 7px";
  const hdrHoverBg =
    prefs.buttonTone === "ghost" ? "background: rgba(128, 136, 156, 0.16);" : "filter: brightness(1.06);";
  const hdrGlassCss = prefs.uiStyle === "glass" ? "backdrop-filter: blur(8px);" : "";

  const badgeDisplay = prefs.nativeBadgeMode === "hidden" ? "none" : "inline-flex";
  const badgeBaseOpacity = prefs.nativeBadgeMode === "hover" ? "0" : "0.78";
  const badgeBasePointer = prefs.nativeBadgeMode === "hover" ? "none" : "auto";
  const badgeRadius =
    prefs.uiStyle === "pill" ? "999px" : prefs.uiStyle === "minimal" ? "5px" : "7px";
  const badgeBtnRadius =
    prefs.uiStyle === "pill" ? "999px" : prefs.uiStyle === "minimal" ? "4px" : "5px";
  const badgeBg =
    prefs.uiStyle === "minimal" ? "rgba(18, 20, 26, 0.38)" : "rgba(18, 20, 26, 0.56)";

  const spacerFlex = prefs.headerButtonMode === "hidden" ? "1 1 0%" : "1 0 auto";
  const spacerMinWidth = prefs.headerButtonMode === "hidden" ? "8px" : "fit-content";

  styleEl.textContent = `
[data-civ-header="1"] {
  overflow: hidden !important;
}

[data-civ-path-slot="1"] {
  flex: 0 1 auto !important;
  min-width: 0 !important;
  max-width: 100% !important;
  overflow: hidden !important;
}

[data-civ-path-slot="1"],
[data-civ-path-slot="1"] * {
  min-width: 0 !important;
  max-width: 100% !important;
  overflow: hidden !important;
  text-overflow: ellipsis !important;
  white-space: nowrap !important;
}

[data-civ-spacer="1"] {
  display: flex !important;
  flex-direction: row !important;
  align-items: center !important;
  justify-content: flex-end !important;
  flex: ${spacerFlex} !important;
  min-width: ${spacerMinWidth} !important;
  overflow: hidden !important;
}

[data-civ-header-actions="1"] {
  display: ${hdrDisplay};
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  margin-left: auto;
}

[data-civ-header-actions="1"] .civ-hdr-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: ${hdrPadding};
  border-radius: ${colors.borderRadius};
  border: 1px solid ${colors.border};
  background: ${colors.bar};
  ${hdrGlassCss}
  color: ${colors.fg};
  font-family: system-ui, -apple-system, Segoe UI, sans-serif;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: filter 120ms ease, opacity 120ms ease, background-color 120ms ease;
}

[data-civ-header-actions="1"] .civ-hdr-btn:hover {
  ${hdrHoverBg}
}

[data-civ-header-actions="1"] .civ-hdr-btn-accent:hover {
  filter: brightness(1.08);
  background: ${colors.accent};
}

[data-civ-header-actions="1"] .civ-hdr-btn-accent {
  background: ${colors.accent};
  border-color: ${colors.accent};
  color: ${colors.accentFg};
}

[data-civ-header-actions="1"] .civ-hdr-label {
  display: ${hdrLabelDisplay};
}

[data-civ-header-actions="1"][data-civ-compact="1"] .civ-hdr-label {
  display: none;
}

[data-civ-header-actions="1"][data-civ-compact="1"] .civ-hdr-btn {
  padding: 0 5px;
}

[data-civ-badge="1"] {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 5;
  display: ${badgeDisplay};
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: ${badgeRadius};
  background: ${badgeBg};
  backdrop-filter: blur(6px);
  border: 1px solid rgba(255, 255, 255, 0.2);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.22);
  opacity: ${badgeBaseOpacity};
  pointer-events: ${badgeBasePointer};
  transition: opacity 120ms ease;
}

[data-civ-badge="1"]:hover,
[data-civ-host="1"]:hover > [data-civ-badge="1"] {
  opacity: 1;
  pointer-events: auto;
}

[data-civ-badge="1"] .civ-icon-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: ${badgeBtnRadius};
  background: transparent;
  color: #ffffff;
  cursor: pointer;
  transition: background-color 120ms ease;
}

[data-civ-badge="1"] .civ-icon-btn:hover {
  background: rgba(255, 255, 255, 0.2);
}

[data-civ-badge="1"] .civ-icon-btn-accent {
  background: ${colors.accent};
  color: ${colors.accentFg};
}

[data-civ-badge="1"] .civ-icon-btn-accent:hover {
  filter: brightness(1.1);
  background: ${colors.accent};
}
`;
}

function slideFromItem(item: ImageItem): GallerySlide {
  let uri: string | null = null;
  if (item.kind !== "file" || /^data:image\/|^https?:\/\/|^blob:/i.test(item.src)) {
    uri = item.src;
  } else {
    const cached = getCachedBitmap(item.filePath ?? item.src);
    if (cached) uri = cached.uri;
  }
  return {
    uri,
    rawSrc: item.src,
    label: item.label,
    kind: item.kind,
    filePath: item.filePath,
    cwd: item.cwd,
    agentId: item.agentId,
    messageId: item.messageId ?? null,
    messageImageIndex: item.messageImageIndex,
  };
}

function pickCandidateByDomOrder(candidates: number[], target: LightboxImageInput): number {
  if (candidates.length === 0) return -1;
  if (candidates.length === 1) return candidates[0]!;
  if (typeof target.sameHintIndex === "number" && typeof target.sameHintTotal === "number" && target.sameHintTotal > 0) {
    if (target.sameHintTotal === candidates.length && target.sameHintIndex < candidates.length) {
      return candidates[target.sameHintIndex]!;
    }
    const ratio = target.sameHintTotal > 1 ? target.sameHintIndex / (target.sameHintTotal - 1) : 0.5;
    const picked = Math.min(candidates.length - 1, Math.max(0, Math.round(ratio * (candidates.length - 1))));
    return candidates[picked]!;
  }
  if (typeof target.domIndex === "number" && typeof target.domTotal === "number" && target.domTotal > 1 && target.domIndex >= 0) {
    const ratio = target.domIndex / (target.domTotal - 1);
    const picked = Math.min(candidates.length - 1, Math.max(0, Math.round(ratio * (candidates.length - 1))));
    return candidates[picked]!;
  }
  return candidates[0]!;
}

function estimateInsertPosition(slides: GallerySlide[], target: LightboxImageInput): number {
  if (slides.length === 0) return 0;
  if (typeof target.domIndex === "number" && typeof target.domTotal === "number" && target.domTotal > 1 && target.domIndex >= 0) {
    if (target.domIndex === 0 && typeof target.virtualRowIndex === "number" && target.virtualRowIndex > 0) {
      return Math.min(slides.length, Math.max(1, Math.round(slides.length * 0.5)));
    }
    const ratio = Math.min(1, Math.max(0, target.domIndex / (target.domTotal - 1)));
    return Math.min(slides.length, Math.max(0, Math.round(ratio * slides.length)));
  }
  return slides.length;
}

function matchSlideIndex(slides: GallerySlide[], target: LightboxImageInput): number {
  // 0. Exact timeline messageId + intra-message image index (immune to blob: URLs & virtual scrolling)
  if (target.messageId) {
    const msgCandidates: number[] = [];
    for (let i = 0; i < slides.length; i += 1) {
      if (slides[i]!.messageId === target.messageId) {
        msgCandidates.push(i);
      }
    }
    if (msgCandidates.length === 1) return msgCandidates[0]!;
    if (msgCandidates.length > 1) {
      if (typeof target.messageImageIndex === "number" && target.messageImageIndex >= 0) {
        const bySeq = msgCandidates.find((idx) => slides[idx]!.messageImageIndex === target.messageImageIndex);
        if (bySeq !== undefined) return bySeq;
        if (target.messageImageIndex < msgCandidates.length) {
          return msgCandidates[target.messageImageIndex]!;
        }
      }
      return pickCandidateByDomOrder(msgCandidates, target);
    }
  }

  const raw = target.rawSrc ?? target.uri;
  const normRaw = normalizePathForCompare(raw);
  const normFile = target.filePath ? normalizePathForCompare(target.filePath) : "";
  const normHint = target.hintPath ? normalizePathForCompare(target.hintPath) : "";

  // 1. Exact src, normalized path, or URI match
  const exactCandidates: number[] = [];
  for (let i = 0; i < slides.length; i += 1) {
    const s = slides[i]!;
    const sNormRaw = normalizePathForCompare(s.rawSrc);
    const sNormFile = s.filePath ? normalizePathForCompare(s.filePath) : "";
    if (
      s.rawSrc === raw ||
      (normRaw && (sNormRaw === normRaw || sNormFile === normRaw)) ||
      (s.uri !== null && s.uri === target.uri) ||
      (normFile && (sNormFile === normFile || sNormRaw === normFile))
    ) {
      exactCandidates.push(i);
    }
  }
  if (exactCandidates.length > 0) return pickCandidateByDomOrder(exactCandidates, target);

  // 2. Cached dataUri match (for beautiful-chat decoded local files)
  const cachedCandidates: number[] = [];
  for (let i = 0; i < slides.length; i += 1) {
    const s = slides[i]!;
    if (s.kind !== "file") continue;
    const cached = getCachedBitmap(s.filePath ?? s.rawSrc);
    if (cached && cached.uri === target.uri) {
      cachedCandidates.push(i);
    }
  }
  if (cachedCandidates.length > 0) return pickCandidateByDomOrder(cachedCandidates, target);

  // 3. Suffix path match against beautiful-chat header hintPath (relative path inside cwd)
  if (normHint) {
    const hintSuffix = normHint.startsWith("/") ? normHint : `/${normHint}`;
    const suffixCandidates: number[] = [];
    for (let i = 0; i < slides.length; i += 1) {
      const s = slides[i]!;
      const sNormFile = normalizePathForCompare(s.filePath ?? s.rawSrc);
      if (sNormFile === normHint || sNormFile.endsWith(hintSuffix)) {
        suffixCandidates.push(i);
      }
    }
    if (suffixCandidates.length > 0) return pickCandidateByDomOrder(suffixCandidates, target);
  }

  // 4. Label / basename fallback ordered via DOM occurrence rather than always picking newest
  const hintBase = target.hintPath ? baseName(target.hintPath).toLowerCase() : "";
  const targetName = (hintBase || (/^data:|^blob:/i.test(raw) ? "" : baseName(raw))).toLowerCase();
  const targetLabel = target.label.trim().toLowerCase();
  const nameCandidates: number[] = [];
  for (let i = 0; i < slides.length; i += 1) {
    const s = slides[i]!;
    const sName = baseName(s.filePath ?? s.rawSrc).toLowerCase();
    const sLabel = s.label.trim().toLowerCase();
    if ((targetName && sName === targetName) || (targetLabel && targetLabel !== "inline image" && sLabel === targetLabel)) {
      nameCandidates.push(i);
    }
  }
  if (nameCandidates.length > 0) return pickCandidateByDomOrder(nameCandidates, target);

  return -1;
}

function buildInitialSlides(input: LightboxImageInput): { slides: GallerySlide[]; index: number; matched: boolean } {
  const ctx = activeContextGetter?.() ?? { workspaceId: null, agentId: null };
  const workspaceId = input.workspaceId ?? ctx.workspaceId;
  const agentId = input.agentId ?? ctx.agentId;

  let pool: ImageItem[] = input.galleryItems ?? (workspaceId ? getWorkspaceImagesCache(workspaceId) : []);
  if (!input.galleryItems && agentId) {
    const scoped = pool.filter((img) => img.agentId === agentId);
    if (scoped.length > 0) pool = scoped;
  }

  const slides = pool.map(slideFromItem);
  if (typeof input.initialIndex === "number" && input.initialIndex >= 0 && input.initialIndex < slides.length) {
    return { slides, index: input.initialIndex, matched: true };
  }

  const matched = matchSlideIndex(slides, input);
  if (matched >= 0) {
    if (!slides[matched]!.uri && input.uri) {
      slides[matched] = { ...slides[matched]!, uri: input.uri };
    }
    return { slides, index: matched, matched: true };
  }

  const fallbackSlide: GallerySlide = {
    uri: input.uri,
    rawSrc: input.rawSrc ?? input.uri,
    label: input.label,
    kind: input.kind ?? "remote",
    filePath: input.filePath ?? null,
    cwd: input.cwd ?? "",
    agentId,
  };
  const insertAt = estimateInsertPosition(slides, input);
  slides.splice(insertAt, 0, fallbackSlide);
  return { slides, index: insertAt, matched: false };
}

export function openWebLightbox(input: LightboxImageInput): void {
  if (Platform.OS !== "web" || !document.body) return;
  closeCurrentLightbox?.();

  const prefs = getCurrentPreferences();
  const colors = resolvePalette(getCurrentTheme(), prefs);
  const ctx = activeContextGetter?.() ?? { workspaceId: null, agentId: null };
  const workspaceId = input.workspaceId ?? ctx.workspaceId;
  const agentId = input.agentId ?? ctx.agentId;

  const initial = buildInitialSlides(input);
  let slides = initial.slides;
  let currentIndex = initial.index;
  let userNavigated = false;
  let mode: "fit" | "scale" = "fit";
  let scale = 1;
  let offsetX = 0;
  let offsetY = 0;
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragBaseX = 0;
  let dragBaseY = 0;
  let loadToken = 0;
  let closed = false;

  const overlay = document.createElement("div");
  overlay.setAttribute("data-civ-lightbox", "1");
  overlay.style.cssText = [
    "position:fixed",
    "inset:0",
    "z-index:2147483647",
    `background:${colors.backdropBg}`,
    `backdrop-filter:${colors.backdropBlur}`,
    "display:flex",
    "flex-direction:column",
    "font-family:system-ui,-apple-system,Segoe UI,sans-serif",
    "user-select:none",
  ].join(";");

  const topBar = document.createElement("div");
  topBar.style.cssText = [
    `background:${colors.bg}`,
    `border-bottom:1px solid ${colors.border}`,
    "display:flex",
    "align-items:center",
    "justify-content:space-between",
    "gap:12px",
    "padding:10px 16px",
    "flex-shrink:0",
  ].join(";");

  const titleGroup = document.createElement("div");
  titleGroup.style.cssText = "display:flex;align-items:center;gap:10px;min-width:0;overflow:hidden;";

  const titleEl = document.createElement("span");
  titleEl.style.cssText = `color:${colors.fg};font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`;

  const dimEl = document.createElement("span");
  dimEl.style.cssText = `color:${colors.muted};font-size:12px;flex-shrink:0;`;

  titleGroup.appendChild(titleEl);
  titleGroup.appendChild(dimEl);

  const btnRow = document.createElement("div");
  btnRow.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex-shrink:0;";

  const makeBtn = (text: string, primary = false) => {
    const btn = document.createElement("button");
    btn.textContent = text;
    btn.style.cssText = [
      `background:${primary ? colors.accent : colors.bar}`,
      `color:${primary ? colors.accentFg : colors.fg}`,
      `border:1px solid ${primary ? colors.accent : colors.border}`,
      `border-radius:${colors.borderRadius}`,
      "padding:5px 10px",
      "font-size:12px",
      "font-weight:600",
      "cursor:pointer",
      "line-height:1.2",
    ].join(";");
    return btn;
  };

  const prevBtn = makeBtn("‹");
  prevBtn.title = "上一张 (←)";
  const counterEl = document.createElement("span");
  counterEl.style.cssText = `color:${colors.muted};font-size:12px;min-width:44px;text-align:center;font-variant-numeric:tabular-nums;`;
  const nextBtn = makeBtn("›");
  nextBtn.title = "下一张 (→)";

  const zoomOutBtn = makeBtn("−");
  const scaleBadge = document.createElement("span");
  scaleBadge.style.cssText = `color:${colors.fg};font-size:12px;min-width:44px;text-align:center;font-variant-numeric:tabular-nums;`;
  const zoomInBtn = makeBtn("+");
  const fitBtn = makeBtn("Fit");
  const actualBtn = makeBtn("100%");
  const saveBtn = makeBtn("保存");
  const splitBtn = makeBtn("在右侧分屏打开", true);
  const closeBtn = makeBtn("关闭 (Esc)");

  btnRow.appendChild(prevBtn);
  btnRow.appendChild(counterEl);
  btnRow.appendChild(nextBtn);
  btnRow.appendChild(zoomOutBtn);
  btnRow.appendChild(scaleBadge);
  btnRow.appendChild(zoomInBtn);
  btnRow.appendChild(fitBtn);
  btnRow.appendChild(actualBtn);
  btnRow.appendChild(saveBtn);
  if (activeSplitHandler) {
    btnRow.appendChild(splitBtn);
  }
  btnRow.appendChild(closeBtn);

  topBar.appendChild(titleGroup);
  topBar.appendChild(btnRow);

  const stage = document.createElement("div");
  stage.style.cssText = [
    "flex:1",
    "min-height:0",
    "position:relative",
    "overflow:hidden",
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "padding:20px",
  ].join(";");

  const statusText = document.createElement("div");
  statusText.style.cssText = `color:${colors.muted};font-size:13px;display:none;`;

  const img = document.createElement("img");
  img.style.cssText = "display:block;max-width:100%;max-height:100%;object-fit:contain;transition:transform 0.04s ease-out;";

  const makeSideNav = (symbol: string, side: "left" | "right", label: string) => {
    const nav = document.createElement("button");
    nav.textContent = symbol;
    nav.title = label;
    nav.style.cssText = [
      "position:absolute",
      "top:50%",
      `${side}:16px`,
      "transform:translateY(-50%)",
      "width:38px",
      "height:38px",
      "border-radius:999px",
      "border:1px solid rgba(255,255,255,0.22)",
      "background:rgba(18,20,26,0.58)",
      "backdrop-filter:blur(6px)",
      "color:#ffffff",
      "font-size:20px",
      "line-height:1",
      "cursor:pointer",
      "display:none",
      "align-items:center",
      "justify-content:center",
      "z-index:4",
    ].join(";");
    return nav;
  };

  const sidePrevBtn = makeSideNav("‹", "left", "上一张 (←)");
  const sideNextBtn = makeSideNav("›", "right", "下一张 (→)");

  const currentSlide = (): GallerySlide => slides[currentIndex]!;

  const updateNavControls = () => {
    const livePrefs = getCurrentPreferences();
    const wrapAround = livePrefs.lightboxWrapAround && slides.length > 1;
    const hasPrev = wrapAround || currentIndex > 0;
    const hasNext = wrapAround || currentIndex < slides.length - 1;
    counterEl.textContent = `${currentIndex + 1} / ${slides.length}`;
    prevBtn.disabled = !hasPrev;
    nextBtn.disabled = !hasNext;
    prevBtn.style.opacity = hasPrev ? "1" : "0.4";
    nextBtn.style.opacity = hasNext ? "1" : "0.4";
    prevBtn.style.cursor = hasPrev ? "pointer" : "default";
    nextBtn.style.cursor = hasNext ? "pointer" : "default";
    const showArrows = livePrefs.lightboxShowSideArrows;
    sidePrevBtn.style.display = showArrows && hasPrev ? "flex" : "none";
    sideNextBtn.style.display = showArrows && hasNext ? "flex" : "none";
  };

  const applyTransform = () => {
    if (mode === "fit") {
      scaleBadge.textContent = "Fit";
      img.style.cssText =
        "display:block;max-width:100%;max-height:100%;object-fit:contain;cursor:zoom-in;transform:none;";
    } else {
      scaleBadge.textContent = `${Math.round(scale * 100)}%`;
      const natW = img.naturalWidth && img.naturalWidth > 0 ? img.naturalWidth : 600;
      const natH = img.naturalHeight && img.naturalHeight > 0 ? img.naturalHeight : 400;
      img.style.cssText = [
        "display:block",
        `width:${Math.round(natW * scale)}px`,
        `height:${Math.round(natH * scale)}px`,
        "max-width:none",
        "max-height:none",
        `cursor:${dragging ? "grabbing" : "grab"}`,
        `transform:translate(${Math.round(offsetX)}px,${Math.round(offsetY)}px)`,
      ].join(";");
    }
  };

  const showSlideAt = (nextIdx: number, isUserAction = true) => {
    if (slides.length === 0) return;
    const wrapAround = getCurrentPreferences().lightboxWrapAround && slides.length > 1;
    let resolvedIdx = nextIdx;
    if (wrapAround) {
      resolvedIdx = ((nextIdx % slides.length) + slides.length) % slides.length;
    } else if (nextIdx < 0 || nextIdx >= slides.length) {
      return;
    }
    if (isUserAction) userNavigated = true;
    currentIndex = resolvedIdx;
    mode = "fit";
    scale = 1;
    offsetX = 0;
    offsetY = 0;
    const slide = currentSlide();
    titleEl.textContent = slide.label || "图片预览";
    dimEl.textContent = "";
    updateNavControls();

    const token = ++loadToken;
    if (slide.uri) {
      statusText.style.display = "none";
      img.style.display = "block";
      img.src = slide.uri;
      img.alt = slide.label;
      applyTransform();
      return;
    }

    img.style.display = "none";
    statusText.style.display = "block";
    statusText.textContent = "正在加载图片…";

    void resolveImageBitmap({
      kind: slide.kind,
      src: slide.rawSrc,
      filePath: slide.filePath,
      cwd: slide.cwd,
    })
      .then((meta) => {
        if (closed || token !== loadToken) return;
        slides[currentIndex] = { ...slide, uri: meta.uri };
        statusText.style.display = "none";
        img.style.display = "block";
        img.src = meta.uri;
        img.alt = slide.label;
        if (meta.width && meta.height) {
          dimEl.textContent = `${meta.width} × ${meta.height}`;
        }
        applyTransform();
      })
      .catch((error) => {
        if (closed || token !== loadToken) return;
        img.style.display = "none";
        statusText.style.display = "block";
        statusText.textContent = error instanceof Error ? error.message : "图片加载失败";
      });
  };

  img.onload = () => {
    if (img.naturalWidth && img.naturalHeight) {
      dimEl.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
    }
    applyTransform();
  };

  img.onerror = () => {
    img.style.display = "none";
    statusText.style.display = "block";
    statusText.textContent = "图片无法显示";
  };

  const setZoom = (next: number) => {
    mode = "scale";
    scale = Math.min(8, Math.max(0.15, Number(next.toFixed(3))));
    applyTransform();
  };

  const resetFit = () => {
    mode = "fit";
    scale = 1;
    offsetX = 0;
    offsetY = 0;
    applyTransform();
  };

  prevBtn.onclick = (e) => {
    e.stopPropagation();
    showSlideAt(currentIndex - 1);
  };
  nextBtn.onclick = (e) => {
    e.stopPropagation();
    showSlideAt(currentIndex + 1);
  };
  sidePrevBtn.onclick = (e) => {
    e.stopPropagation();
    showSlideAt(currentIndex - 1);
  };
  sideNextBtn.onclick = (e) => {
    e.stopPropagation();
    showSlideAt(currentIndex + 1);
  };

  zoomOutBtn.onclick = (e) => {
    e.stopPropagation();
    const base = mode === "fit" ? 1 : scale;
    setZoom(base / 1.25);
  };
  zoomInBtn.onclick = (e) => {
    e.stopPropagation();
    const base = mode === "fit" ? 1 : scale;
    setZoom(base * 1.25);
  };
  fitBtn.onclick = (e) => {
    e.stopPropagation();
    resetFit();
  };
  actualBtn.onclick = (e) => {
    e.stopPropagation();
    offsetX = 0;
    offsetY = 0;
    setZoom(1);
  };
  saveBtn.onclick = (e) => {
    e.stopPropagation();
    const s = currentSlide();
    if (s.uri) void saveImageAsset(s.uri, s.label);
  };
  splitBtn.onclick = (e) => {
    e.stopPropagation();
    const s = currentSlide();
    const handler = activeSplitHandler;
    cleanup();
    handler?.({
      uri: s.uri ?? s.rawSrc,
      rawSrc: s.rawSrc,
      label: s.label,
      kind: s.kind,
      filePath: s.filePath,
      cwd: s.cwd,
      agentId: s.agentId ?? agentId,
      workspaceId,
    });
  };
  closeBtn.onclick = (e) => {
    e.stopPropagation();
    cleanup();
  };

  img.ondblclick = () => {
    if (mode === "fit") {
      offsetX = 0;
      offsetY = 0;
      setZoom(1);
    } else {
      resetFit();
    }
  };

  stage.onwheel = (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const base = mode === "fit" ? 1 : scale;
    setZoom(base * factor);
  };

  img.onmousedown = (e) => {
    if (e.button !== 0 || mode === "fit") return;
    e.preventDefault();
    dragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragBaseX = offsetX;
    dragBaseY = offsetY;
    applyTransform();
  };

  const onMouseMove = (raw: unknown) => {
    const e = raw as DomMouseEvent;
    if (!dragging) return;
    offsetX = dragBaseX + (e.clientX - dragStartX);
    offsetY = dragBaseY + (e.clientY - dragStartY);
    applyTransform();
  };

  const onMouseUp = () => {
    if (!dragging) return;
    dragging = false;
    applyTransform();
  };

  stage.onclick = (e) => {
    if (e.target === stage) {
      cleanup();
    }
  };

  const onKeyDown = (raw: unknown) => {
    const e = raw as DomKeyboardEvent;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      cleanup();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      showSlideAt(currentIndex - 1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      showSlideAt(currentIndex + 1);
    }
  };

  const stopPrefsWatch = subscribePreferences(() => {
    if (!closed) {
      ensureInjectedStyles();
      updateNavControls();
    }
  });

  const cleanup = () => {
    closed = true;
    stopPrefsWatch();
    window.removeEventListener("mousemove", onMouseMove, true);
    window.removeEventListener("mouseup", onMouseUp, true);
    window.removeEventListener("keydown", onKeyDown, true);
    overlay.remove();
    if (closeCurrentLightbox === cleanup) {
      closeCurrentLightbox = null;
    }
  };

  closeCurrentLightbox = cleanup;
  window.addEventListener("mousemove", onMouseMove, true);
  window.addEventListener("mouseup", onMouseUp, true);
  window.addEventListener("keydown", onKeyDown, true);

  stage.appendChild(statusText);
  stage.appendChild(img);
  stage.appendChild(sidePrevBtn);
  stage.appendChild(sideNextBtn);
  overlay.appendChild(topBar);
  overlay.appendChild(stage);
  document.body.appendChild(overlay);

  showSlideAt(currentIndex, false);

  const extractBase64Body = (dataUri: string): string => {
    const marker = ";base64,";
    const pos = dataUri.indexOf(marker);
    return pos >= 0 ? dataUri.slice(pos + marker.length) : dataUri;
  };

  const resolveBlobOrDataUri = async (uri: string): Promise<string | null> => {
    if (/^data:image\//i.test(uri)) return uri;
    if (!/^blob:/i.test(uri) || typeof fetch !== "function" || typeof FileReader !== "function") {
      return null;
    }
    try {
      const response = await fetch(uri);
      if (!response.ok) return null;
      const blob = await response.blob();
      const reader = new FileReader();
      return await new Promise<string | null>((resolve) => {
        reader.onload = () => {
          resolve(typeof reader.result === "string" ? reader.result : null);
        };
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    } catch {
      return null;
    }
  };

  const probeDataUriMatch = async (
    refreshedSlides: GallerySlide[],
    targetDataUri: string,
    anchorIdx: number,
  ): Promise<number> => {
    const targetBody = extractBase64Body(targetDataUri);
    const fileIndices: number[] = [];
    for (let i = 0; i < refreshedSlides.length; i += 1) {
      if (refreshedSlides[i]!.kind === "file") {
        fileIndices.push(i);
      }
    }
    fileIndices.sort((a, b) => Math.abs(a - anchorIdx) - Math.abs(b - anchorIdx));
    const bounded = fileIndices.slice(0, 40);
    const batchSize = 4;
    for (let offset = 0; offset < bounded.length; offset += batchSize) {
      if (closed) return -1;
      const chunk = bounded.slice(offset, offset + batchSize);
      const results = await Promise.all(
        chunk.map(async (idx) => {
          const s = refreshedSlides[idx]!;
          try {
            const meta = await resolveImageBitmap({
              kind: s.kind,
              src: s.rawSrc,
              filePath: s.filePath,
              cwd: s.cwd,
            });
            if (meta.uri === targetDataUri || (targetBody && extractBase64Body(meta.uri) === targetBody)) {
              return idx;
            }
            refreshedSlides[idx] = { ...s, uri: meta.uri };
          } catch {
            // Skip unreadable candidate while probing.
          }
          return -1;
        }),
      );
      const hit = results.find((idx) => idx >= 0);
      if (hit !== undefined && hit >= 0) return hit;
    }
    return -1;
  };

  // Sync full paginated list from daemon in the background so Left/Right keys always see full history.
  if (!input.galleryItems && workspaceId) {
    void fetchWorkspaceImages(workspaceId)
      .then(async (allItems) => {
        if (closed || allItems.length === 0) return;
        let pool = allItems;
        if (agentId) {
          const scoped = allItems.filter((item) => item.agentId === agentId);
          if (scoped.length > 0) pool = scoped;
        }
        const refreshedSlides = pool.map(slideFromItem);
        const initialSlide = currentSlide();
        const reMatched = matchSlideIndex(refreshedSlides, {
          ...input,
          uri: initialSlide.uri ?? input.uri,
          rawSrc: initialSlide.rawSrc,
          label: initialSlide.label,
          filePath: initialSlide.filePath,
        });

        if (reMatched >= 0) {
          if (initialSlide.uri && !refreshedSlides[reMatched]!.uri) {
            refreshedSlides[reMatched] = { ...refreshedSlides[reMatched]!, uri: initialSlide.uri };
          }
          if (!userNavigated) {
            slides = refreshedSlides;
            currentIndex = reMatched;
            updateNavControls();
          } else {
            const viewing = currentSlide();
            const viewingMatch = matchSlideIndex(refreshedSlides, {
              uri: viewing.uri ?? viewing.rawSrc,
              rawSrc: viewing.rawSrc,
              label: viewing.label,
              filePath: viewing.filePath,
              messageId: viewing.messageId,
              messageImageIndex: viewing.messageImageIndex,
            });
            slides = refreshedSlides;
            if (viewingMatch >= 0) {
              currentIndex = viewingMatch;
            } else {
              currentIndex = Math.min(currentIndex, Math.max(0, slides.length - 1));
            }
            updateNavControls();
          }
          return;
        }

        const insertAt = estimateInsertPosition(refreshedSlides, input);
        if (!userNavigated) {
          const tempSlides = [...refreshedSlides];
          tempSlides.splice(insertAt, 0, initialSlide);
          slides = tempSlides;
          currentIndex = insertAt;
          updateNavControls();
        }

        if (initialSlide.uri && /^(?:data:image\/|blob:)/i.test(initialSlide.uri)) {
          const comparableDataUri = await resolveBlobOrDataUri(initialSlide.uri);
          if (closed || !comparableDataUri) return;
          const probedIdx = await probeDataUriMatch(refreshedSlides, comparableDataUri, insertAt);
          if (closed) return;
          if (probedIdx >= 0) {
            refreshedSlides[probedIdx] = { ...refreshedSlides[probedIdx]!, uri: initialSlide.uri };
            if (!userNavigated) {
              slides = refreshedSlides;
              currentIndex = probedIdx;
            } else {
              const viewing = currentSlide();
              const viewingMatch = matchSlideIndex(refreshedSlides, {
                uri: viewing.uri ?? viewing.rawSrc,
                rawSrc: viewing.rawSrc,
                label: viewing.label,
                filePath: viewing.filePath,
                messageId: viewing.messageId,
                messageImageIndex: viewing.messageImageIndex,
              });
              slides = refreshedSlides;
              currentIndex = viewingMatch >= 0 ? viewingMatch : Math.min(currentIndex, slides.length - 1);
            }
            updateNavControls();
          }
        }
      })
      .catch(() => {});
  }
}

interface BeautifulChatHeaderInfo {
  spacer: DomElement;
  card: DomElement;
  header: DomElement;
  pathSlot: DomElement | null;
}

function isHeaderChipText(text: string): boolean {
  return /^\d+(?:\.\d+)?\s*(?:B|KB|MB|GB)$/i.test(text) || /^\d+\s*[×x]\s*\d+$/i.test(text);
}

function findHeaderPathSlot(header: DomElement, spacerIndex: number): DomElement | null {
  let fallbackSlot: DomElement | null = null;
  for (let i = 0; i < spacerIndex && i < header.children.length; i += 1) {
    const child = header.children[i]!;
    const text = (child.textContent ?? "").trim();
    if (!text || isHeaderChipText(text)) continue;
    if (/\.[a-z0-9]{2,6}(?:$|[?#])/i.test(text) || /[\\/]/.test(text)) {
      return child;
    }
    if (i === 1 && !fallbackSlot) {
      fallbackSlot = child;
    }
  }
  return fallbackSlot;
}

function measureNaturalWidth(el: DomElement, depth = 0): number {
  let maxW = Math.max(el.scrollWidth ?? 0, el.getBoundingClientRect().width);
  if (depth >= 3) return maxW;
  for (let i = 0; i < el.children.length; i += 1) {
    maxW = Math.max(maxW, measureNaturalWidth(el.children[i]!, depth + 1));
  }
  return maxW;
}

function findBeautifulChatSpacer(imgEl: DomElement): BeautifulChatHeaderInfo | null {
  let cur: DomElement | null = imgEl.parentElement;
  for (let depth = 0; depth < 5 && cur; depth += 1) {
    if (cur.children.length === 2) {
      const header = cur.children[0];
      const body = cur.children[1];
      if (header && body && body.querySelector("img, [role='img']") && header.children.length >= 4) {
        const candidateSpacer = header.children[2];
        const nextSibling = header.children[3];
        if (candidateSpacer && nextSibling) {
          const alreadyHasActions = Boolean(candidateSpacer.querySelector("[data-civ-header-actions='1']"));
          const isLeafSpacer =
            alreadyHasActions ||
            (candidateSpacer.children.length === 0 && (candidateSpacer.textContent ?? "").trim() === "");
          const hasRightGroup = nextSibling.children.length >= 0 && !nextSibling.querySelector("img");
          if (isLeafSpacer && hasRightGroup) {
            return {
              spacer: candidateSpacer,
              card: cur,
              header,
              pathSlot: findHeaderPathSlot(header, 2),
            };
          }
        }
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

function createHeaderActionsEl(): DomElement {
  const wrap = document.createElement("div");
  wrap.setAttribute("data-civ-header-actions", "1");

  const zoomBtn = document.createElement("span");
  zoomBtn.setAttribute("role", "button");
  zoomBtn.setAttribute("tabindex", "0");
  zoomBtn.setAttribute("data-civ-action", "zoom");
  zoomBtn.setAttribute("title", "放大预览");
  zoomBtn.setAttribute("class", "civ-hdr-btn");
  zoomBtn.innerHTML = `${ZOOM_ICON_SVG}<span class="civ-hdr-label">放大</span>`;

  const splitBtn = document.createElement("span");
  splitBtn.setAttribute("role", "button");
  splitBtn.setAttribute("tabindex", "0");
  splitBtn.setAttribute("data-civ-action", "split");
  splitBtn.setAttribute("title", "在右侧分屏打开");
  splitBtn.setAttribute("class", "civ-hdr-btn civ-hdr-btn-accent");
  splitBtn.innerHTML = `${SPLIT_ICON_SVG}<span class="civ-hdr-label">右侧分屏</span>`;

  wrap.appendChild(zoomBtn);
  wrap.appendChild(splitBtn);
  return wrap;
}

function createCornerBadgeEl(): DomElement {
  const wrap = document.createElement("div");
  wrap.setAttribute("data-civ-badge", "1");

  const zoomBtn = document.createElement("span");
  zoomBtn.setAttribute("role", "button");
  zoomBtn.setAttribute("tabindex", "0");
  zoomBtn.setAttribute("data-civ-action", "zoom");
  zoomBtn.setAttribute("title", "放大预览");
  zoomBtn.setAttribute("class", "civ-icon-btn");
  zoomBtn.innerHTML = ZOOM_ICON_SVG;

  const splitBtn = document.createElement("span");
  splitBtn.setAttribute("role", "button");
  splitBtn.setAttribute("tabindex", "0");
  splitBtn.setAttribute("data-civ-action", "split");
  splitBtn.setAttribute("title", "在右侧分屏打开");
  splitBtn.setAttribute("class", "civ-icon-btn civ-icon-btn-accent");
  splitBtn.innerHTML = SPLIT_ICON_SVG;

  wrap.appendChild(zoomBtn);
  wrap.appendChild(splitBtn);
  return wrap;
}

function findCornerHostForImage(imgEl: DomElement): DomElement | null {
  const buttonHost = imgEl.closest("button, [role='button']");
  if (buttonHost && !isExcludedContainer(buttonHost) && isInConversationContext(buttonHost)) {
    return buttonHost;
  }
  const roleImgHost = imgEl.closest("[role='img']");
  if (roleImgHost && !isExcludedContainer(roleImgHost) && isInConversationContext(roleImgHost)) {
    return roleImgHost;
  }
  const parent = imgEl.parentElement;
  if (parent && !isExcludedContainer(parent) && isInConversationContext(parent)) {
    return parent;
  }
  return null;
}

function cleanupCornerBadge(badge: DomElement): void {
  const parent = badge.parentElement;
  badge.remove();
  if (parent?.hasAttribute("data-civ-host") && !parent.querySelector("[data-civ-badge='1']")) {
    parent.removeAttribute("data-civ-host");
  }
}

function cleanupHeaderActions(actionsEl: DomElement): void {
  const header = actionsEl.closest("[data-civ-header='1']");
  const spacer = actionsEl.closest("[data-civ-spacer='1']");
  actionsEl.remove();
  spacer?.removeAttribute("data-civ-spacer");
  if (header) {
    header.removeAttribute("data-civ-header");
    const pathSlot = header.querySelector("[data-civ-path-slot='1']");
    if (pathSlot) {
      pathSlot.removeAttribute("data-civ-path-slot");
      if (pathSlot.hasAttribute("data-civ-title")) {
        pathSlot.removeAttribute("title");
        pathSlot.removeAttribute("data-civ-title");
      }
    }
  }
}

export function installWebImageBridge({ getActiveContext, onOpenSplit }: WebImageBridgeOptions): () => void {
  if (Platform.OS !== "web" || !document.body) {
    return () => {};
  }

  activeSplitHandler = onOpenSplit;
  activeContextGetter = getActiveContext;
  ensureInjectedStyles();
  const stopThemeSub = subscribeTheme(() => {
    ensureInjectedStyles();
  });
  const stopPrefsSub = subscribePreferences(() => {
    ensureInjectedStyles();
    scheduleReconcile();
  });

  const actionPayloadMap = new WeakMap<
    DomElement,
    { found: { uri: string; label: string; element: DomElement } }
  >();
  const observedHeaders = new WeakSet<DomElement>();
  let reconcileTimer: number | null = null;
  let disposed = false;

  const scheduleReconcile = () => {
    if (disposed || reconcileTimer !== null) return;
    reconcileTimer = window.setTimeout(() => {
      reconcileTimer = null;
      reconcileAll();
    }, 80);
  };

  const resizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          scheduleReconcile();
        })
      : null;

  const isActionContainerValid = (container: DomElement, imgEl: DomElement): boolean => {
    if (!container.isConnected || !imgEl.isConnected) return false;
    if (isOuterExcludedContainer(container) || !isInConversationContext(container)) return false;
    const liveFound = extractImageFromElement(imgEl);
    if (!liveFound || liveFound.isUserMessage) return false;
    if (container.hasAttribute("data-civ-badge")) {
      const parent = container.parentElement;
      if (!parent || isOuterExcludedContainer(parent) || !isInConversationContext(parent)) return false;
      if (isUserMessageElement(parent, "") || isElementHidden(parent)) return false;
    }
    return true;
  };

  const reconcileAll = () => {
    if (disposed) return;

    // Clean up any stale corner badges / header actions if no longer valid in conversation context.
    const existingBadges = document.querySelectorAll("[data-civ-badge='1']");
    for (let i = 0; i < existingBadges.length; i += 1) {
      const badge = existingBadges[i]!;
      const entry = actionPayloadMap.get(badge);
      if (!entry || !isActionContainerValid(badge, entry.found.element)) {
        cleanupCornerBadge(badge);
      }
    }

    const existingHeaderActions = document.querySelectorAll("[data-civ-header-actions='1']");
    for (let i = 0; i < existingHeaderActions.length; i += 1) {
      const actionsEl = existingHeaderActions[i]!;
      const entry = actionPayloadMap.get(actionsEl);
      if (!entry || !isActionContainerValid(actionsEl, entry.found.element)) {
        cleanupHeaderActions(actionsEl);
      }
    }

    // Reconcile AI images:
    // - In beautiful-chat cards: mount always-visible buttons in the header `spacer`.
    // - In native Markdown (without beautiful-chat): mount tiny corner icon badge on AI images only.
    // - User-sent images stay completely clean (no extra buttons on thumbnails), while click still opens Lightbox.
    const candidates = document.querySelectorAll(CONVERSATION_CANDIDATE_SELECTOR);
    for (let i = 0; i < candidates.length; i += 1) {
      const el = candidates[i]!;
      if (el.closest("[data-umd-images='1']")) continue;
      if (el.tagName === "IMG" && el.parentElement?.getAttribute("role") === "img") continue;

      const found = extractImageFromElement(el);
      if (!found || found.isUserMessage) continue;

      const bcInfo = findBeautifulChatSpacer(el);

      if (bcInfo) {
        bcInfo.header.setAttribute("data-civ-header", "1");
        if (resizeObserver && !observedHeaders.has(bcInfo.header)) {
          observedHeaders.add(bcInfo.header);
          resizeObserver.observe(bcInfo.header);
        }
        if (bcInfo.pathSlot) {
          bcInfo.pathSlot.setAttribute("data-civ-path-slot", "1");
          const pathText = (bcInfo.pathSlot.textContent ?? "").trim();
          if (
            pathText &&
            (!bcInfo.pathSlot.hasAttribute("title") || bcInfo.pathSlot.hasAttribute("data-civ-title"))
          ) {
            if (bcInfo.pathSlot.getAttribute("title") !== pathText) {
              bcInfo.pathSlot.setAttribute("title", pathText);
            }
            bcInfo.pathSlot.setAttribute("data-civ-title", "1");
          }
        }
        bcInfo.spacer.setAttribute("data-civ-spacer", "1");
        let actionsEl = bcInfo.spacer.querySelector("[data-civ-header-actions='1']");
        if (!actionsEl) {
          actionsEl = createHeaderActionsEl();
          bcInfo.spacer.appendChild(actionsEl);
        }
        const spacerRect = bcInfo.spacer.getBoundingClientRect();
        const pathRect = bcInfo.pathSlot ? bcInfo.pathSlot.getBoundingClientRect() : null;
        const sharedBudget =
          pathRect && spacerRect.right > pathRect.left ? spacerRect.right - pathRect.left : 0;
        const pathNaturalWidth = bcInfo.pathSlot ? measureNaturalWidth(bcInfo.pathSlot) : 0;
        // Prefer collapsing labels to icons first when space is tight so long filenames retain
        // room while both action buttons remain completely unclipped.
        const needsCompact =
          sharedBudget > 0 && pathNaturalWidth > 0
            ? pathNaturalWidth + 144 > sharedBudget
            : spacerRect.width > 0 && spacerRect.width < 126;
        if (needsCompact) {
          actionsEl.setAttribute("data-civ-compact", "1");
        } else {
          actionsEl.removeAttribute("data-civ-compact");
        }
        actionPayloadMap.set(actionsEl, { found });
        continue;
      }

      const host = findCornerHostForImage(el);
      if (!host) continue;
      host.setAttribute("data-civ-host", "1");
      if (window.getComputedStyle(host).position === "static") {
        host.style.position = "relative";
      }
      let badge = host.querySelector("[data-civ-badge='1']");
      if (!badge) {
        badge = createCornerBadgeEl();
        host.appendChild(badge);
      }
      actionPayloadMap.set(badge, { found });
    }
  };

  const observer = new window.MutationObserver((records) => {
    if (disposed) return;
    for (const record of records) {
      if (isOwnCivNode(record.target)) continue;
      let onlyOwn = true;
      for (let i = 0; i < record.addedNodes.length; i += 1) {
        if (!isOwnCivNode(record.addedNodes[i]!)) {
          onlyOwn = false;
          break;
        }
      }
      if (onlyOwn && record.addedNodes.length > 0) continue;
      scheduleReconcile();
      return;
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "src",
      "style",
      "data-umd-img-sig",
      "data-umd-img-hidden",
      "data-umd-images",
      "data-message-id",
      "data-history-row-id",
      "data-testid",
    ],
  });

  const handleActionTrigger = (actionBtn: DomElement): boolean => {
    const action = actionBtn.getAttribute("data-civ-action");
    const container = actionBtn.closest("[data-civ-header-actions='1'], [data-civ-badge='1']");
    if ((action !== "split" && action !== "zoom") || !container) return false;
    const entry = actionPayloadMap.get(container);
    if (!entry || !isActionContainerValid(container, entry.found.element)) {
      if (container.hasAttribute("data-civ-badge")) cleanupCornerBadge(container);
      else cleanupHeaderActions(container);
      return false;
    }
    const payload = toLightboxInput(entry.found);
    const ctx = getActiveContext();
    const enriched: LightboxImageInput = {
      ...payload,
      workspaceId: payload.workspaceId ?? ctx.workspaceId,
      agentId: payload.agentId ?? ctx.agentId,
    };
    if (action === "split") {
      onOpenSplit(enriched);
      scheduleReconcile();
    } else {
      openWebLightbox(enriched);
    }
    return true;
  };

  const onWindowClick = (raw: unknown) => {
    const e = raw as DomMouseEvent;
    if (e.button !== 0 || !e.target) return;
    if (e.target.closest("[data-civ-lightbox]")) return;

    const actionBtn = e.target.closest("[data-civ-action]");
    if (actionBtn) {
      if (handleActionTrigger(actionBtn)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
      return;
    }

    const found = detectChatImageAtPoint(e.clientX, e.clientY, e.target);
    if (!found) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const payload = toLightboxInput(found);
    const prefs = getCurrentPreferences();
    const openInSplit = prefs.defaultClickAction === "split" ? !e.altKey : e.altKey;
    if (openInSplit) {
      onOpenSplit(payload);
    } else {
      openWebLightbox(payload);
    }
  };

  const onWindowKeyDown = (raw: unknown) => {
    const e = raw as DomKeyboardEvent;
    if ((e.key === "Enter" || e.key === " ") && e.target) {
      const actionBtn = e.target.closest("[data-civ-action]");
      if (actionBtn && handleActionTrigger(actionBtn)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    }
  };

  window.addEventListener("click", onWindowClick, true);
  window.addEventListener("keydown", onWindowKeyDown, true);
  window.addEventListener("resize", scheduleReconcile, false);
  reconcileAll();

  return () => {
    disposed = true;
    activeSplitHandler = null;
    activeContextGetter = null;
    closeCurrentLightbox?.();
    stopThemeSub();
    stopPrefsSub();
    observer.disconnect();
    resizeObserver?.disconnect();
    if (reconcileTimer !== null) window.clearTimeout(reconcileTimer);
    window.removeEventListener("click", onWindowClick, true);
    window.removeEventListener("keydown", onWindowKeyDown, true);
    window.removeEventListener("resize", scheduleReconcile, false);

    const headerActions = document.querySelectorAll("[data-civ-header-actions='1']");
    for (let i = 0; i < headerActions.length; i += 1) headerActions[i]!.remove();

    const badges = document.querySelectorAll("[data-civ-badge='1']");
    for (let i = 0; i < badges.length; i += 1) badges[i]!.remove();

    const spacers = document.querySelectorAll("[data-civ-spacer='1']");
    for (let i = 0; i < spacers.length; i += 1) spacers[i]!.removeAttribute("data-civ-spacer");

    const headers = document.querySelectorAll("[data-civ-header='1']");
    for (let i = 0; i < headers.length; i += 1) headers[i]!.removeAttribute("data-civ-header");

    const pathSlots = document.querySelectorAll("[data-civ-path-slot='1']");
    for (let i = 0; i < pathSlots.length; i += 1) {
      const slot = pathSlots[i]!;
      slot.removeAttribute("data-civ-path-slot");
      if (slot.hasAttribute("data-civ-title")) {
        slot.removeAttribute("title");
        slot.removeAttribute("data-civ-title");
      }
    }

    const hosts = document.querySelectorAll("[data-civ-host='1']");
    for (let i = 0; i < hosts.length; i += 1) hosts[i]!.removeAttribute("data-civ-host");

    document.getElementById(STYLE_ID)?.remove();
  };
}
