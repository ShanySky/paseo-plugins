import { Platform } from "react-native";
import type { UserMarkdownPreferences } from "../shared/settings";
import { renderMarkdownHtml } from "./markdown";
import { extractRawPromptText } from "./prompt-text";

/**
 * 仅在 Web / Desktop 宿主环境中运行，满足 Paseo 插件跨端无 DOM lib 编译规范。
 */

interface DomRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface DomStyle {
  display: string;
  getPropertyValue(name: string): string;
  setProperty(name: string, value: string, priority?: string): void;
  removeProperty(name: string): void;
}

interface DomNode {
  readonly nodeType: number;
  readonly parentElement: DomElement | null;
  readonly isConnected: boolean;
  readonly nextSibling: DomNode | null;
  readonly previousSibling: DomNode | null;
  readonly childNodes?: ArrayLike<DomNode>;
  readonly nodeValue?: string | null;
  textContent: string | null;
}

interface DomElement extends DomNode {
  readonly tagName: string;
  readonly children: ArrayLike<DomElement>;
  readonly style: DomStyle;
  id: string;
  className: string;
  innerHTML: string;
  hidden: boolean;
  closest(selector: string): DomElement | null;
  matches(selector: string): boolean;
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  contains(node: DomNode | null): boolean;
  append(...nodes: (DomNode | string)[]): void;
  insertBefore<T extends DomNode>(node: T, child: DomNode | null): T;
  remove(): void;
  click(): void;
  getBoundingClientRect(): DomRect;
  addEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
}

interface DomEvent {
  readonly target: DomNode | null;
  preventDefault(): void;
  stopPropagation(): void;
}

interface DomObserverRecord {
  readonly type: string;
  readonly target: DomNode;
  readonly attributeName: string | null;
  readonly addedNodes: ArrayLike<DomNode>;
  readonly removedNodes: ArrayLike<DomNode>;
}

interface DomMutationObserver {
  observe(target: DomNode, options: Record<string, unknown>): void;
  disconnect(): void;
}

interface DomResizeObserver {
  observe(target: DomNode): void;
  disconnect(): void;
}

interface DomEnv {
  readonly document: {
    readonly head: DomElement | null;
    readonly body: DomElement | null;
    readonly documentElement: DomElement;
    getElementById(id: string): DomElement | null;
    querySelector(selector: string): DomElement | null;
    querySelectorAll(selector: string): ArrayLike<DomElement>;
    createElement(tag: string): DomElement;
    addEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
    removeEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
  };
  readonly localStorage?: {
    getItem(key: string): string | null;
  };
  readonly navigator?: {
    readonly clipboard?: {
      writeText(text: string): Promise<void>;
    };
  };
  readonly MutationObserver: new (cb: (records: DomObserverRecord[]) => void) => DomMutationObserver;
  readonly ResizeObserver?: new (cb: () => void) => DomResizeObserver;
  addEventListener?(type: string, listener: (event: { key?: string | null }) => void): void;
  removeEventListener?(type: string, listener: (event: { key?: string | null }) => void): void;
  getComputedStyle(element: DomElement): DomStyle;
  setTimeout(cb: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

const STYLE_ID = "paseo-user-markdown-style";
const HOST_APP_SETTINGS_KEY = "@paseo:app-settings";
const CONTENT_FONT_VAR = "--umd-content-font-size";
const CODE_FONT_VAR = "--umd-code-font-size";
const DEFAULT_CONTENT_FONT_SIZE = 15;
const DEFAULT_CODE_FONT_SIZE = 12;
const MIN_HOST_FONT_SIZE = 9;
const MAX_HOST_FONT_SIZE = 32;
const NATIVE_SELECTOR = '[data-testid="user-message"]';
const TRAILING_ROW_SELECTOR = '[data-testid="user-message-trailing-row"]';
const QUOTE_CAPSULE_SELECTOR = '[data-paseo-sent-quotes="capsule"]';
const BUBBLE_ATTR = "data-umd-bubble";
const EMPTY_BUBBLE_ATTR = "data-umd-empty-bubble";
const UNCLAMP_ATTR = "data-umd-unclamp";
const VARIANT_ATTR = "data-umd-variant";
const RAW_MODE_ATTR = "data-umd-mode";
const RAW_HIDDEN_ATTR = "data-umd-raw-hidden";
const NATIVE_IMG_HIDDEN_ATTR = "data-umd-img-hidden";
const NATIVE_FOLD_ATTR = "data-umd-native-fold";
const NATIVE_MASK_ATTR = "data-umd-native-mask";
const VIEW_ATTR = "data-umd-view";
const IMAGES_ATTR = "data-umd-images";
const TRAILING_ACTION_ATTR = "data-umd-trailing-action";
const TRAILING_VISIBLE_ATTR = "data-umd-trailing-visible";

const COLLAPSE_TRIGGER_HEIGHT = 460;
const COLLAPSED_MAX_HEIGHT = 404;

const CHEVRON_DOWN_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
const CHEVRON_UP_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>';
const CHECK_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const COPY_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';

const STYLESHEET = `
[${UNCLAMP_ATTR}="1"] {
  max-height: none !important;
  height: auto !important;
  overflow: visible !important;
  -webkit-mask-image: none !important;
  mask-image: none !important;
}

[${BUBBLE_ATTR}="1"] {
  position: relative;
  width: fit-content !important;
  max-width: var(--umd-max-width, 66.67%) !important;
  min-width: 0 !important;
  max-height: none !important;
  height: auto !important;
  overflow: visible !important;
  -webkit-mask-image: none !important;
  mask-image: none !important;
  transition: background-color 140ms ease, border-color 140ms ease;
}

[${BUBBLE_ATTR}="1"][${VARIANT_ATTR}="card"] {
  background-color: color-mix(in srgb, var(--colors-foreground, #2D2A24) 5.5%, var(--colors-background, #FAF4E4)) !important;
  border: 0 !important;
  border-radius: 16px !important;
  padding: 12px 16px !important;
  box-shadow: none !important;
}

[${BUBBLE_ATTR}="1"][${VARIANT_ATTR}="rail"] {
  background-color: color-mix(in srgb, var(--colors-foreground, #2D2A24) 3.8%, var(--colors-background, #FAF4E4)) !important;
  border: 0 !important;
  border-left: 2.5px solid color-mix(in srgb, var(--colors-accent, #C95632) 72%, transparent) !important;
  border-radius: 10px !important;
  padding: 11px 16px !important;
  box-shadow: none !important;
}

[${BUBBLE_ATTR}="1"][${VARIANT_ATTR}="minimal"] {
  border-radius: 14px !important;
}

[${EMPTY_BUBBLE_ATTR}="1"],
[${RAW_HIDDEN_ATTR}="1"],
[${NATIVE_IMG_HIDDEN_ATTR}="1"],
[${NATIVE_FOLD_ATTR}="1"],
[${NATIVE_MASK_ATTR}="1"] {
  display: none !important;
}

/* 气泡外独立的右对齐图片容器（置于注释胶囊与气泡的最上方） */
[${IMAGES_ATTR}="1"] {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-self: flex-end;
  gap: 8px;
  max-width: 66.67%;
  margin-bottom: 6px;
}

[${IMAGES_ATTR}="1"][data-umd-only-images="1"] {
  margin-bottom: 0;
}

[${IMAGES_ATTR}="1"] .umd-ext-img-btn {
  appearance: none;
  padding: 0;
  margin: 0;
  border: 1px solid color-mix(in srgb, var(--colors-foreground, #000) 9%, transparent);
  border-radius: 12px;
  overflow: hidden;
  background: var(--colors-raised, var(--colors-surface-1, #ffffff));
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05);
  transition: transform 120ms ease, box-shadow 120ms ease;
}

[${IMAGES_ATTR}="1"] .umd-ext-img-btn:hover {
  transform: translateY(-1px);
  box-shadow: 0 3px 10px rgba(0, 0, 0, 0.09);
}

[${IMAGES_ATTR}="1"] .umd-ext-img {
  display: block;
  width: 96px;
  height: 96px;
  object-fit: cover;
}

[${IMAGES_ATTR}="1"][data-umd-img-count="1"] .umd-ext-img {
  width: auto;
  height: auto;
  min-width: 68px;
  min-height: 68px;
  max-width: 144px;
  max-height: 144px;
  object-fit: cover;
}

/* 融入 Paseo 原生底部时间与复制栏的切换按钮 */
${TRAILING_ROW_SELECTOR}[${TRAILING_VISIBLE_ATTR}="1"] {
  opacity: 1 !important;
  pointer-events: auto !important;
}

[${TRAILING_ACTION_ATTR}="1"] {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--colors-muted-foreground, var(--colors-foreground-muted, #736E63));
  font: 400 12px/1.2 system-ui, -apple-system, sans-serif;
  padding: 2px 6px;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  transition: background-color 120ms ease, color 120ms ease;
}

[${TRAILING_ACTION_ATTR}="1"]:hover {
  background: color-mix(in srgb, var(--colors-foreground, #000) 7%, transparent);
  color: var(--colors-foreground, inherit);
}

[${VIEW_ATTR}="1"] {
  position: relative;
  min-width: 0;
  max-width: 100%;
  color: var(--colors-foreground, inherit);
  font-size: var(${CONTENT_FONT_VAR}, ${DEFAULT_CONTENT_FONT_SIZE}px);
  line-height: 1.6;
  user-select: text;
  -webkit-user-select: text;
}

[${VIEW_ATTR}="1"] .umd-body {
  word-break: break-word;
  overflow-wrap: anywhere;
  user-select: text;
  -webkit-user-select: text;
}

[${VIEW_ATTR}="1"] .umd-body[data-umd-collapsed="1"] {
  max-height: ${COLLAPSED_MAX_HEIGHT}px;
  overflow: hidden;
}

[${VIEW_ATTR}="1"] .umd-body > :first-child {
  margin-top: 0 !important;
}

[${VIEW_ATTR}="1"] .umd-body > :last-child {
  margin-bottom: 0 !important;
}

[${VIEW_ATTR}="1"] .umd-p {
  margin: 0 0 10px 0;
}

[${VIEW_ATTR}="1"] .umd-h {
  margin: 14px 0 8px 0;
  font-weight: 600;
  line-height: 1.38;
  letter-spacing: -0.01em;
  color: var(--colors-foreground, inherit);
}

[${VIEW_ATTR}="1"] .umd-h1 { font-size: 1.24em; }
[${VIEW_ATTR}="1"] .umd-h2 { font-size: 1.14em; }
[${VIEW_ATTR}="1"] .umd-h3 { font-size: 1.05em; }
[${VIEW_ATTR}="1"] .umd-h4,
[${VIEW_ATTR}="1"] .umd-h5,
[${VIEW_ATTR}="1"] .umd-h6 { font-size: 1em; opacity: 0.9; }

[${VIEW_ATTR}="1"] .umd-hr {
  border: 0;
  border-top: 1px solid color-mix(in srgb, var(--colors-foreground, #000) 12%, transparent);
  margin: 12px 0;
}

[${VIEW_ATTR}="1"] .umd-inline-code {
  font-family: var(--fonts-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 0.89em;
  padding: 1.5px 6px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--colors-foreground, #000) 7.5%, transparent);
  border: 0;
}

[${VIEW_ATTR}="1"] .umd-mark {
  background: color-mix(in srgb, var(--colors-accent, #C95632) 18%, transparent);
  color: inherit;
  padding: 0 3px;
  border-radius: 3px;
}

[${VIEW_ATTR}="1"] .umd-link {
  color: var(--colors-accent, #2f5fb3);
  text-decoration: underline;
  text-underline-offset: 2px;
}

[${VIEW_ATTR}="1"] .umd-quote {
  margin: 10px 0;
  padding: 1px 0 1px 11px;
  border-left: 2px solid color-mix(in srgb, var(--colors-foreground, #000) 22%, transparent);
  background: transparent;
  border-radius: 0;
  color: color-mix(in srgb, var(--colors-foreground, inherit) 82%, transparent);
}

[${VIEW_ATTR}="1"] .umd-list {
  margin: 8px 0 10px 0;
  padding-left: 20px;
}

[${VIEW_ATTR}="1"] .umd-ol {
  list-style-type: decimal;
}

[${VIEW_ATTR}="1"] .umd-ul {
  list-style-type: disc;
}

[${VIEW_ATTR}="1"] .umd-li {
  margin: 3px 0;
}

[${VIEW_ATTR}="1"] .umd-li-task {
  list-style: none;
  margin-left: -18px;
  display: flex;
  align-items: flex-start;
  gap: 7px;
}

[${VIEW_ATTR}="1"] .umd-task {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  margin-top: 4px;
  border-radius: 4px;
  border: 1.5px solid color-mix(in srgb, var(--colors-foreground, #000) 32%, transparent);
  font-size: 10px;
  line-height: 1;
}

[${VIEW_ATTR}="1"] .umd-task-done {
  border-color: var(--colors-accent, #C95632);
  background: color-mix(in srgb, var(--colors-accent, #C95632) 15%, transparent);
  color: var(--colors-accent, #C95632);
}

[${VIEW_ATTR}="1"] .umd-li-body {
  min-width: 0;
  flex: 1;
}

[${VIEW_ATTR}="1"] .umd-code-wrap {
  position: relative;
  margin: 10px 0;
  border: 0;
  border-radius: 10px;
  overflow: hidden;
  background: color-mix(in srgb, var(--colors-foreground, #000) 6.5%, transparent);
}

[${VIEW_ATTR}="1"] .umd-code-copy {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  appearance: none;
  border: 0;
  border-radius: 6px;
  background: color-mix(in srgb, var(--colors-background, #fff) 75%, transparent);
  color: var(--colors-muted-foreground, #736E63);
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease, background-color 120ms ease;
}

[${VIEW_ATTR}="1"] .umd-code-wrap:hover .umd-code-copy,
[${VIEW_ATTR}="1"] .umd-code-copy:focus-visible,
[${VIEW_ATTR}="1"] .umd-code-copy[data-umd-copied="1"] {
  opacity: 1;
  pointer-events: auto;
}

[${VIEW_ATTR}="1"] .umd-code-copy:hover {
  background: color-mix(in srgb, var(--colors-background, #fff) 94%, transparent);
  color: var(--colors-foreground, inherit);
}

[${VIEW_ATTR}="1"] .umd-pre {
  margin: 0;
  padding: 10px 13px;
  overflow-x: auto;
  font-family: var(--fonts-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: var(${CODE_FONT_VAR}, ${DEFAULT_CODE_FONT_SIZE}px);
  line-height: 1.52;
  tab-size: 2;
}

[${VIEW_ATTR}="1"] .umd-tok-keyword { color: var(--colors-accent, #b54728); font-weight: 500; }
[${VIEW_ATTR}="1"] .umd-tok-string { color: #2b7a52; }
[${VIEW_ATTR}="1"] .umd-tok-number { color: #2d62b8; }
[${VIEW_ATTR}="1"] .umd-tok-comment { color: var(--colors-muted-foreground, #888); font-style: italic; }

[${VIEW_ATTR}="1"] .umd-table-wrap {
  margin: 10px 0;
  overflow-x: auto;
  border: 1px solid color-mix(in srgb, var(--colors-foreground, #000) 12%, transparent);
  border-radius: 8px;
}

[${VIEW_ATTR}="1"] .umd-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.93em;
}

[${VIEW_ATTR}="1"] .umd-table th,
[${VIEW_ATTR}="1"] .umd-table td {
  padding: 6px 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--colors-foreground, #000) 9%, transparent);
  border-right: 1px solid color-mix(in srgb, var(--colors-foreground, #000) 7%, transparent);
  text-align: left;
}

[${VIEW_ATTR}="1"] .umd-table th:last-child,
[${VIEW_ATTR}="1"] .umd-table td:last-child {
  border-right: 0;
}

[${VIEW_ATTR}="1"] .umd-table tbody tr:last-child td {
  border-bottom: 0;
}

[${VIEW_ATTR}="1"] .umd-table thead th {
  font-weight: 600;
  background: color-mix(in srgb, var(--colors-foreground, #000) 4.5%, transparent);
}

[${VIEW_ATTR}="1"] .umd-fold-row {
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 8px;
}

[${VIEW_ATTR}="1"] .umd-fold-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 3px 10px;
  border-radius: 6px;
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--colors-muted-foreground, var(--colors-foreground-muted, #736E63));
  font: 400 13px/1.3 system-ui, -apple-system, sans-serif;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

[${VIEW_ATTR}="1"] .umd-fold-btn svg {
  display: block;
  flex-shrink: 0;
}

[${VIEW_ATTR}="1"] .umd-fold-btn:hover {
  background: color-mix(in srgb, var(--colors-foreground, #000) 7%, transparent);
  color: var(--colors-foreground, inherit);
}
`;

function getDomEnv(): DomEnv | null {
  if (Platform.OS !== "web") return null;
  const g = globalThis as unknown as Partial<DomEnv>;
  if (!g.document || typeof g.MutationObserver !== "function") return null;
  return g as DomEnv;
}

interface FiberLike {
  return?: unknown;
  memoizedProps?: unknown;
}

function isFiberLike(value: unknown): value is FiberLike {
  return typeof value === "object" && value !== null && ("return" in value || "memoizedProps" in value);
}

function readFiberMessage(native: DomElement): { message: string; key: string | null } | null {
  const fiberKey = Object.keys(native).find((k) => k.startsWith("__reactFiber$"));
  if (!fiberKey) return null;
  let current: unknown = Reflect.get(native, fiberKey);
  const visited = new Set<unknown>();
  let depth = 0;
  while (isFiberLike(current) && !visited.has(current) && depth < 16) {
    visited.add(current);
    const props = current.memoizedProps;
    if (props && typeof props === "object" && !Array.isArray(props)) {
      const record = props as Record<string, unknown>;
      if (
        typeof record.message === "string" &&
        typeof record.serverId === "string" &&
        typeof record.agentId === "string"
      ) {
        const msgId = typeof record.messageId === "string" ? record.messageId : null;
        return { message: record.message, key: msgId };
      }
    }
    current = current.return;
    depth += 1;
  }
  return null;
}

function containsProtectedNode(el: DomElement): boolean {
  if (el.hasAttribute(VIEW_ATTR) || el.hasAttribute(IMAGES_ATTR)) return true;
  if (el.matches(`${TRAILING_ROW_SELECTOR},[data-paseo-sent-quote-hidden]`)) return true;
  if (el.querySelector(`${TRAILING_ROW_SELECTOR},[data-paseo-sent-quote-hidden],img,video,audio,canvas,button,[role="button"]`)) {
    return true;
  }
  return false;
}

function findRawTextContainer(native: DomElement, expectedText: string): DomElement | null {
  const direct = native.querySelector("[data-message-text], [data-prompt-text]");
  if (direct && !direct.closest(`[${VIEW_ATTR}]`)) {
    return direct;
  }

  const normalizedExpected = expectedText.trim();
  if (!normalizedExpected) return null;

  let candidate: DomElement | null = null;
  const search = (node: DomElement) => {
    if (
      node.hasAttribute(VIEW_ATTR) ||
      node.hasAttribute(IMAGES_ATTR) ||
      node.matches(`${TRAILING_ROW_SELECTOR},[data-paseo-sent-quote-hidden]`)
    ) {
      return;
    }
    const text = extractRawPromptText(node).trim();
    if (!text) return;
    if (text === normalizedExpected && !containsProtectedNode(node)) {
      candidate = node;
    }
    for (let i = 0; i < node.children.length; i += 1) {
      search(node.children[i]!);
    }
  };
  search(native);
  return candidate;
}

function findInnerBubbleAndWrappers(
  env: DomEnv,
  native: DomElement,
  anchorEl: DomElement,
): { bubble: DomElement | null; wrappers: DomElement[] } {
  const chain: DomElement[] = [];
  let matchedIndex = -1;
  let cur: DomElement | null = anchorEl.parentElement;
  while (cur && cur !== native) {
    chain.push(cur);
    if (cur.hasAttribute(BUBBLE_ATTR)) {
      matchedIndex = chain.length - 1;
    } else {
      const style = env.getComputedStyle(cur);
      const bg = style.getPropertyValue("background-color");
      const radius = style.getPropertyValue("border-top-left-radius");
      const hasBg = Boolean(bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent");
      const hasRadius = Boolean(radius && radius !== "0px");
      if (hasBg || hasRadius) {
        matchedIndex = chain.length - 1;
      }
    }
    cur = cur.parentElement;
  }

  if (matchedIndex >= 0) {
    return {
      bubble: chain[matchedIndex]!,
      wrappers: chain.slice(0, matchedIndex),
    };
  }
  const fallback = anchorEl.parentElement && anchorEl.parentElement !== native ? anchorEl.parentElement : null;
  return {
    bubble: fallback,
    wrappers: [],
  };
}

interface NativeImageEntry {
  readonly src: string;
  readonly alt: string;
  readonly trigger: DomElement;
}

interface NativeImagesResult {
  readonly entries: NativeImageEntry[];
  readonly hideTargets: DomElement[];
  readonly anchor: DomElement | null;
}

function inspectNativeImages(native: DomElement, bubbleEl: DomElement | null, rawEl: DomElement | null): NativeImagesResult {
  const scope = bubbleEl ?? native;
  const imgs = scope.querySelectorAll("img");
  const rawImgs: DomElement[] = [];
  for (let i = 0; i < imgs.length; i += 1) {
    const img = imgs[i]!;
    if (img.closest(`[${VIEW_ATTR}]`) || img.closest(`[${IMAGES_ATTR}]`)) continue;
    if (img.closest("[data-paseo-sent-quote-hidden]")) continue;
    if (img.closest(TRAILING_ROW_SELECTOR)) continue;
    const src = img.getAttribute("src") ?? "";
    if (!src) continue;
    rawImgs.push(img);
  }
  if (rawImgs.length === 0) {
    return { entries: [], hideTargets: [], anchor: null };
  }

  const entries: NativeImageEntry[] = rawImgs.map((img) => ({
    src: img.getAttribute("src") ?? "",
    alt: img.getAttribute("alt") ?? "Attached image",
    trigger: img.closest('button,[role="button"]') ?? img,
  }));

  const firstImg = rawImgs[0]!;
  let rowContainer: DomElement | null = null;
  let cur: DomElement | null = firstImg.parentElement;
  while (cur && cur !== scope) {
    const hasAllImages = rawImgs.every((img) => cur!.contains(img));
    const hasRawText = Boolean(rawEl && (cur === rawEl || cur.contains(rawEl)));
    const hasQuoteOrText = Boolean((cur.textContent ?? "").trim() && !cur.querySelector("img"));
    const hasNonImageText = Array.from(cur.querySelectorAll("[data-paseo-sent-quote-hidden]")).length > 0;
    if (hasAllImages && !hasRawText && !hasQuoteOrText && !hasNonImageText) {
      rowContainer = cur;
    }
    if (hasRawText || hasNonImageText) break;
    cur = cur.parentElement;
  }

  const hideTargets = rowContainer
    ? [rowContainer]
    : rawImgs.map((img) => img.closest('button,[role="button"]') ?? img);

  return { entries, hideTargets, anchor: firstImg };
}

const NATIVE_FOLD_LABEL_RE = /^(?:展开|收起|显示更多|显示更少|Show more|Show less|Show full prompt)$/i;

function findNativeFoldButtons(native: DomElement): DomElement[] {
  const buttons = native.querySelectorAll('button,[role="button"],[data-testid="user-message-preview-control"]');
  const result: DomElement[] = [];
  const seen = new Set<DomElement>();
  for (let i = 0; i < buttons.length; i += 1) {
    const btn = buttons[i]!;
    if (seen.has(btn)) continue;
    if (btn.closest(`[${VIEW_ATTR}]`) || btn.closest(`[${IMAGES_ATTR}]`)) continue;
    if (btn.closest(TRAILING_ROW_SELECTOR)) continue;
    if (btn.closest("[data-paseo-sent-quote-hidden]")) continue;
    if (btn.matches('[data-testid="user-message-preview-control"]')) {
      seen.add(btn);
      result.push(btn);
      continue;
    }
    const text = (btn.textContent ?? "").trim();
    if (NATIVE_FOLD_LABEL_RE.test(text)) {
      seen.add(btn);
      result.push(btn);
    }
  }
  return result;
}

function findNativeFadeMasks(env: DomEnv, scope: DomElement): DomElement[] {
  const result = new Set<DomElement>();

  const edgeGradients = scope.querySelectorAll('[id^="edge-fade-"]');
  for (let i = 0; i < edgeGradients.length; i += 1) {
    const grad = edgeGradients[i]!;
    if (grad.closest(`[${VIEW_ATTR}]`) || grad.closest(`[${IMAGES_ATTR}]`)) continue;
    let cur: DomElement | null = grad;
    while (cur && cur !== scope) {
      if (cur.tagName.toLowerCase() !== "svg" && !cur.closest("svg")) {
        const pos = env.getComputedStyle(cur).getPropertyValue("position");
        if (pos === "absolute" || cur.parentElement === scope || cur.parentElement?.hasAttribute(UNCLAMP_ATTR)) {
          result.add(cur);
          break;
        }
      }
      cur = cur.parentElement;
    }
  }

  const all = scope.querySelectorAll("div,span");
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i]!;
    if (result.has(el)) continue;
    if (el.closest(`[${VIEW_ATTR}]`) || el.closest(`[${IMAGES_ATTR}]`)) continue;
    if (el.closest("[data-paseo-sent-quote-hidden]")) continue;
    if (el.closest(TRAILING_ROW_SELECTOR)) continue;
    if ((el.textContent ?? "").trim() !== "") continue;
    if (el.querySelector("img,video,svg,button,input,textarea,canvas")) continue;
    const style = env.getComputedStyle(el);
    const pos = style.getPropertyValue("position");
    const bgImg = style.getPropertyValue("background-image");
    const pe = style.getPropertyValue("pointer-events");
    if (pos === "absolute" && (bgImg.includes("gradient") || pe === "none")) {
      result.add(el);
    }
  }
  return [...result];
}

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * 找到 quote-notes 插入在 slot 中 native 前方的胶囊节点（若存在），确保图片总插在胶囊最上方，且绝不打破 capsule.nextSibling === native。
 */
function findSlotInsertBeforeTarget(slot: DomElement, native: DomElement): DomElement {
  let cursor: DomNode | null = native.previousSibling;
  while (cursor) {
    if (cursor.nodeType === 1) {
      const el = cursor as DomElement;
      if (el.matches(QUOTE_CAPSULE_SELECTOR)) {
        return el;
      }
      if (!el.hasAttribute(IMAGES_ATTR)) {
        break;
      }
    }
    cursor = cursor.previousSibling;
  }
  return native;
}

export interface HostFontSizes {
  readonly contentFontSize: number | null;
  readonly codeFontSize: number | null;
}

function clampFontSize(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.min(MAX_HOST_FONT_SIZE, Math.max(MIN_HOST_FONT_SIZE, value));
}

function parsePixelFontSize(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = /^(\d+(?:\.\d+)?)px$/i.exec(raw.trim());
  if (!match) return null;
  return clampFontSize(Number(match[1]));
}

export function parseHostFontSizes(raw: string | null | undefined): HostFontSizes {
  if (!raw) {
    return { contentFontSize: null, codeFontSize: null };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { contentFontSize: null, codeFontSize: null };
    }
    const record = parsed as Record<string, unknown>;
    return {
      contentFontSize: clampFontSize(record.contentFontSize),
      codeFontSize: clampFontSize(record.codeFontSize),
    };
  } catch {
    return { contentFontSize: null, codeFontSize: null };
  }
}

export interface WebEnhancerHandle {
  updatePreferences(prefs: UserMarkdownPreferences): void;
  dispose(): void;
}

export function installUserMessageMarkdown(initialPrefs: UserMarkdownPreferences): WebEnhancerHandle {
  const env = getDomEnv();
  if (!env) {
    return {
      updatePreferences() {},
      dispose() {},
    };
  }

  let prefs = { ...initialPrefs };
  let disposed = false;
  let scheduled = false;
  const expandedStates = new Map<string, boolean>();
  const fallbackExpanded = new WeakMap<DomElement, boolean>();
  const observedResize = new WeakSet<DomElement>();
  const imagesHostByNative = new WeakMap<DomElement, DomElement>();
  const nativeByImagesHost = new WeakMap<DomElement, DomElement>();
  const externalImageTriggers = new WeakMap<DomElement, DomElement[]>();

  const clearHostFontVars = () => {
    env.document.documentElement.style.removeProperty(CONTENT_FONT_VAR);
    env.document.documentElement.style.removeProperty(CODE_FONT_VAR);
  };

  const syncHostFontSizes = (): boolean => {
    if (!prefs.enabled) {
      clearHostFontVars();
      return false;
    }
    let stored: HostFontSizes = { contentFontSize: null, codeFontSize: null };
    try {
      stored = parseHostFontSizes(env.localStorage?.getItem(HOST_APP_SETTINGS_KEY));
    } catch {
      // 忽略禁用或受限的 storage 读取异常
    }

    let contentSize = stored.contentFontSize;
    if (contentSize === null) {
      const nativeText = env.document.querySelector(`${NATIVE_SELECTOR} [data-message-text], ${NATIVE_SELECTOR} [data-prompt-text]`);
      if (nativeText && !nativeText.closest(`[${VIEW_ATTR}]`)) {
        contentSize = parsePixelFontSize(env.getComputedStyle(nativeText).getPropertyValue("font-size"));
      }
    }

    const nextContent = `${contentSize ?? DEFAULT_CONTENT_FONT_SIZE}px`;
    const nextCode = `${stored.codeFontSize ?? DEFAULT_CODE_FONT_SIZE}px`;
    const rootStyle = env.document.documentElement.style;
    let changed = false;
    if (rootStyle.getPropertyValue(CONTENT_FONT_VAR) !== nextContent) {
      rootStyle.setProperty(CONTENT_FONT_VAR, nextContent);
      changed = true;
    }
    if (rootStyle.getPropertyValue(CODE_FONT_VAR) !== nextCode) {
      rootStyle.setProperty(CODE_FONT_VAR, nextCode);
      changed = true;
    }
    return changed;
  };

  const ensureStyle = () => {
    if (!prefs.enabled) {
      env.document.getElementById(STYLE_ID)?.remove();
      clearHostFontVars();
      return;
    }
    if (!env.document.getElementById(STYLE_ID)) {
      const style = env.document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = STYLESHEET;
      env.document.head?.append(style);
    }
    syncHostFontSizes();
  };

  const clearAttrAll = (scope: DomElement, attr: string) => {
    const nodes = scope.querySelectorAll(`[${attr}]`);
    for (let i = 0; i < nodes.length; i += 1) {
      nodes[i]!.removeAttribute(attr);
    }
  };

  const removeImagesHost = (native: DomElement) => {
    const host = imagesHostByNative.get(native);
    if (host) {
      host.remove();
      imagesHostByNative.delete(native);
    }
  };

  const cleanupMessage = (native: DomElement) => {
    native.removeAttribute(RAW_MODE_ATTR);
    const bubbles = native.querySelectorAll(`[${BUBBLE_ATTR}]`);
    for (let i = 0; i < bubbles.length; i += 1) {
      bubbles[i]!.removeAttribute(BUBBLE_ATTR);
      bubbles[i]!.removeAttribute(VARIANT_ATTR);
      bubbles[i]!.removeAttribute(EMPTY_BUBBLE_ATTR);
    }
    clearAttrAll(native, EMPTY_BUBBLE_ATTR);
    clearAttrAll(native, UNCLAMP_ATTR);
    clearAttrAll(native, RAW_HIDDEN_ATTR);
    clearAttrAll(native, NATIVE_IMG_HIDDEN_ATTR);
    clearAttrAll(native, NATIVE_FOLD_ATTR);
    clearAttrAll(native, NATIVE_MASK_ATTR);
    clearAttrAll(native, TRAILING_VISIBLE_ATTR);
    const trailingActions = native.querySelectorAll(`[${TRAILING_ACTION_ATTR}]`);
    for (let i = 0; i < trailingActions.length; i += 1) {
      trailingActions[i]!.remove();
    }
    const views = native.querySelectorAll(`[${VIEW_ATTR}],[${IMAGES_ATTR}]`);
    for (let i = 0; i < views.length; i += 1) {
      views[i]!.remove();
    }
    removeImagesHost(native);
  };

  const cleanupAll = () => {
    const nodes = env.document.querySelectorAll(NATIVE_SELECTOR);
    for (let i = 0; i < nodes.length; i += 1) {
      cleanupMessage(nodes[i]!);
    }
    const orphanImages = env.document.querySelectorAll(`[${IMAGES_ATTR}]`);
    for (let i = 0; i < orphanImages.length; i += 1) {
      orphanImages[i]!.remove();
    }
    env.document.getElementById(STYLE_ID)?.remove();
    clearHostFontVars();
  };

  const isMessageExpanded = (native: DomElement, key: string | null): boolean => {
    if (key) return expandedStates.get(key) === true;
    return fallbackExpanded.get(native) === true;
  };

  const setMessageExpanded = (native: DomElement, key: string | null, value: boolean) => {
    if (key) expandedStates.set(key, value);
    else fallbackExpanded.set(native, value);
  };

  const resizeObserver = env.ResizeObserver
    ? new env.ResizeObserver(() => {
        schedule();
      })
    : null;

  const syncTrailingAction = (native: DomElement, hasText: boolean, isRawMode: boolean) => {
    const trailingRow = native.querySelector(TRAILING_ROW_SELECTOR);
    if (!trailingRow) return;
    const existingBtn = trailingRow.querySelector(`[${TRAILING_ACTION_ATTR}="1"]`);

    if (!prefs.showActions || !hasText) {
      existingBtn?.remove();
      trailingRow.removeAttribute(TRAILING_VISIBLE_ATTR);
      return;
    }

    if (isRawMode) trailingRow.setAttribute(TRAILING_VISIBLE_ATTR, "1");
    else trailingRow.removeAttribute(TRAILING_VISIBLE_ATTR);

    const btn = existingBtn ?? env.document.createElement("button");
    if (!existingBtn) {
      btn.setAttribute("type", "button");
      btn.setAttribute(TRAILING_ACTION_ATTR, "1");
      trailingRow.append(btn);
    }
    const label = isRawMode ? "渲染" : "原文";
    if (btn.textContent !== label) {
      btn.textContent = label;
    }
    btn.setAttribute("title", isRawMode ? "切换回 Markdown 渲染视图" : "查看发送的原始纯文本");
  };

  const syncMessage = (native: DomElement, activeImageHosts?: Set<DomElement>) => {
    if (!prefs.enabled) {
      cleanupMessage(native);
      return;
    }

    if (resizeObserver && !observedResize.has(native)) {
      observedResize.add(native);
      resizeObserver.observe(native);
    }

    const fiberInfo = readFiberMessage(native);
    const existingView = native.querySelector(`[${VIEW_ATTR}="1"]`);
    const rawEl = findRawTextContainer(native, fiberInfo?.message ?? "");
    const rawText = fiberInfo?.message ?? extractRawPromptText(rawEl);
    const hasText = rawText.trim().length > 0;

    const initialImages = prefs.detachImages
      ? inspectNativeImages(native, null, rawEl)
      : { entries: [], hideTargets: [], anchor: null };
    const hasDetachedImages = prefs.detachImages && initialImages.entries.length > 0;

    if (!hasText && !hasDetachedImages) {
      cleanupMessage(native);
      return;
    }

    const rowWidth = native.getBoundingClientRect().width;
    const targetMaxWidth = rowWidth > 120 ? `${Math.round(rowWidth * 0.6667)}px` : "";
    if (targetMaxWidth && native.style.getPropertyValue("--umd-max-width") !== targetMaxWidth) {
      native.style.setProperty("--umd-max-width", targetMaxWidth);
    }

    const anchorEl = rawEl ?? initialImages.anchor;
    if (!anchorEl) {
      cleanupMessage(native);
      return;
    }

    const { bubble: bubbleEl, wrappers } = findInnerBubbleAndWrappers(env, native, anchorEl);
    const oldBubbles = native.querySelectorAll(`[${BUBBLE_ATTR}]`);
    for (let i = 0; i < oldBubbles.length; i += 1) {
      if (oldBubbles[i] !== bubbleEl) {
        oldBubbles[i]!.removeAttribute(BUBBLE_ATTR);
        oldBubbles[i]!.removeAttribute(VARIANT_ATTR);
        oldBubbles[i]!.removeAttribute(EMPTY_BUBBLE_ATTR);
      }
    }
    clearAttrAll(native, UNCLAMP_ATTR);

    if (bubbleEl) {
      bubbleEl.setAttribute(BUBBLE_ATTR, "1");
      bubbleEl.setAttribute(VARIANT_ATTR, prefs.styleVariant);
    }

    const isRawMode = native.getAttribute(RAW_MODE_ATTR) === "raw";

    // 1. 外置图片区挂载到 slot 中注释胶囊的正前方，实现「图片 -> 注释 -> 消息气泡」顺序
    clearAttrAll(native, NATIVE_IMG_HIDDEN_ATTR);
    const imagesInfo = prefs.detachImages && bubbleEl
      ? inspectNativeImages(native, bubbleEl, rawEl)
      : { entries: [], hideTargets: [], anchor: null };
    const slot = native.parentElement;

    if (!isRawMode && prefs.detachImages && imagesInfo.entries.length > 0 && slot) {
      for (const target of imagesInfo.hideTargets) {
        target.setAttribute(NATIVE_IMG_HIDDEN_ATTR, "1");
      }

      let imgHost = imagesHostByNative.get(native) ?? null;
      if (!imgHost) {
        imgHost = env.document.createElement("div");
        imgHost.setAttribute(IMAGES_ATTR, "1");
        imagesHostByNative.set(native, imgHost);
        nativeByImagesHost.set(imgHost, native);
      }
      activeImageHosts?.add(imgHost);

      if (targetMaxWidth && imgHost.style.getPropertyValue("max-width") !== targetMaxWidth) {
        imgHost.style.setProperty("max-width", targetMaxWidth);
      }

      const insertTarget = findSlotInsertBeforeTarget(slot, native);
      if (imgHost.parentElement !== slot || imgHost.nextSibling !== insertTarget) {
        slot.insertBefore(imgHost, insertTarget);
      }

      const imgSig = imagesInfo.entries.map((e) => e.src).join("\n");
      if (imgHost.getAttribute("data-umd-img-sig") !== imgSig) {
        imgHost.setAttribute("data-umd-img-sig", imgSig);
        imgHost.setAttribute("data-umd-img-count", String(imagesInfo.entries.length));
        imgHost.innerHTML = imagesInfo.entries
          .map(
            (entry, idx) =>
              `<button type="button" class="umd-ext-img-btn" data-umd-ext-img-idx="${idx}" title="点击查看大图">` +
              `<img class="umd-ext-img" src="${escapeAttr(entry.src)}" alt="${escapeAttr(entry.alt)}" />` +
              `</button>`,
          )
          .join("");
      }
      if (!hasText) imgHost.setAttribute("data-umd-only-images", "1");
      else imgHost.removeAttribute("data-umd-only-images");
      externalImageTriggers.set(
        imgHost,
        imagesInfo.entries.map((entry) => entry.trigger),
      );

      if (bubbleEl) {
        const hasOtherVisibleAttachment =
          Array.from(bubbleEl.querySelectorAll("[data-paseo-sent-quote-hidden]")).length === 0 &&
          Boolean(bubbleEl.querySelector('[data-testid="attachment-frame"]'));
        if (!hasText && !hasOtherVisibleAttachment) {
          bubbleEl.setAttribute(EMPTY_BUBBLE_ATTR, "1");
        } else {
          bubbleEl.removeAttribute(EMPTY_BUBBLE_ATTR);
        }
      }
    } else {
      removeImagesHost(native);
      bubbleEl?.removeAttribute(EMPTY_BUBBLE_ATTR);
    }

    // 2. 处理底部原生时间操作栏中的「原文 / 渲染」按钮
    syncTrailingAction(native, hasText, isRawMode);

    // 3. 处理正文 Markdown 视图
    if (!hasText || !rawEl || !rawEl.parentElement) {
      existingView?.remove();
      clearAttrAll(native, RAW_HIDDEN_ATTR);
      clearAttrAll(native, NATIVE_FOLD_ATTR);
      clearAttrAll(native, NATIVE_MASK_ATTR);
      return;
    }

    const nativeFoldBtns = findNativeFoldButtons(native);
    const nativeMasks = bubbleEl ? findNativeFadeMasks(env, bubbleEl) : [];

    if (isRawMode) {
      rawEl.removeAttribute(RAW_HIDDEN_ATTR);
      for (const btn of nativeFoldBtns) btn.removeAttribute(NATIVE_FOLD_ATTR);
      clearAttrAll(native, NATIVE_MASK_ATTR);
      if (bubbleEl) bubbleEl.setAttribute(UNCLAMP_ATTR, "1");
    } else {
      rawEl.setAttribute(RAW_HIDDEN_ATTR, "1");
      for (const w of wrappers) w.setAttribute(UNCLAMP_ATTR, "1");
      for (const btn of nativeFoldBtns) btn.setAttribute(NATIVE_FOLD_ATTR, "1");
      clearAttrAll(native, NATIVE_MASK_ATTR);
      for (const mask of nativeMasks) mask.setAttribute(NATIVE_MASK_ATTR, "1");
    }

    const view = existingView ?? env.document.createElement("div");
    if (!existingView) {
      view.setAttribute(VIEW_ATTR, "1");
      rawEl.parentElement.insertBefore(view, rawEl.nextSibling);
    } else if (view.previousSibling !== rawEl && view.parentElement === rawEl.parentElement) {
      rawEl.parentElement.insertBefore(view, rawEl.nextSibling);
    }

    const msgKey = fiberInfo?.key ?? native.closest("[data-message-id]")?.getAttribute("data-message-id") ?? null;
    if (msgKey) view.setAttribute("data-umd-key", msgKey);
    else view.removeAttribute("data-umd-key");

    const lastSource = view.getAttribute("data-umd-source");
    const needsRebuild = lastSource !== rawText || (!isRawMode && !view.querySelector(".umd-body"));

    if (needsRebuild) {
      view.setAttribute("data-umd-source", rawText);
      view.innerHTML = isRawMode ? "" : `<div class="umd-body">${renderMarkdownHtml(rawText)}</div>`;
    } else if (isRawMode) {
      view.querySelector(".umd-body")?.remove();
      view.querySelector(".umd-fold-row")?.remove();
    }

    if (!isRawMode) {
      const bodyEl = view.querySelector(".umd-body");
      if (bodyEl) {
        bodyEl.removeAttribute("data-umd-collapsed");
        const naturalHeight = bodyEl.getBoundingClientRect().height;
        const isLong = naturalHeight > COLLAPSE_TRIGGER_HEIGHT;

        let foldRow = view.querySelector(".umd-fold-row");
        if (isLong) {
          const expanded = isMessageExpanded(native, msgKey);
          if (!expanded) {
            bodyEl.setAttribute("data-umd-collapsed", "1");
          }
          if (!foldRow) {
            foldRow = env.document.createElement("div");
            foldRow.className = "umd-fold-row";
            foldRow.innerHTML = `<button type="button" class="umd-fold-btn" data-umd-fold-toggle="1"></button>`;
            view.append(foldRow);
          }
          const foldBtn = foldRow.querySelector("[data-umd-fold-toggle]");
          if (foldBtn) {
            foldBtn.innerHTML = expanded ? `<span>收起</span>${CHEVRON_UP_SVG}` : `<span>显示更多</span>${CHEVRON_DOWN_SVG}`;
          }
        } else if (foldRow) {
          foldRow.remove();
        }
      }
    }
  };

  const reconcile = () => {
    scheduled = false;
    if (disposed) return;
    ensureStyle();
    if (!prefs.enabled) {
      cleanupAll();
      return;
    }
    const activeImageHosts = new Set<DomElement>();
    const nodes = env.document.querySelectorAll(NATIVE_SELECTOR);
    for (let i = 0; i < nodes.length; i += 1) {
      syncMessage(nodes[i]!, activeImageHosts);
    }
    // 清理已从列表回收或无对应连接消息的孤儿图片节点
    const allImageHosts = env.document.querySelectorAll(`[${IMAGES_ATTR}]`);
    for (let i = 0; i < allImageHosts.length; i += 1) {
      const host = allImageHosts[i]!;
      const owner = nativeByImagesHost.get(host);
      if (!activeImageHosts.has(host) || !owner?.isConnected) {
        host.remove();
      }
    }
  };

  const schedule = () => {
    if (disposed || scheduled) return;
    scheduled = true;
    void Promise.resolve().then(reconcile);
  };

  const isOwnNode = (node: DomNode | null): boolean => {
    if (!node || node.nodeType !== 1) return false;
    const el = node as DomElement;
    return (
      el.id === STYLE_ID ||
      el.hasAttribute(VIEW_ATTR) ||
      el.hasAttribute(IMAGES_ATTR) ||
      el.hasAttribute(TRAILING_ACTION_ATTR) ||
      Boolean(el.closest(`[${VIEW_ATTR}]`)) ||
      Boolean(el.closest(`[${IMAGES_ATTR}]`)) ||
      Boolean(el.closest(`[${TRAILING_ACTION_ATTR}]`))
    );
  };

  const observer = new env.MutationObserver((records) => {
    if (disposed) return;
    for (const record of records) {
      if (record.type === "attributes") {
        const attr = record.attributeName;
        if (
          attr === BUBBLE_ATTR ||
          attr === EMPTY_BUBBLE_ATTR ||
          attr === UNCLAMP_ATTR ||
          attr === VARIANT_ATTR ||
          attr === RAW_MODE_ATTR ||
          attr === RAW_HIDDEN_ATTR ||
          attr === NATIVE_IMG_HIDDEN_ATTR ||
          attr === NATIVE_FOLD_ATTR ||
          attr === NATIVE_MASK_ATTR ||
          attr === TRAILING_ACTION_ATTR ||
          attr === TRAILING_VISIBLE_ATTR
        ) {
          continue;
        }
      }
      if (isOwnNode(record.target)) continue;
      if (record.type === "childList") {
        const allOwn =
          Array.from(record.addedNodes).every(isOwnNode) &&
          Array.from(record.removedNodes).every(isOwnNode);
        if (allOwn) continue;
      }
      schedule();
      return;
    }
  });

  const onHostAppearanceChange = () => {
    if (disposed || !prefs.enabled) return;
    if (syncHostFontSizes()) {
      schedule();
    }
  };

  const headObserver = env.document.head
    ? new env.MutationObserver((records) => {
        if (disposed || !prefs.enabled) return;
        for (const record of records) {
          if (isOwnNode(record.target)) continue;
          if (record.type === "childList") {
            const allOwn =
              Array.from(record.addedNodes).every(isOwnNode) &&
              Array.from(record.removedNodes).every(isOwnNode);
            if (allOwn) continue;
          }
          onHostAppearanceChange();
          return;
        }
      })
    : null;

  if (headObserver && env.document.head) {
    headObserver.observe(env.document.head, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  }

  const onStorage = (event: { key?: string | null }) => {
    if (event.key && event.key !== HOST_APP_SETTINGS_KEY) return;
    onHostAppearanceChange();
  };

  env.addEventListener?.("storage", onStorage);

  observer.observe(env.document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-testid", "data-message-id", "data-message-text", "data-prompt-text", "data-token-source", "src"],
  });

  const onClick = (event: DomEvent) => {
    const target = event.target;
    if (!target || target.nodeType !== 1) return;
    const el = target as DomElement;

    const extImgBtn = el.closest("[data-umd-ext-img-idx]");
    if (extImgBtn) {
      event.preventDefault();
      event.stopPropagation();
      const imgHost = extImgBtn.closest(`[${IMAGES_ATTR}]`);
      const idx = Number(extImgBtn.getAttribute("data-umd-ext-img-idx"));
      const triggers = imgHost ? externalImageTriggers.get(imgHost) : undefined;
      const nativeTrigger = Number.isInteger(idx) ? triggers?.[idx] : undefined;
      nativeTrigger?.click();
      return;
    }

    const foldBtn = el.closest("[data-umd-fold-toggle]");
    if (foldBtn) {
      event.preventDefault();
      event.stopPropagation();
      const native = foldBtn.closest(NATIVE_SELECTOR);
      const view = foldBtn.closest(`[${VIEW_ATTR}]`);
      if (!native || !view) return;
      const key = view.getAttribute("data-umd-key");
      const next = !isMessageExpanded(native, key);
      setMessageExpanded(native, key, next);
      syncMessage(native);
      return;
    }

    const toggleBtn = el.closest(`[${TRAILING_ACTION_ATTR}]`);
    if (toggleBtn) {
      event.preventDefault();
      event.stopPropagation();
      const native = toggleBtn.closest(NATIVE_SELECTOR);
      if (!native) return;
      if (native.getAttribute(RAW_MODE_ATTR) === "raw") {
        native.removeAttribute(RAW_MODE_ATTR);
      } else {
        native.setAttribute(RAW_MODE_ATTR, "raw");
      }
      syncMessage(native);
      return;
    }

    const copyCodeBtn = el.closest("[data-umd-copy-code]");
    if (copyCodeBtn) {
      event.preventDefault();
      event.stopPropagation();
      const wrap = copyCodeBtn.closest("[data-umd-code-block]");
      const codeEl = wrap?.querySelector("pre code");
      const code = codeEl?.textContent ?? "";
      if (code && env.navigator?.clipboard) {
        void env.navigator.clipboard.writeText(code).then(() => {
          if (disposed || !copyCodeBtn.isConnected) return;
          copyCodeBtn.setAttribute("data-umd-copied", "1");
          copyCodeBtn.innerHTML = CHECK_ICON_SVG;
          env.setTimeout(() => {
            if (!disposed && copyCodeBtn.isConnected) {
              copyCodeBtn.removeAttribute("data-umd-copied");
              copyCodeBtn.innerHTML = COPY_ICON_SVG;
            }
          }, 1200);
        }).catch(() => {});
      }
    }
  };

  env.document.addEventListener("click", onClick, true);
  reconcile();

  return {
    updatePreferences(next: UserMarkdownPreferences) {
      prefs = { ...next };
      schedule();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      observer.disconnect();
      headObserver?.disconnect();
      resizeObserver?.disconnect();
      env.removeEventListener?.("storage", onStorage);
      env.document.removeEventListener("click", onClick, true);
      cleanupAll();
    },
  };
}
