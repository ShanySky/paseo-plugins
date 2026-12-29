import assert from "node:assert/strict";
import test from "node:test";
import {
  createChatTimestampsEnhancer,
  type DomElement,
  type DomEnv,
  type DomMutationObserver,
  type DomNode,
  type DomObserverRecord,
  type DomStyle,
} from "../client/web";
import { CHAT_TIMESTAMPS_DEFAULTS } from "../shared/settings";

class MockStyle implements DomStyle {
  private readonly props = new Map<string, string>();
  constructor(initial?: Record<string, string>) {
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        this.props.set(k, v);
      }
    }
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? "";
  }
  setProperty(name: string, value: string): void {
    this.props.set(name, value);
  }
  removeProperty(name: string): void {
    this.props.delete(name);
  }
}

class MockElement implements DomElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly children: MockElement[] = [];
  readonly style: MockStyle;
  readonly attrs = new Map<string, string>();
  parentElement: MockElement | null = null;
  textContent: string | null = "";
  computedStyle: MockStyle;

  constructor(tagName: string, attrs?: Record<string, string>, computed?: Record<string, string>) {
    this.tagName = tagName.toUpperCase();
    this.style = new MockStyle();
    this.computedStyle = new MockStyle(computed);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        this.attrs.set(k, v);
      }
    }
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(value: string) {
    this.attrs.set("id", value);
  }

  get isConnected(): boolean {
    let cur: MockElement | null = this;
    while (cur) {
      if (cur.tagName === "DOCUMENT_ROOT") return true;
      cur = cur.parentElement;
    }
    return false;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  append(...nodes: (DomNode | string)[]): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        this.textContent = (this.textContent ?? "") + node;
        continue;
      }
      const el = node as MockElement;
      if (el.parentElement) {
        el.remove();
      }
      el.parentElement = this;
      this.children.push(el);
    }
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) {
      this.parentElement.children.splice(idx, 1);
    }
    this.parentElement = null;
  }

  matches(selector: string): boolean {
    return selector
      .split(",")
      .map((part) => part.trim())
      .some((single) => {
        const attrMatches = [...single.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)];
        if (attrMatches.length === 0) return false;
        return attrMatches.every(([, key, expected]) => {
          if (expected === undefined) return this.hasAttribute(key);
          return this.getAttribute(key) === expected;
        });
      });
  }

  closest(selector: string): DomElement | null {
    let cur: MockElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function createMockEnv() {
  const root = new MockElement("DOCUMENT_ROOT");
  const head = new MockElement("head");
  const body = new MockElement("body");
  root.append(head, body);

  const observers: Array<{
    cb: (records: DomObserverRecord[]) => void;
    disconnected: boolean;
  }> = [];
  const timers = new Map<number, { cb: () => void; ms: number }>();
  let nextTimerId = 1;
  const listeners = new Map<string, Set<() => void>>();

  let visibilityState = "visible";

  class MockMutationObserver implements DomMutationObserver {
    private readonly entry: { cb: (records: DomObserverRecord[]) => void; disconnected: boolean };
    constructor(cb: (records: DomObserverRecord[]) => void) {
      this.entry = { cb, disconnected: false };
      observers.push(this.entry);
    }
    observe(): void {}
    disconnect(): void {
      this.entry.disconnected = true;
    }
  }

  const env: DomEnv = {
    document: {
      head,
      body,
      get visibilityState() {
        return visibilityState;
      },
      getElementById(id: string) {
        const all = root.querySelectorAll(`[id="${id}"]`);
        return all[0] ?? null;
      },
      querySelectorAll(selector: string) {
        return body.querySelectorAll(selector);
      },
      createElement(tag: string) {
        return new MockElement(tag);
      },
      addEventListener(type: string, listener: () => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        listeners.get(type)?.delete(listener);
      },
    },
    MutationObserver: MockMutationObserver,
    getComputedStyle(element: DomElement) {
      return (element as MockElement).computedStyle;
    },
    setTimeout(cb: () => void, ms: number) {
      const id = nextTimerId++;
      timers.set(id, { cb, ms });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  };

  return {
    env,
    head,
    body,
    observers,
    timers,
    setVisibility(next: string) {
      visibilityState = next;
    },
    emitVisibilityChange() {
      for (const fn of listeners.get("visibilitychange") ?? []) {
        fn();
      }
    },
    flushShortTimers() {
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.ms <= 100) {
          timers.delete(id);
          entry.cb();
        }
      }
    },
    triggerBodyMutation(records: DomObserverRecord[]) {
      const first = observers[0];
      if (first && !first.disconnected) {
        first.cb(records);
      }
    },
  };
}

function attachFiber(el: MockElement, props: Record<string, unknown>) {
  Reflect.set(el, "__reactFiber$test", {
    memoizedProps: {},
    return: {
      memoizedProps: props,
      return: null,
    },
  });
}

function createTurnFooter(opts: {
  durationText?: string;
  nativeTimeText: string;
  completedAt?: Date;
  durationMs?: number;
  withFiber?: boolean;
}) {
  const footer = new MockElement("div", { "data-testid": "turn-footer" });
  const pressable = new MockElement("div", { role: "button" });
  const labelStyle = {
    color: "rgb(115, 110, 99)",
    "font-size": "12px",
    "font-family": "system-ui",
    "line-height": "16px",
  };

  if (opts.durationText) {
    const durationEl = new MockElement("span", { "data-testid": "turn-footer-timing-label" }, labelStyle);
    durationEl.textContent = opts.durationText;
    const nativeTimeEl = new MockElement("span", { "aria-hidden": "true" }, labelStyle);
    nativeTimeEl.textContent = opts.nativeTimeText;
    pressable.append(durationEl, nativeTimeEl);
  } else {
    const nativeTimeEl = new MockElement("span", { "data-testid": "turn-footer-timing-label" }, labelStyle);
    nativeTimeEl.textContent = opts.nativeTimeText;
    pressable.append(nativeTimeEl);
  }

  footer.append(pressable);

  if (opts.withFiber !== false) {
    attachFiber(pressable, {
      completedAt: opts.completedAt,
      durationMs: opts.durationMs,
      getContent: () => "reply",
    });
  }

  return { footer, pressable };
}

function createUserMessage(opts: {
  nativeTimeText: string;
  timestamp?: Date;
  isPending?: boolean;
  withFiber?: boolean;
}) {
  const msg = new MockElement("div", { "data-testid": "user-message" });
  const trailing = new MockElement("div", { "data-testid": "user-message-trailing-row" });
  const ts = new MockElement(
    "span",
    { "data-testid": "user-message-timestamp" },
    { color: "rgb(115, 110, 99)", "font-size": "12px" },
  );
  ts.textContent = opts.nativeTimeText;
  const copyBtn = new MockElement("button");
  trailing.append(ts, copyBtn);
  msg.append(trailing);

  if (opts.withFiber !== false) {
    attachFiber(msg, {
      serverId: "srv-1",
      agentId: "agent-1",
      timestamp: opts.timestamp,
      isPending: opts.isPending ?? false,
    });
  }

  return { msg, trailing, ts };
}

test("AI 回复底栏（有耗时 / 无耗时）与用户消息时间常驻渲染、镜像字体与完整提示", () => {
  const mock = createMockEnv();
  const now = new Date(2026, 11, 29, 19, 5, 0);

  const turnWithDuration = createTurnFooter({
    durationText: "工作了 18s",
    nativeTimeText: "星期一 18:54",
    completedAt: new Date(2026, 11, 28, 18, 54, 12),
    durationMs: 18_000,
  });
  const turnTimeOnly = createTurnFooter({
    nativeTimeText: "2026年12月19日, 09:30",
    completedAt: new Date(2026, 11, 19, 9, 30, 5),
  });
  const userOld = createUserMessage({
    nativeTimeText: "2025年12月19日, 08:00",
    timestamp: new Date(2025, 11, 19, 8, 0, 9),
  });
  const userPending = createUserMessage({
    nativeTimeText: "19:05",
    timestamp: new Date(2026, 11, 29, 19, 5, 0),
    isPending: true,
  });

  mock.body.append(turnWithDuration.footer, turnTimeOnly.footer, userOld.msg, userPending.msg);

  const controller = createChatTimestampsEnhancer(mock.env, CHAT_TIMESTAMPS_DEFAULTS, () => now);

  // 样式表已注入
  assert.ok(mock.head.querySelector('[id="paseo-chat-timestamps-style"]'));

  // 1. 有耗时的 AI 回复：保留耗时，隐藏原生重复时间，并排显示带分隔符的自定义时间
  assert.equal(turnWithDuration.pressable.getAttribute("data-ct-turn-timing"), "with-duration");
  assert.equal(turnWithDuration.pressable.children[0].getAttribute("data-ct-role"), "duration");
  assert.equal(turnWithDuration.pressable.children[1].getAttribute("data-ct-role"), "native-time");
  const turnBadge = turnWithDuration.pressable.querySelector('[data-ct-badge="turn"]');
  assert.ok(turnBadge);
  assert.equal(turnBadge.textContent, "昨天 18:54");
  assert.equal(turnBadge.getAttribute("data-ct-sep"), "1");
  assert.equal(turnBadge.getAttribute("title"), "2026-12-28 周一 18:54:12");
  assert.equal(turnBadge.style.getPropertyValue("color"), "rgb(115, 110, 99)");
  assert.equal(turnBadge.style.getPropertyValue("font-size"), "12px");

  // 2. 无耗时的 AI 回复：无前置分隔符，今年更早省去今年年份
  assert.equal(turnTimeOnly.pressable.getAttribute("data-ct-turn-timing"), "time-only");
  const timeOnlyBadge = turnTimeOnly.pressable.querySelector('[data-ct-badge="turn"]');
  assert.ok(timeOnlyBadge);
  assert.equal(timeOnlyBadge.textContent, "12月19日 09:30");
  assert.equal(timeOnlyBadge.getAttribute("data-ct-sep"), null);

  // 3. 用户消息：常驻行标记生效、跨年完整显示、悬浮精确提示
  assert.equal(userOld.trailing.getAttribute("data-ct-user-trailing"), "1");
  assert.equal(userOld.ts.getAttribute("data-ct-role"), "native-time");
  const userBadge = userOld.trailing.querySelector('[data-ct-badge="user"]');
  assert.ok(userBadge);
  assert.equal(userBadge.textContent, "2025年12月19日 08:00");
  assert.equal(userBadge.getAttribute("title"), "2025-12-19 周五 08:00:09");

  // 4. 发送中的用户消息保持静默不强行常驻
  assert.equal(userPending.trailing.getAttribute("data-ct-user-trailing"), null);
  assert.equal(userPending.trailing.querySelector('[data-ct-badge="user"]'), null);

  // 切换紧凑格式即时刷新
  controller.updatePreferences({ ...CHAT_TIMESTAMPS_DEFAULTS, dateFormat: "compact" });
  assert.equal(timeOnlyBadge.textContent, "12-19 09:30");
  assert.equal(userBadge.textContent, "2025-12-19 08:00");

  // 单独关闭用户消息开关仅清理用户消息，保留 AI 底栏
  controller.updatePreferences({ ...CHAT_TIMESTAMPS_DEFAULTS, showUserTimestamp: false });
  assert.equal(userOld.trailing.getAttribute("data-ct-user-trailing"), null);
  assert.equal(userOld.trailing.querySelector('[data-ct-badge="user"]'), null);
  assert.ok(turnWithDuration.pressable.querySelector('[data-ct-badge="turn"]'));

  // 卸载彻底清理所有节点、属性、样式与监听
  controller.dispose();
  assert.equal(mock.head.querySelector('[id="paseo-chat-timestamps-style"]'), null);
  assert.equal(turnWithDuration.pressable.getAttribute("data-ct-turn-timing"), null);
  assert.equal(turnWithDuration.pressable.querySelector('[data-ct-badge="turn"]'), null);
  assert.equal(turnWithDuration.pressable.children[0].getAttribute("data-ct-role"), null);
  assert.ok(mock.observers.every((obs) => obs.disconnected));
  assert.equal(mock.timers.size, 0);
});

test("Fiber 不可用时优雅降级并保留原生时间常驻可见", () => {
  const mock = createMockEnv();
  const now = new Date(2026, 11, 29, 19, 5, 0);

  const turnFallback = createTurnFooter({
    durationText: "工作了 8s",
    nativeTimeText: "18:54",
    withFiber: false,
  });
  const userFallback = createUserMessage({
    nativeTimeText: "18:50",
    withFiber: false,
  });
  mock.body.append(turnFallback.footer, userFallback.msg);

  const controller = createChatTimestampsEnhancer(mock.env, CHAT_TIMESTAMPS_DEFAULTS, () => now);

  assert.equal(turnFallback.pressable.getAttribute("data-ct-turn-timing"), "fallback");
  assert.equal(turnFallback.pressable.children[0].getAttribute("data-ct-role"), "duration");
  assert.equal(turnFallback.pressable.children[1].getAttribute("data-ct-role"), "native-time-fallback");
  assert.equal(turnFallback.pressable.querySelector('[data-ct-badge="turn"]'), null);

  assert.equal(userFallback.trailing.getAttribute("data-ct-user-trailing"), "1");
  assert.equal(userFallback.ts.getAttribute("data-ct-role"), "user-native-fallback");
  assert.equal(userFallback.trailing.querySelector('[data-ct-badge="user"]'), null);

  controller.dispose();
});

test("跨午夜唤醒（visibilitychange）自动将「今天」刷新为「昨天」", () => {
  const mock = createMockEnv();
  let currentNow = new Date(2026, 11, 29, 23, 55, 0);

  const turn = createTurnFooter({
    durationText: "工作了 5s",
    nativeTimeText: "23:50",
    completedAt: new Date(2026, 11, 29, 23, 50, 0),
    durationMs: 5_000,
  });
  mock.body.append(turn.footer);

  const controller = createChatTimestampsEnhancer(mock.env, CHAT_TIMESTAMPS_DEFAULTS, () => currentNow);
  const badge = turn.pressable.querySelector('[data-ct-badge="turn"]');
  assert.equal(badge?.textContent, "23:50");

  // 模拟次日唤醒页面
  currentNow = new Date(2026, 11, 30, 8, 10, 0);
  mock.setVisibility("visible");
  mock.emitVisibilityChange();

  assert.equal(badge?.textContent, "昨天 23:50");
  controller.dispose();
});

test("自身属性变更不触发多余的重算循环", () => {
  const mock = createMockEnv();
  const now = new Date(2026, 11, 29, 19, 5, 0);
  const turn = createTurnFooter({
    durationText: "工作了 3s",
    nativeTimeText: "19:00",
    completedAt: new Date(2026, 11, 29, 19, 0, 0),
    durationMs: 3_000,
  });
  mock.body.append(turn.footer);

  const controller = createChatTimestampsEnhancer(mock.env, CHAT_TIMESTAMPS_DEFAULTS, () => now);
  const timerCountBefore = mock.timers.size;

  mock.triggerBodyMutation([
    {
      type: "attributes",
      target: turn.pressable,
      attributeName: "data-ct-turn-timing",
      addedNodes: [],
      removedNodes: [],
    },
  ]);

  assert.equal(mock.timers.size, timerCountBefore);
  controller.dispose();
});
