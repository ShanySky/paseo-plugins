import { Platform } from "react-native";
import {
  formatChatTimestamp,
  formatFullTimestamp,
  localDateKey,
  msUntilNextLocalMidnight,
  parseDateLike,
} from "../shared/format-time";
import type { ChatTimestampsPreferences } from "../shared/settings";

/**
 * 仅在 Web / Desktop 宿主环境中运行，满足 Paseo 插件跨端无 DOM lib 编译规范。
 */

export interface DomStyle {
  getPropertyValue(name: string): string;
  setProperty(name: string, value: string, priority?: string): void;
  removeProperty(name: string): void;
}

export interface DomNode {
  readonly nodeType: number;
  readonly parentElement: DomElement | null;
  readonly isConnected: boolean;
  textContent: string | null;
}

export interface DomElement extends DomNode {
  readonly tagName: string;
  readonly children: ArrayLike<DomElement>;
  readonly style: DomStyle;
  id: string;
  closest(selector: string): DomElement | null;
  matches(selector: string): boolean;
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  append(...nodes: (DomNode | string)[]): void;
  remove(): void;
}

export interface DomObserverRecord {
  readonly type: string;
  readonly target: DomNode;
  readonly attributeName: string | null;
  readonly addedNodes: ArrayLike<DomNode>;
  readonly removedNodes: ArrayLike<DomNode>;
}

export interface DomMutationObserver {
  observe(target: DomNode, options: Record<string, unknown>): void;
  disconnect(): void;
}

export interface DomEnv {
  readonly document: {
    readonly head: DomElement | null;
    readonly body: DomElement | null;
    readonly visibilityState?: string;
    getElementById(id: string): DomElement | null;
    querySelectorAll(selector: string): ArrayLike<DomElement>;
    createElement(tag: string): DomElement;
    addEventListener?(type: string, listener: () => void): void;
    removeEventListener?(type: string, listener: () => void): void;
  };
  readonly MutationObserver: new (cb: (records: DomObserverRecord[]) => void) => DomMutationObserver;
  getComputedStyle(element: DomElement): DomStyle;
  setTimeout(cb: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

export interface ChatTimestampsController {
  updatePreferences(next: ChatTimestampsPreferences): void;
  refreshNow(): void;
  dispose(): void;
}

const STYLE_ID = "paseo-chat-timestamps-style";
const TURN_FOOTER_SELECTOR = '[data-testid="turn-footer"]';
const TURN_TIMING_LABEL_SELECTOR = '[data-testid="turn-footer-timing-label"]';
const USER_MESSAGE_SELECTOR = '[data-testid="user-message"]';
const USER_TRAILING_SELECTOR = '[data-testid="user-message-trailing-row"]';
const USER_TIMESTAMP_SELECTOR = '[data-testid="user-message-timestamp"]';

const TURN_TIMING_ATTR = "data-ct-turn-timing";
const USER_TRAILING_ATTR = "data-ct-user-trailing";
const ROLE_ATTR = "data-ct-role";
const BADGE_ATTR = "data-ct-badge";
const SEP_ATTR = "data-ct-sep";

const MAX_FIBER_DEPTH = 24;

interface FiberLike {
  return?: unknown;
  memoizedProps?: unknown;
}

function isFiberLike(value: unknown): value is FiberLike {
  return typeof value === "object" && value !== null && ("return" in value || "memoizedProps" in value);
}

function walkFiberProps<T>(
  element: DomElement | null,
  matcher: (props: Record<string, unknown>) => T | null,
): T | null {
  if (!element) return null;
  const fiberKey = Object.keys(element).find((k) => k.startsWith("__reactFiber$"));
  if (!fiberKey) return null;

  let current: unknown = Reflect.get(element, fiberKey);
  const visited = new Set<unknown>();
  let depth = 0;

  while (isFiberLike(current) && !visited.has(current) && depth < MAX_FIBER_DEPTH) {
    visited.add(current);
    const props = current.memoizedProps;
    if (props && typeof props === "object" && !Array.isArray(props)) {
      const matched = matcher(props as Record<string, unknown>);
      if (matched !== null) {
        return matched;
      }
    }
    current = current.return;
    depth += 1;
  }

  return null;
}

interface TurnFooterFiberData {
  completedAt: Date | null;
  hasDuration: boolean;
}

function readTurnFooterFiber(pressable: DomElement, label: DomElement | null): TurnFooterFiberData | null {
  const matcher = (record: Record<string, unknown>): TurnFooterFiberData | null => {
    const looksLikeTurnFooter =
      "completedAt" in record &&
      ("durationMs" in record ||
        typeof record.getContent === "function" ||
        typeof record.onFork === "function" ||
        Array.isArray(record.metrics));
    if (!looksLikeTurnFooter) return null;

    const completedAt = parseDateLike(record.completedAt);
    const hasDuration = typeof record.durationMs === "number" && Number.isFinite(record.durationMs);
    return { completedAt, hasDuration };
  };

  return walkFiberProps(label, matcher) ?? walkFiberProps(pressable, matcher);
}

interface UserMessageFiberData {
  timestamp: Date | null;
  isPending: boolean;
}

function readUserMessageFiber(
  messageEl: DomElement,
  nativeTimestampEl: DomElement | null,
): UserMessageFiberData | null {
  const matcher = (record: Record<string, unknown>): UserMessageFiberData | null => {
    if (
      typeof record.serverId === "string" &&
      typeof record.agentId === "string" &&
      "timestamp" in record
    ) {
      return {
        timestamp: parseDateLike(record.timestamp),
        isPending: record.isPending === true,
      };
    }
    return null;
  };

  return walkFiberProps(messageEl, matcher) ?? walkFiberProps(nativeTimestampEl, matcher);
}

function buildStylesheet(): string {
  return `
/* Paseo Chat Timestamps 插件样式（仅作用于标记节点，卸载时完整移除） */
[${TURN_TIMING_ATTR}] {
  display: flex !important;
  flex-direction: row !important;
  align-items: center !important;
  flex-wrap: nowrap !important;
  cursor: default !important;
  gap: 0 !important;
}

[${TURN_TIMING_ATTR}] > [${ROLE_ATTR}="duration"] {
  opacity: 1 !important;
  width: auto !important;
  flex-shrink: 0 !important;
  white-space: nowrap !important;
}

[${ROLE_ATTR}="native-time"] {
  display: none !important;
}

[${TURN_TIMING_ATTR}] > [${ROLE_ATTR}="native-time-fallback"] {
  opacity: 1 !important;
  margin-left: 0 !important;
  width: auto !important;
  flex-shrink: 0 !important;
  white-space: nowrap !important;
}

[${TURN_TIMING_ATTR}] > [${ROLE_ATTR}="native-time-fallback"]::before,
[${BADGE_ATTR}="turn"][${SEP_ATTR}="1"]::before {
  content: "·";
  margin: 0 6px;
  opacity: 0.65;
  pointer-events: none;
  user-select: none;
}

[${BADGE_ATTR}="turn"] {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  white-space: nowrap;
  user-select: text;
  color: var(--colors-foreground-muted, var(--colors-muted-foreground, #736E63));
  font-size: 12px;
  line-height: 1.3;
}

${USER_TRAILING_SELECTOR}[${USER_TRAILING_ATTR}="1"] {
  opacity: 1 !important;
  pointer-events: auto !important;
}

[${BADGE_ATTR}="user"],
${USER_TIMESTAMP_SELECTOR}[${ROLE_ATTR}="user-native-fallback"] {
  order: 99 !important;
  opacity: 1 !important;
  pointer-events: auto !important;
  white-space: nowrap;
  user-select: text;
  color: var(--colors-foreground-muted, var(--colors-muted-foreground, #736E63));
  font-size: 12px;
  line-height: 1.3;
}

@media (hover: hover) {
  ${USER_MESSAGE_SELECTOR}:not(:hover):not(:focus-within)
    ${USER_TRAILING_SELECTOR}[${USER_TRAILING_ATTR}="1"]:not([data-umd-trailing-visible="1"])
    > :not([${BADGE_ATTR}="user"]):not([${ROLE_ATTR}="user-native-fallback"]) {
    opacity: 0;
    pointer-events: none;
  }
}

${USER_TRAILING_SELECTOR}[${USER_TRAILING_ATTR}="1"]
  > :not([${BADGE_ATTR}="user"]):not([${ROLE_ATTR}="user-native-fallback"]) {
  transition: opacity 120ms ease;
}
`.trim();
}

function setAttrIfChanged(el: DomElement, name: string, value: string): void {
  if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}

function removeAttrIfPresent(el: DomElement, name: string): void {
  if (el.hasAttribute(name)) {
    el.removeAttribute(name);
  }
}

function setStyleIfChanged(el: DomElement, prop: string, value: string): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  if (el.style.getPropertyValue(prop) !== trimmed) {
    el.style.setProperty(prop, trimmed);
  }
}

function mirrorTypography(env: DomEnv, source: DomElement | null, target: DomElement): void {
  if (!source) return;
  try {
    const computed = env.getComputedStyle(source);
    const props = ["color", "font-family", "font-size", "font-weight", "line-height"];
    for (const prop of props) {
      const val = computed.getPropertyValue(prop);
      if (val) {
        setStyleIfChanged(target, prop, val);
      }
    }
  } catch {
    // 忽略测试环境或脱离文档节点上的 getComputedStyle 异常
  }
}

function isOwnElement(node: DomNode | null): boolean {
  if (!node || node.nodeType !== 1) return false;
  const el = node as DomElement;
  if (el.id === STYLE_ID) return true;
  if (el.hasAttribute(BADGE_ATTR)) return true;
  return Boolean(el.closest(`[${BADGE_ATTR}]`));
}

function isOnlySelfMutation(records: DomObserverRecord[]): boolean {
  if (records.length === 0) return true;
  for (const record of records) {
    if (record.type === "attributes") {
      const attr = record.attributeName ?? "";
      if (attr.startsWith("data-ct-") || isOwnElement(record.target)) {
        continue;
      }
      return false;
    }
    if (record.type === "characterData") {
      if (isOwnElement(record.target.parentElement)) {
        continue;
      }
      return false;
    }
    if (record.type === "childList") {
      if (isOwnElement(record.target)) {
        continue;
      }
      let allOwn = true;
      for (let i = 0; i < record.addedNodes.length; i += 1) {
        if (!isOwnElement(record.addedNodes[i])) {
          allOwn = false;
          break;
        }
      }
      if (allOwn) {
        for (let i = 0; i < record.removedNodes.length; i += 1) {
          if (!isOwnElement(record.removedNodes[i])) {
            allOwn = false;
            break;
          }
        }
      }
      if (allOwn) continue;
      return false;
    }
    return false;
  }
  return true;
}

function getNativeChildren(container: DomElement): DomElement[] {
  const result: DomElement[] = [];
  for (let i = 0; i < container.children.length; i += 1) {
    const child = container.children[i];
    if (!child.hasAttribute(BADGE_ATTR)) {
      result.push(child);
    }
  }
  return result;
}

function ensureBadge(
  env: DomEnv,
  parent: DomElement,
  kind: "turn" | "user",
  text: string,
  tooltip: string,
  withSeparator: boolean,
  typographySource: DomElement | null,
): DomElement {
  let badge = parent.querySelector(`[${BADGE_ATTR}="${kind}"]`);
  if (!badge) {
    badge = env.document.createElement("span");
    badge.setAttribute(BADGE_ATTR, kind);
    parent.append(badge);
  } else if (parent.children[parent.children.length - 1] !== badge) {
    // 宿主追加子节点后保持徽章位于末尾
    parent.append(badge);
  }

  if (withSeparator) {
    setAttrIfChanged(badge, SEP_ATTR, "1");
  } else {
    removeAttrIfPresent(badge, SEP_ATTR);
  }

  if (badge.textContent !== text) {
    badge.textContent = text;
  }
  if (tooltip) {
    setAttrIfChanged(badge, "title", tooltip);
  } else {
    removeAttrIfPresent(badge, "title");
  }

  mirrorTypography(env, typographySource, badge);
  return badge;
}

function cleanupTurnFooter(footer: DomElement): void {
  const timingContainers = footer.querySelectorAll(`[${TURN_TIMING_ATTR}]`);
  for (let i = 0; i < timingContainers.length; i += 1) {
    const container = timingContainers[i];
    removeAttrIfPresent(container, TURN_TIMING_ATTR);
  }
  const roleNodes = footer.querySelectorAll(`[${ROLE_ATTR}]`);
  for (let i = 0; i < roleNodes.length; i += 1) {
    removeAttrIfPresent(roleNodes[i], ROLE_ATTR);
  }
  const badges = footer.querySelectorAll(`[${BADGE_ATTR}="turn"]`);
  for (let i = 0; i < badges.length; i += 1) {
    badges[i].remove();
  }
}

function cleanupUserMessage(messageEl: DomElement): void {
  const trailingRows = messageEl.querySelectorAll(`[${USER_TRAILING_ATTR}]`);
  for (let i = 0; i < trailingRows.length; i += 1) {
    removeAttrIfPresent(trailingRows[i], USER_TRAILING_ATTR);
  }
  const roleNodes = messageEl.querySelectorAll(`[${ROLE_ATTR}]`);
  for (let i = 0; i < roleNodes.length; i += 1) {
    removeAttrIfPresent(roleNodes[i], ROLE_ATTR);
  }
  const badges = messageEl.querySelectorAll(`[${BADGE_ATTR}="user"]`);
  for (let i = 0; i < badges.length; i += 1) {
    badges[i].remove();
  }
}

function resolveGlobalDomEnv(): DomEnv | null {
  const g = globalThis as Record<string, unknown>;
  if (!g.document || !g.MutationObserver || typeof g.getComputedStyle !== "function") {
    return null;
  }
  return g as unknown as DomEnv;
}

export function createChatTimestampsEnhancer(
  env: DomEnv,
  initialPrefs: ChatTimestampsPreferences,
  getNow: () => Date = () => new Date(),
): ChatTimestampsController {
  let prefs: ChatTimestampsPreferences = { ...initialPrefs };
  let disposed = false;
  let scheduledTimer: number | null = null;
  let midnightTimer: number | null = null;
  let lastRenderedDateKey = localDateKey(getNow());

  const ensureStyle = () => {
    if (!prefs.enabled) {
      env.document.getElementById(STYLE_ID)?.remove();
      return;
    }
    const head = env.document.head;
    if (!head) return;
    let styleEl = env.document.getElementById(STYLE_ID);
    const css = buildStylesheet();
    if (!styleEl) {
      styleEl = env.document.createElement("style");
      styleEl.id = STYLE_ID;
      styleEl.textContent = css;
      head.append(styleEl);
    } else if (styleEl.textContent !== css) {
      styleEl.textContent = css;
    }
  };

  const syncTurnFooter = (footer: DomElement, now: Date) => {
    if (!prefs.enabled || !prefs.showAssistantTimestamp) {
      cleanupTurnFooter(footer);
      return;
    }

    const timingLabel = footer.querySelector(TURN_TIMING_LABEL_SELECTOR);
    const pressable =
      footer.querySelector(`[${TURN_TIMING_ATTR}]`) ?? timingLabel?.parentElement ?? null;
    if (!pressable) return;

    const nativeChildren = getNativeChildren(pressable);
    if (nativeChildren.length === 0) return;

    const fiber = readTurnFooterFiber(pressable, timingLabel);
    const hasDuration = fiber ? fiber.hasDuration : nativeChildren.length >= 2;
    const completedAt = fiber?.completedAt ?? null;

    if (completedAt) {
      const formatted = formatChatTimestamp(completedAt, now, prefs.dateFormat);
      const tooltip = formatFullTimestamp(completedAt);
      if (!formatted) return;

      if (hasDuration) {
        setAttrIfChanged(pressable, TURN_TIMING_ATTR, "with-duration");
        setAttrIfChanged(nativeChildren[0], ROLE_ATTR, "duration");
        for (let i = 1; i < nativeChildren.length; i += 1) {
          setAttrIfChanged(nativeChildren[i], ROLE_ATTR, "native-time");
        }
        ensureBadge(env, pressable, "turn", formatted, tooltip, true, nativeChildren[0]);
      } else {
        setAttrIfChanged(pressable, TURN_TIMING_ATTR, "time-only");
        for (let i = 0; i < nativeChildren.length; i += 1) {
          setAttrIfChanged(nativeChildren[i], ROLE_ATTR, "native-time");
        }
        ensureBadge(env, pressable, "turn", formatted, tooltip, false, nativeChildren[0]);
      }
      return;
    }

    // 兜底：若未来宿主变更 Fiber 字段名导致读不到 completedAt，但存在双子节点，仍将原生时间并排常驻
    const existingBadge = pressable.querySelector(`[${BADGE_ATTR}="turn"]`);
    existingBadge?.remove();
    if (nativeChildren.length >= 2) {
      setAttrIfChanged(pressable, TURN_TIMING_ATTR, "fallback");
      setAttrIfChanged(nativeChildren[0], ROLE_ATTR, "duration");
      setAttrIfChanged(nativeChildren[1], ROLE_ATTR, "native-time-fallback");
      for (let i = 2; i < nativeChildren.length; i += 1) {
        removeAttrIfPresent(nativeChildren[i], ROLE_ATTR);
      }
    } else {
      cleanupTurnFooter(footer);
    }
  };

  const syncUserMessage = (messageEl: DomElement, now: Date) => {
    if (!prefs.enabled || !prefs.showUserTimestamp) {
      cleanupUserMessage(messageEl);
      return;
    }

    const trailingRow = messageEl.querySelector(USER_TRAILING_SELECTOR);
    if (!trailingRow) return;
    const nativeTs = trailingRow.querySelector(USER_TIMESTAMP_SELECTOR);
    if (!nativeTs) return;

    const fiber = readUserMessageFiber(messageEl, nativeTs);
    if (fiber?.isPending) {
      cleanupUserMessage(messageEl);
      return;
    }

    setAttrIfChanged(trailingRow, USER_TRAILING_ATTR, "1");

    const timestamp = fiber?.timestamp ?? null;
    if (timestamp) {
      const formatted = formatChatTimestamp(timestamp, now, prefs.dateFormat);
      const tooltip = formatFullTimestamp(timestamp);
      if (formatted) {
        setAttrIfChanged(nativeTs, ROLE_ATTR, "native-time");
        ensureBadge(env, trailingRow, "user", formatted, tooltip, false, nativeTs);
        return;
      }
    }

    // 兜底：无法读取 Fiber 时间时保持 Paseo 原生时间文本常驻右对齐
    trailingRow.querySelector(`[${BADGE_ATTR}="user"]`)?.remove();
    setAttrIfChanged(nativeTs, ROLE_ATTR, "user-native-fallback");
  };

  const syncAll = () => {
    if (disposed) return;
    const now = getNow();
    lastRenderedDateKey = localDateKey(now);

    ensureStyle();

    const footers = env.document.querySelectorAll(TURN_FOOTER_SELECTOR);
    for (let i = 0; i < footers.length; i += 1) {
      syncTurnFooter(footers[i], now);
    }

    const userMessages = env.document.querySelectorAll(USER_MESSAGE_SELECTOR);
    for (let i = 0; i < userMessages.length; i += 1) {
      syncUserMessage(userMessages[i], now);
    }
  };

  const scheduleSync = () => {
    if (disposed || scheduledTimer !== null) return;
    scheduledTimer = env.setTimeout(() => {
      scheduledTimer = null;
      syncAll();
    }, 16);
  };

  const scheduleMidnightRefresh = () => {
    if (disposed) return;
    if (midnightTimer !== null) {
      env.clearTimeout(midnightTimer);
      midnightTimer = null;
    }
    const delay = msUntilNextLocalMidnight(getNow());
    midnightTimer = env.setTimeout(() => {
      midnightTimer = null;
      if (disposed) return;
      syncAll();
      scheduleMidnightRefresh();
    }, delay);
  };

  const handleVisibilityChange = () => {
    if (disposed) return;
    if (env.document.visibilityState === "hidden") return;
    const currentKey = localDateKey(getNow());
    if (currentKey !== lastRenderedDateKey) {
      syncAll();
      scheduleMidnightRefresh();
    }
  };

  const bodyObserver = new env.MutationObserver((records) => {
    if (disposed || isOnlySelfMutation(records)) return;
    scheduleSync();
  });

  const headObserver = new env.MutationObserver((records) => {
    if (disposed || isOnlySelfMutation(records)) return;
    scheduleSync();
  });

  if (env.document.body) {
    bodyObserver.observe(env.document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-testid", "aria-label"],
    });
  }

  if (env.document.head) {
    headObserver.observe(env.document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  env.document.addEventListener?.("visibilitychange", handleVisibilityChange);

  syncAll();
  scheduleMidnightRefresh();

  return {
    updatePreferences(next) {
      if (disposed) return;
      prefs = { ...next };
      syncAll();
    },
    refreshNow() {
      if (disposed) return;
      syncAll();
      scheduleMidnightRefresh();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (scheduledTimer !== null) {
        env.clearTimeout(scheduledTimer);
        scheduledTimer = null;
      }
      if (midnightTimer !== null) {
        env.clearTimeout(midnightTimer);
        midnightTimer = null;
      }
      bodyObserver.disconnect();
      headObserver.disconnect();
      env.document.removeEventListener?.("visibilitychange", handleVisibilityChange);

      const footers = env.document.querySelectorAll(TURN_FOOTER_SELECTOR);
      for (let i = 0; i < footers.length; i += 1) {
        cleanupTurnFooter(footers[i]);
      }
      const userMessages = env.document.querySelectorAll(USER_MESSAGE_SELECTOR);
      for (let i = 0; i < userMessages.length; i += 1) {
        cleanupUserMessage(userMessages[i]);
      }
      env.document.getElementById(STYLE_ID)?.remove();
    },
  };
}

export function installChatTimestamps(
  initialPrefs: ChatTimestampsPreferences,
): ChatTimestampsController {
  if (Platform.OS !== "web") {
    return {
      updatePreferences() {},
      refreshNow() {},
      dispose() {},
    };
  }
  const env = resolveGlobalDomEnv();
  if (!env) {
    return {
      updatePreferences() {},
      refreshNow() {},
      dispose() {},
    };
  }
  return createChatTimestampsEnhancer(env, initialPrefs);
}
