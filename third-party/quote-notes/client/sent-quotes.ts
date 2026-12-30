import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { ANNOTATION_ICON, annotationPalette } from "./annotation-visuals";
import { splitSentAnnotation, summarizeInlineText } from "./format";
import { discoverSentNative, type SentNative } from "./sent-native";
import { quotePluginIdSchema } from "./quote-identity";
import { currentHostId, type InstallationOwner } from "./host-draft-bridge";

const NATIVE = '[data-testid="user-message"]';
const OWNED = "data-paseo-sent-quotes";
const HIDDEN = "data-paseo-sent-quote-hidden";
const propsSchema = z.object({ serverId: z.string().min(1), agentId: z.string().min(1), messageId: z.string().min(1).optional(),
  message: z.string(), images: z.array(z.unknown()).default([]), attachments: z.array(z.unknown()).default([]), isPending: z.boolean().default(false) });
const quoteSchema = z.object({ type: z.literal("text"), mimeType: z.literal("text/plain"), text: z.string(),
  externalResource: z.object({ provider: quotePluginIdSchema, resourceType: z.literal("quote"), id: z.string().uuid(),
    identifier: z.string(), title: z.string(), providerLabel: z.string() }) }).refine((item) => item.externalResource.identifier === `quote-${item.externalResource.id}`);
const fiberSchema = z.object({ tag: z.number().int(), child: z.unknown(), sibling: z.unknown(), return: z.unknown(),
  stateNode: z.unknown(), elementType: z.unknown(), memoizedProps: z.unknown(), memoizedState: z.unknown() });
type Fiber = z.infer<typeof fiberSchema>;
function isFiber(value: unknown): value is Fiber {
  return typeof value === "object" && value !== null &&
    ["child", "sibling", "return", "stateNode", "elementType", "memoizedProps", "memoizedState"].every((key) => key in value) && fiberSchema.safeParse(value).success;
}
type Root = { current: unknown };
type Quote = Readonly<{ id: string; title: string; text: string }>;
type SentRowIdentity = Readonly<{ kind: "provisional"; localId: string }> | Readonly<{ kind: "canonical"; messageId: string }>;
type SentRow = Readonly<{ serverId: string; agentId: string; row: HTMLElement; localId: string; identity: SentRowIdentity; pending: boolean; native: HTMLElement; slot: HTMLElement; labelText: HTMLElement;
  quotes: readonly Quote[]; frames: readonly HTMLElement[]; rootOnly: boolean; content: string; root: Root; current: unknown }>;
type Override = Readonly<{ element: HTMLElement; value: string; priority: string; token: string }>;
type Decoration = { row: SentRow; element: HTMLDivElement; popup: HTMLDivElement; button: HTMLButtonElement; panel: HTMLDivElement;
  expanded: boolean; mode: "closed" | "hover" | "pinned"; closeTimer: number; overrides: readonly Override[]; close(): void };
type TimelineDecoration = {
  host: HTMLElement;
  anchor: HTMLElement;
  element: HTMLDivElement;
  popup: HTMLDivElement;
  button: HTMLButtonElement;
  panel: HTMLDivElement;
  expanded: boolean;
  mode: "closed" | "hover" | "pinned";
  closeTimer: number;
  signature: string;
  close(): void;
};
type AgentTimelineFeed = {
  quotesById: Map<string, readonly Quote[]>;
  stop: () => void;
  timer: number | null;
  inFlight: boolean;
  dirty: boolean;
  seq: number;
};

const CSS = `
:host{font:12.5px/1.45 var(--quote-font,system-ui,sans-serif);color:var(--quote-fg)}*{box-sizing:border-box}
button{font:inherit;color:inherit;cursor:pointer}
.chip{display:inline-flex;align-items:center;gap:12px;max-width:min(280px,100%);padding:8px 12px;border:1px solid var(--quote-border);border-radius:14px;background:var(--quote-card-bg,var(--quote-chip));color:var(--quote-fg);text-align:left;transition:background-color 120ms ease}
.chip:hover{background:var(--quote-card-hover,var(--quote-hover))}
button:focus-visible{outline:2px solid var(--quote-muted);outline-offset:2px}
.chip-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.chip-head{display:flex;align-items:center;gap:6px;min-width:0;font-size:13px;font-weight:500;line-height:1.35;color:var(--quote-fg)}
.chip-head svg{flex-shrink:0;color:var(--quote-muted)}
.chip-comment{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chip-quote{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:1.35;color:var(--quote-muted)}
.chip-more{flex-shrink:0;font-size:12.5px;font-weight:500;color:var(--quote-muted)}
.panel{position:fixed;z-index:2147483025;border:1px solid var(--quote-border);border-radius:16px;background:var(--quote-surface,var(--quote-bg));box-shadow:var(--quote-shadow,0 12px 32px #0003);overflow:auto;overscroll-behavior:contain;user-select:text;-webkit-user-select:text}
.panel[hidden]{display:none}
.entry{display:flex;align-items:flex-start;gap:10px;padding:12px 14px}
.entry+.entry{border-top:1px solid var(--quote-border)}
.entry-num{flex:0 0 auto;min-width:22px;color:var(--quote-muted);font-size:13px;line-height:1.5}
.entry-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:8px}
.field{display:flex;flex-direction:column;gap:3px;min-width:0}
.field-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.field-label{font-size:12px;color:var(--quote-muted)}
.copy{flex-shrink:0;white-space:nowrap;border:0;border-radius:5px;background:transparent;padding:2px 6px;font-size:11.5px;color:var(--quote-muted);opacity:.72}
.copy:hover{background:var(--quote-hover);opacity:1;color:var(--quote-fg)}
.quote-text,.comment-text{font:inherit;font-size:13px;line-height:1.5;color:var(--quote-fg);white-space:pre-wrap;overflow-wrap:anywhere;margin:0;user-select:text;-webkit-user-select:text}
`;

export function isTimelineRefreshRelevant(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as Record<string, unknown>;
  const inner = (record.event && typeof record.event === "object" ? record.event : record) as Record<string, unknown>;
  const eventType = typeof inner.type === "string" ? inner.type : null;
  if (!eventType) return false;
  if (eventType === "timeline") {
    const item = inner.item && typeof inner.item === "object" ? (inner.item as Record<string, unknown>) : null;
    return item?.type === "user_message";
  }
  return eventType === "turn_completed" || eventType === "replacement" || eventType === "subscription_restored";
}

export function installSentQuotes(options: { owner: InstallationOwner; paseo?: PluginClientContext["paseo"]; discover?: (signal: AbortSignal) => Promise<SentNative> }): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};
  const doc = document, view = window;
  const lifetime = new AbortController();
  const decorations = new Map<HTMLElement, Decoration>();
  const timelineDecorations = new Map<HTMLElement, TimelineDecoration>();
  const agentFeeds = new Map<string, AgentTimelineFeed>();
  const relinquished = new WeakSet<HTMLElement>();
  const isElement = (value: unknown): value is HTMLElement => value instanceof view.HTMLElement;
  let capability: SentNative | undefined;
  let discoveryFailed = false;
  let disposed = false;
  let scheduled = false;

  function rootFor(native: HTMLElement): Root | undefined {
    const keys = Object.keys(native).filter((key) => key.startsWith("__reactFiber$"));
    if (keys.length !== 1) return;
    let node: unknown = Reflect.get(native, keys[0]);
    const seen = new Set<unknown>();
    while (isFiber(node) && !seen.has(node)) {
      seen.add(node);
      if (node.tag === 3) {
        const root = node.stateNode;
        if (typeof root === "object" && root !== null && "current" in root && isFiber(root.current) && root.current.tag === 3 && root.current.stateNode === root) return root;
        return;
      }
      node = node.return;
    }
  }
  function visible(native: HTMLElement, slot: HTMLElement): boolean {
    if (!native.isConnected || slot.getClientRects().length === 0) return false;
    for (let node: HTMLElement | null = native; node; node = node.parentElement) {
      const style = view.getComputedStyle(node);
      const hiddenByUs = decorations.get(native)?.overrides.some((entry) => entry.element === node && ownsOverride(entry));
      if (node.hidden || node.getAttribute("aria-hidden") === "true" || style.visibility === "hidden" || style.visibility === "collapse" ||
          (style.display === "none" && !hiddenByUs)) return false;
    }
    return true;
  }
  type Committed = Readonly<{ current: unknown; rows: ReadonlyMap<HTMLElement, Fiber> }>;
  function committedRows(root: Root): Committed | undefined {
    if (!capability) return;
    const current = root.current;
    const targets = new Set(doc.querySelectorAll<HTMLElement>(NATIVE));
    const ancestors = new Set<HTMLElement>();
    for (const native of targets) for (let element: HTMLElement | null = native; element; element = element.parentElement) ancestors.add(element);
    const matches = new Map<Fiber, HTMLElement[]>();
    const seen = new Set<unknown>();
    const stack: { node: unknown; owner: Fiber | null; blocked: boolean }[] = [{ node: current, owner: null, blocked: false }];
    while (stack.length) {
      const entry = stack.pop()!;
      if (entry.node === null) continue;
      if (!isFiber(entry.node) || seen.has(entry.node)) return;
      const node = entry.node;
      seen.add(node);
      if (node.sibling !== null) stack.push({ ...entry, node: node.sibling });
      const blocked = entry.blocked || node.tag === 4 || ((node.tag === 22 || node.tag === 23) && node.memoizedState !== null) ||
        (node.elementType === capability.user && entry.owner !== null);
      const owner = node.elementType === capability.user ? (blocked ? null : node) : entry.owner;
      if (isElement(node.stateNode)) {
        if (targets.has(node.stateNode)) {
          if (owner && !blocked) { const nodes = matches.get(owner) ?? []; nodes.push(node.stateNode); matches.set(owner, nodes); }
          continue;
        }
        if (!ancestors.has(node.stateNode)) continue;
      }
      if (node.child !== null) stack.push({ node: node.child, owner, blocked });
    }
    if (root.current !== current) return;
    const rows = new Map<HTMLElement, Fiber>();
    const ambiguous = new Set<HTMLElement>();
    for (const [owner, nodes] of matches) if (nodes.length === 1) {
      const native = nodes[0];
      if (rows.has(native)) ambiguous.add(native);
      rows.set(native, owner);
    }
    for (const native of ambiguous) rows.delete(native);
    return { current, rows };
  }
  function readRow(native: HTMLElement, commits?: Map<Root, Committed | undefined>): SentRow | undefined {
    if (!capability) return;
    const slot = native.parentElement;
    const row = slot?.matches("[data-message-id]") ? slot : slot?.parentElement;
    if (relinquished.has(native) || !slot || !row?.matches("[data-message-id]") || row.querySelectorAll(NATIVE).length !== 1 || !visible(native, slot)) return;
    const style = view.getComputedStyle(slot), nativeStyle = view.getComputedStyle(native);
    if (style.display !== "flex" || style.flexDirection !== "column" ||
        !["", "0"].includes(nativeStyle.order) || !["", "static", "relative"].includes(nativeStyle.position)) return;
    const root = rootFor(native);
    if (!root) return;
    let committed = commits?.get(root);
    if (!commits?.has(root)) { committed = committedRows(root); commits?.set(root, committed); }
    if (!committed || root.current !== committed.current) return;
    const current = committed.current, owner = committed.rows.get(native);
    if (!owner) return;
    const parsed = propsSchema.safeParse(owner.memoizedProps);
    if (!parsed.success || parsed.data.serverId !== options.owner.hostId || native.getAttribute("aria-busy") !== String(parsed.data.isPending)) return;
    const props = parsed.data;
    const localId = row.getAttribute("data-message-id");
    if (!localId?.trim() || (row.hasAttribute("data-history-row-id") && row.getAttribute("data-history-row-id") !== localId)) return;
    let identity: SentRowIdentity;
    if (props.messageId !== undefined) identity = { kind: "canonical", messageId: props.messageId };
    else if (props.isPending) identity = { kind: "provisional", localId };
    else return;
    const quotes = props.attachments.flatMap((attachment, index) => {
      const value = quoteSchema.safeParse(attachment);
      return value.success ? [{ index, ...value.data.externalResource, text: value.data.text }] : [];
    });
    if (!quotes.length || new Set(quotes.map((quote) => quote.id)).size !== quotes.length) return;
    if (capability.kind === "compact") {
      const compactHosts: HTMLElement[] = [];
      const visibleQuoteChips = new Map<string, HTMLElement[]>();
      const expectedQuoteChipByKey = new Map<string, string>(
        quotes.map((quote) => [`text:${quote.index}`, quote.identifier]),
      );
      const compactStack: { node: unknown; inCompact: boolean; chipKey: string | null }[] = [
        { node: owner.child, inCompact: false, chipKey: null },
      ];
      const descendants = new Set<unknown>();
      while (compactStack.length) {
        const entry = compactStack.pop()!;
        if (entry.node === null) continue;
        if (!isFiber(entry.node) || descendants.has(entry.node)) return;
        const node = entry.node;
        descendants.add(node);
        if (node.sibling !== null) compactStack.push({ ...entry, node: node.sibling });
        if (node.tag === 4) continue;
        if ((node.tag === 22 || node.tag === 23) && node.memoizedState !== null) continue;
        const inCompact = entry.inCompact || node.elementType === capability.compact;
        let chipKey = entry.chipKey;
        if (inCompact && capability.chip && node.elementType === capability.chip) {
          const chipProps = z.object({
            hidden: z.boolean().optional(),
            entry: z.object({ key: z.string(), type: z.string().optional() }).passthrough(),
          }).safeParse(node.memoizedProps);
          if (chipProps.success && chipProps.data.hidden === true) continue;
          if (chipProps.success && chipProps.data.hidden !== true) {
            const expectedIdentifier = expectedQuoteChipByKey.get(chipProps.data.entry.key);
            if (expectedIdentifier && chipProps.data.entry.type === expectedIdentifier) {
              chipKey = chipProps.data.entry.key;
            }
          }
        }
        if (inCompact && isElement(node.stateNode)) {
          if (chipKey) {
            const list = visibleQuoteChips.get(chipKey) ?? [];
            list.push(node.stateNode);
            visibleQuoteChips.set(chipKey, list);
            continue;
          }
          if (compactHosts.every((host) => !host.contains(node.stateNode as HTMLElement))) {
            compactHosts.push(node.stateNode);
          }
          // Continue descending inside compact hosts when mixed attachments may contain visible quote chips.
          if (props.images.length > 0 || quotes.length !== props.attachments.length) {
            if (node.child !== null) compactStack.push({ node: node.child, inCompact, chipKey });
          }
          continue;
        }
        if (node.child !== null) compactStack.push({ node: node.child, inCompact, chipKey });
      }
      if (!compactHosts.length || compactHosts.some((host) => !native.contains(host) || relinquished.has(host))) return;
      const quoteOnlyAttachments = props.images.length === 0 && quotes.length === props.attachments.length;
      const messageTextSelector = "[data-message-text],[data-prompt-text]";
      const protectedContentSelector = `${messageTextSelector},img,video,audio,canvas,[data-testid="user-message-trailing-row"],[data-testid="user-message-timestamp"]`;
      const hasMessageText = Boolean(props.message.trim());
      let hideTargets: HTMLElement[] = [];
      if (quoteOnlyAttachments) {
        const seenTargets = new Set<HTMLElement>();
        for (const host of compactHosts) {
          let target = host;
          let parent = target.parentElement;
          while (
            parent &&
            parent !== native &&
            native.contains(parent) &&
            parent.children.length === 1 &&
            !parent.querySelector(protectedContentSelector) &&
            !relinquished.has(parent)
          ) {
            target = parent;
            // Only climb past the single attachment wrapper into the enclosing empty bubble when there is no message text.
            if (hasMessageText) break;
            parent = target.parentElement;
          }
          if (!seenTargets.has(target)) {
            seenTargets.add(target);
            hideTargets.push(target);
          }
        }
      } else if (capability.chip) {
        const matchedChips: HTMLElement[] = [];
        let allMatchedUniquely = true;
        for (const key of expectedQuoteChipByKey.keys()) {
          const nodes = visibleQuoteChips.get(key) ?? [];
          if (nodes.length !== 1 || !native.contains(nodes[0]!) || relinquished.has(nodes[0]!)) {
            allMatchedUniquely = false;
            break;
          }
          matchedChips.push(nodes[0]!);
        }
        if (allMatchedUniquely && matchedChips.length === expectedQuoteChipByKey.size) {
          hideTargets = matchedChips;
        }
      }
      const rootOnly = !hasMessageText && quoteOnlyAttachments &&
        !native.querySelector(`a[href],img,video,audio,canvas,${messageTextSelector},[data-testid="user-message-trailing-row"]`);
      const labelText = native.querySelector<HTMLElement>(messageTextSelector) ?? compactHosts[0]!;
      if (root.current !== current) return;
      return {
        serverId: props.serverId,
        agentId: props.agentId,
        row,
        localId,
        identity,
        pending: props.isPending,
        native,
        slot,
        root,
        current,
        labelText,
        quotes: quotes.map(({ id, title, text }) => ({ id, title, text })),
        frames: hideTargets,
        rootOnly,
        content: JSON.stringify([props.serverId, props.agentId, props.message, props.images, props.attachments, rootOnly, hideTargets.length]),
      };
    }

    type Label = { title: string; subtitle: string; titleHosts: HTMLElement[] };
    type Frame = { hosts: HTMLElement[]; labels: Label[] };
    const frames: Frame[] = [];
    const frameStack: { node: unknown; frame: Frame | null; label: Label | null; hostSeen: boolean }[] = [{ node: owner.child, frame: null, label: null, hostSeen: false }];
    const descendants = new Set<unknown>();
    while (frameStack.length) {
      const entry = frameStack.pop()!;
      if (entry.node === null) continue;
      if (!isFiber(entry.node) || descendants.has(entry.node)) return;
      const node = entry.node;
      descendants.add(node);
      if (node.sibling !== null) frameStack.push({ ...entry, node: node.sibling });
      if (node.tag === 4 || ((node.tag === 22 || node.tag === 23) && node.memoizedState !== null)) return;
      let frame = entry.frame, label = entry.label, hostSeen = entry.hostSeen;
      if (node.elementType === capability.frame) {
        if (frame) return;
        const value = z.object({ onPress: z.unknown().optional() }).safeParse(node.memoizedProps);
        if (!value.success) return;
        if (value.data.onPress !== undefined) continue;
        frame = { hosts: [], labels: [] }; label = null; hostSeen = false; frames.push(frame);
      }
      if (frame && node.elementType === capability.label) {
        const props = z.object({ title: z.string(), subtitle: z.string() }).safeParse(node.memoizedProps);
        if (!props.success) return;
        label = { ...props.data, titleHosts: [] }; frame.labels.push(label);
      }
      if (frame && isElement(node.stateNode) && !hostSeen) { frame.hosts.push(node.stateNode); hostSeen = true; }
      if (label && isElement(node.stateNode)) {
        const text = z.object({ children: z.string() }).safeParse(node.memoizedProps);
        if (text.success && text.data.children === label.title && node.stateNode.textContent === label.title) label.titleHosts.push(node.stateNode);
      }
      if (node.child !== null) frameStack.push({ node: node.child, frame, label, hostSeen });
    }
    if (frames.length !== props.attachments.length || frames.some((frame) => frame.hosts.length !== 1 || frame.labels.length !== 1)) return;
    const nodes = frames.flatMap((frame) => frame.hosts);
    const tray = nodes[0]?.parentElement;
    if (!tray || !native.contains(tray) || tray.children.length !== nodes.length ||
        nodes.some((frame, index) => relinquished.has(frame) || frame.parentElement !== tray || tray.children[index] !== frame || frame.querySelector("button,[role=button],input,textarea"))) return;
    if (quotes.some((quote) => {
      const frame = frames[quote.index], label = frame.labels[0];
      return label.titleHosts.length !== 1 || !frame.hosts[0].contains(label.titleHosts[0]) || label.title !== quote.title || label.subtitle !== `${quote.providerLabel} ${quote.identifier}` ||
        !frame.hosts[0].textContent?.includes(quote.title) || !frame.hosts[0].textContent?.includes(label.subtitle);
    })) return;
    const rootOnly = !props.message.trim() && props.images.length === 0 && quotes.length === props.attachments.length &&
      !native.querySelector('button,[role="button"],input,textarea,select,a[href],img,video,audio,canvas,[data-message-text],[data-testid="user-message-trailing-row"]');
    if (root.current !== current) return;
    return { serverId: props.serverId, agentId: props.agentId, row, localId, identity, pending: props.isPending, native, slot, root, current, labelText: frames[quotes[0].index].labels[0].titleHosts[0],
      quotes: quotes.map(({ id, title, text }) => ({ id, title, text })), frames: quotes.map((quote) => nodes[quote.index]), rootOnly,
      content: JSON.stringify([props.serverId, props.agentId, props.message, props.images, props.attachments, rootOnly]) };
  }
  function sameRow(a: SentRow, b: SentRow): boolean {
    const compatible = a.identity.kind === "provisional"
      ? b.identity.kind === "canonical" || a.identity.localId === b.identity.localId
      : b.identity.kind === "canonical" && a.identity.messageId === b.identity.messageId;
    return compatible && a.serverId === b.serverId && a.agentId === b.agentId && a.row === b.row && a.localId === b.localId &&
      a.native === b.native && a.slot === b.slot && a.labelText === b.labelText && a.content === b.content && a.root === b.root &&
      a.frames.length === b.frames.length && a.frames.every((frame, index) => frame === b.frames[index]);
  }
  function ownsOverride(entry: Override): boolean {
    return entry.element.getAttribute(HIDDEN) === entry.token && entry.element.style.getPropertyValue("display") === "none" && entry.element.style.getPropertyPriority("display") === "important";
  }
  function remove(decoration: Decoration) {
    view.clearTimeout(decoration.closeTimer);
    decoration.element.remove(); decoration.popup.remove();
    for (const entry of decoration.overrides) {
      if (ownsOverride(entry)) {
        if (entry.value) entry.element.style.setProperty("display", entry.value, entry.priority);
        else entry.element.style.removeProperty("display");
      }
      if (entry.element.getAttribute(HIDDEN) === entry.token) entry.element.removeAttribute(HIDDEN);
    }
  }
  function place(decoration: Decoration) {
    if (!decoration.expanded) return;
    const pane = decoration.row.slot.closest<HTMLElement>('[data-testid^="workspace-pane-"]');
    const paneRect = pane?.getBoundingClientRect();
    const left = Math.max(8, paneRect?.left ?? 0), right = Math.min(view.innerWidth - 8, paneRect?.right ?? view.innerWidth);
    const top = Math.max(8, paneRect?.top ?? 0), bottom = Math.min(view.innerHeight - 8, paneRect?.bottom ?? view.innerHeight);
    const rect = decoration.button.getBoundingClientRect(), panel = decoration.panel;
    const width = Math.max(0, Math.min(380, right - left));
    panel.style.width = `${width}px`;
    panel.style.maxHeight = `${Math.max(0, Math.min(480, bottom - top))}px`;
    const height = panel.getBoundingClientRect().height;
    const above = rect.top - height - 8;
    const below = rect.bottom + 8;
    const preferredTop = above >= top ? above : below;
    panel.style.left = `${Math.max(left, Math.min(rect.right - width, right - width))}px`;
    panel.style.top = `${Math.max(top, Math.min(preferredTop, bottom - height))}px`;
  }
  function create(row: SentRow): Decoration {
    const element = doc.createElement("div");
    element.setAttribute(OWNED, "capsule");
    element.setAttribute("aria-busy", String(row.pending));
    element.setAttribute("contenteditable", "true"); element.setAttribute("aria-readonly", "true");
    Object.assign(element.style, { display: "flex", justifyContent: "flex-end", alignSelf: "flex-end", maxWidth: "100%", marginBottom: "6px", order: "0" });
    const shadow = element.attachShadow({ mode: "open" });
    shadow.innerHTML = `<style>${CSS}</style><button class="chip" type="button" aria-expanded="false"><span class="chip-main"><span class="chip-head">${ANNOTATION_ICON}<span class="chip-comment"></span></span><span class="chip-quote"></span></span><span class="chip-more" hidden></span></button>`;
    const button = shadow.querySelector<HTMLButtonElement>(".chip")!;
    const first = row.quotes[0]!;
    const firstParsed = splitSentAnnotation(first.text);
    const commentEl = shadow.querySelector<HTMLSpanElement>(".chip-comment")!;
    const quoteEl = shadow.querySelector<HTMLSpanElement>(".chip-quote")!;
    const moreEl = shadow.querySelector<HTMLSpanElement>(".chip-more")!;
    commentEl.textContent = firstParsed.comment ? summarizeInlineText(firstParsed.comment, 32) : (first.title || "引用注释");
    quoteEl.textContent = `“${summarizeInlineText(firstParsed.quote || first.title, 28)}”`;
    if (row.quotes.length > 1) {
      moreEl.hidden = false;
      moreEl.textContent = `+${row.quotes.length - 1}`;
    }
    button.setAttribute("aria-label", `${row.quotes.length} 条注释`);

    const popup = doc.createElement("div"); popup.setAttribute(OWNED, "popup");
    popup.setAttribute("contenteditable", "true"); popup.setAttribute("aria-readonly", "true");
    Object.assign(popup.style, { position: "fixed", top: "0", left: "0", width: "0", height: "0", zIndex: "2147483025" });
    const popupShadow = popup.attachShadow({ mode: "open" });
    popupShadow.innerHTML = `<style>${CSS}</style><div class="panel" contenteditable="false" role="region" aria-label="已发送的注释" hidden></div>`;
    const panel = popupShadow.querySelector<HTMLDivElement>(".panel")!; panel.tabIndex = -1;
    panel.setAttribute("aria-label", row.pending ? "注释" : "已发送的注释");

    for (const [index, quote] of row.quotes.entries()) {
      const parsed = splitSentAnnotation(quote.text);
      const entry = doc.createElement("section"); entry.className = "entry";
      const num = doc.createElement("div"); num.className = "entry-num"; num.textContent = `${index + 1}。`;
      const body = doc.createElement("div"); body.className = "entry-body";

      const quoteField = doc.createElement("div"); quoteField.className = "field";
      const quoteHead = doc.createElement("div"); quoteHead.className = "field-head";
      const quoteLabel = doc.createElement("span"); quoteLabel.className = "field-label"; quoteLabel.textContent = "所选文本：";
      const copy = doc.createElement("button"); copy.className = "copy"; copy.type = "button"; copy.textContent = "复制全文";
      copy.addEventListener("click", () => {
        if (!valid(decoration)) return;
        if (!view.navigator.clipboard) { copy.textContent = "请选择全文复制"; return; }
        void view.navigator.clipboard.writeText(quote.text).then(() => { if (!disposed && element.isConnected) copy.textContent = "已复制"; }).catch(() => { if (element.isConnected) copy.textContent = "复制失败"; });
      });
      const quoteText = doc.createElement("pre"); quoteText.className = "quote-text"; quoteText.textContent = parsed.quote || quote.text;
      quoteHead.append(quoteLabel, copy);
      quoteField.append(quoteHead, quoteText);
      body.append(quoteField);

      if (parsed.comment) {
        const commentField = doc.createElement("div"); commentField.className = "field";
        const commentLabel = doc.createElement("span"); commentLabel.className = "field-label"; commentLabel.textContent = "用户评论：";
        const commentText = doc.createElement("div"); commentText.className = "comment-text"; commentText.textContent = parsed.comment;
        commentField.append(commentLabel, commentText);
        body.append(commentField);
      }

      entry.append(num, body);
      panel.append(entry);
    }
    const decoration: Decoration = { row, element, popup, button, panel, expanded: false, mode: "closed", closeTimer: 0, overrides: [], close() {
      view.clearTimeout(decoration.closeTimer);
      decoration.closeTimer = 0;
      decoration.expanded = false;
      decoration.mode = "closed";
      panel.hidden = true;
      button.setAttribute("aria-expanded", "false");
    } };
    const open = (mode: "hover" | "pinned", keyboard = false) => {
      if (!valid(decoration)) { schedule(); return; }
      view.clearTimeout(decoration.closeTimer);
      decoration.closeTimer = 0;
      if (decoration.mode === "pinned" && mode === "hover") return;
      decoration.expanded = true;
      decoration.mode = mode;
      panel.hidden = false;
      button.setAttribute("aria-expanded", "true");
      place(decoration);
      if (keyboard) panel.focus({ preventScroll: true });
    };
    const scheduleHoverClose = () => {
      if (decoration.mode !== "hover") return;
      view.clearTimeout(decoration.closeTimer);
      decoration.closeTimer = view.setTimeout(() => {
        if (decoration.mode !== "hover") return;
        if (button.matches(":hover") || panel.matches(":hover")) return;
        decoration.close();
      }, 140);
    };
    const toggle = (keyboard = false) => {
      if (decoration.mode === "pinned") decoration.close();
      else open("pinned", keyboard);
    };
    button.addEventListener("pointerenter", () => open("hover"));
    button.addEventListener("pointerleave", scheduleHoverClose);
    panel.addEventListener("pointerenter", () => {
      view.clearTimeout(decoration.closeTimer);
      decoration.closeTimer = 0;
    });
    panel.addEventListener("pointerleave", scheduleHoverClose);
    button.addEventListener("click", () => toggle());
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape" && decoration.expanded) { event.preventDefault(); event.stopPropagation(); decoration.close(); button.focus(); }
      else if (event.composedPath()[0] === button && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); event.stopPropagation(); toggle(true); }
    };
    for (const host of [element, popup]) {
      host.addEventListener("beforeinput", (event) => { event.preventDefault(); event.stopPropagation(); }, true);
      host.addEventListener("keydown", onKey, true);
    }
    return decoration;
  }
  function valid(decoration: Decoration): boolean {
    const latest = readRow(decoration.row.native);
    return !!latest && latest.root.current === latest.current && sameRow(decoration.row, latest);
  }
  function placeTimeline(decoration: TimelineDecoration) {
    if (!decoration.expanded) return;
    const pane = decoration.anchor.closest<HTMLElement>('[data-testid^="workspace-pane-"]');
    const paneRect = pane?.getBoundingClientRect();
    const left = Math.max(8, paneRect?.left ?? 0), right = Math.min(view.innerWidth - 8, paneRect?.right ?? view.innerWidth);
    const top = Math.max(8, paneRect?.top ?? 0), bottom = Math.min(view.innerHeight - 8, paneRect?.bottom ?? view.innerHeight);
    const rect = decoration.button.getBoundingClientRect(), panel = decoration.panel;
    const width = Math.max(0, Math.min(380, right - left));
    panel.style.width = `${width}px`;
    panel.style.maxHeight = `${Math.max(0, Math.min(480, bottom - top))}px`;
    const height = panel.getBoundingClientRect().height;
    const above = rect.top - height - 8;
    const below = rect.bottom + 8;
    const preferredTop = above >= top ? above : below;
    panel.style.left = `${Math.max(left, Math.min(rect.right - width, right - width))}px`;
    panel.style.top = `${Math.max(top, Math.min(preferredTop, bottom - height))}px`;
  }
  function removeTimeline(decoration: TimelineDecoration) {
    view.clearTimeout(decoration.closeTimer);
    decoration.element.remove();
    decoration.popup.remove();
  }
  function createTimelineDecoration(host: HTMLElement, anchor: HTMLElement, quotes: readonly Quote[], signature: string): TimelineDecoration {
    const element = doc.createElement("div");
    element.setAttribute(OWNED, "capsule");
    element.setAttribute("contenteditable", "true");
    element.setAttribute("aria-readonly", "true");
    Object.assign(element.style, { display: "flex", justifyContent: "flex-end", alignSelf: "flex-end", width: "100%", maxWidth: "100%", marginBottom: "6px", order: "0" });
    const shadow = element.attachShadow({ mode: "open" });
    shadow.innerHTML = `<style>${CSS}</style><button class="chip" type="button" aria-expanded="false"><span class="chip-main"><span class="chip-head">${ANNOTATION_ICON}<span class="chip-comment"></span></span><span class="chip-quote"></span></span><span class="chip-more" hidden></span></button>`;
    const button = shadow.querySelector<HTMLButtonElement>(".chip")!;
    const first = quotes[0]!;
    const firstParsed = splitSentAnnotation(first.text);
    shadow.querySelector<HTMLSpanElement>(".chip-comment")!.textContent = firstParsed.comment ? summarizeInlineText(firstParsed.comment, 32) : (first.title || "引用注释");
    shadow.querySelector<HTMLSpanElement>(".chip-quote")!.textContent = `“${summarizeInlineText(firstParsed.quote || first.title, 28)}”`;
    const moreEl = shadow.querySelector<HTMLSpanElement>(".chip-more")!;
    if (quotes.length > 1) {
      moreEl.hidden = false;
      moreEl.textContent = `+${quotes.length - 1}`;
    }
    button.setAttribute("aria-label", `${quotes.length} 条注释`);

    const popup = doc.createElement("div");
    popup.setAttribute(OWNED, "popup");
    popup.setAttribute("contenteditable", "true");
    popup.setAttribute("aria-readonly", "true");
    Object.assign(popup.style, { position: "fixed", top: "0", left: "0", width: "0", height: "0", zIndex: "2147483025" });
    const popupShadow = popup.attachShadow({ mode: "open" });
    popupShadow.innerHTML = `<style>${CSS}</style><div class="panel" contenteditable="false" role="region" aria-label="已发送的注释" hidden></div>`;
    const panel = popupShadow.querySelector<HTMLDivElement>(".panel")!;
    panel.tabIndex = -1;

    for (const [index, quote] of quotes.entries()) {
      const parsed = splitSentAnnotation(quote.text);
      const entry = doc.createElement("section"); entry.className = "entry";
      const num = doc.createElement("div"); num.className = "entry-num"; num.textContent = `${index + 1}。`;
      const body = doc.createElement("div"); body.className = "entry-body";

      const quoteField = doc.createElement("div"); quoteField.className = "field";
      const quoteHead = doc.createElement("div"); quoteHead.className = "field-head";
      const quoteLabel = doc.createElement("span"); quoteLabel.className = "field-label"; quoteLabel.textContent = "所选文本：";
      const copy = doc.createElement("button"); copy.className = "copy"; copy.type = "button"; copy.textContent = "复制全文";
      copy.addEventListener("click", () => {
        if (!view.navigator.clipboard) { copy.textContent = "请选择全文复制"; return; }
        void view.navigator.clipboard.writeText(quote.text).then(() => { if (!disposed && element.isConnected) copy.textContent = "已复制"; }).catch(() => { if (element.isConnected) copy.textContent = "复制失败"; });
      });
      const quoteText = doc.createElement("pre"); quoteText.className = "quote-text"; quoteText.textContent = parsed.quote || quote.text;
      quoteHead.append(quoteLabel, copy);
      quoteField.append(quoteHead, quoteText);
      body.append(quoteField);

      if (parsed.comment) {
        const commentField = doc.createElement("div"); commentField.className = "field";
        const commentLabel = doc.createElement("span"); commentLabel.className = "field-label"; commentLabel.textContent = "用户评论：";
        const commentText = doc.createElement("div"); commentText.className = "comment-text"; commentText.textContent = parsed.comment;
        commentField.append(commentLabel, commentText);
        body.append(commentField);
      }

      entry.append(num, body);
      panel.append(entry);
    }

    const decoration: TimelineDecoration = {
      host,
      anchor,
      element,
      popup,
      button,
      panel,
      expanded: false,
      mode: "closed",
      closeTimer: 0,
      signature,
      close() {
        view.clearTimeout(decoration.closeTimer);
        decoration.closeTimer = 0;
        decoration.expanded = false;
        decoration.mode = "closed";
        panel.hidden = true;
        button.setAttribute("aria-expanded", "false");
      },
    };
    const open = (mode: "hover" | "pinned", keyboard = false) => {
      if (!decoration.anchor.isConnected) { schedule(); return; }
      view.clearTimeout(decoration.closeTimer);
      decoration.closeTimer = 0;
      if (decoration.mode === "pinned" && mode === "hover") return;
      decoration.expanded = true;
      decoration.mode = mode;
      panel.hidden = false;
      button.setAttribute("aria-expanded", "true");
      placeTimeline(decoration);
      if (keyboard) panel.focus({ preventScroll: true });
    };
    const scheduleHoverClose = () => {
      if (decoration.mode !== "hover") return;
      view.clearTimeout(decoration.closeTimer);
      decoration.closeTimer = view.setTimeout(() => {
        if (decoration.mode !== "hover") return;
        if (button.matches(":hover") || panel.matches(":hover")) return;
        decoration.close();
      }, 140);
    };
    const toggle = (keyboard = false) => {
      if (decoration.mode === "pinned") decoration.close();
      else open("pinned", keyboard);
    };
    button.addEventListener("pointerenter", () => open("hover"));
    button.addEventListener("pointerleave", scheduleHoverClose);
    panel.addEventListener("pointerenter", () => {
      view.clearTimeout(decoration.closeTimer);
      decoration.closeTimer = 0;
    });
    panel.addEventListener("pointerleave", scheduleHoverClose);
    button.addEventListener("click", () => toggle());
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape" && decoration.expanded) { event.preventDefault(); event.stopPropagation(); decoration.close(); button.focus(); }
      else if (event.composedPath()[0] === button && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); event.stopPropagation(); toggle(true); }
    };
    for (const target of [element, popup]) {
      target.addEventListener("beforeinput", (event) => { event.preventDefault(); event.stopPropagation(); }, true);
      target.addEventListener("keydown", onKey, true);
    }
    return decoration;
  }
  function ensureAgentFeed(agentId: string): AgentTimelineFeed | null {
    const paseo = options.paseo;
    if (!paseo) return null;
    const existing = agentFeeds.get(agentId);
    if (existing) return existing;
    const handle = paseo.agents.ref(agentId);
    let stopped = false;
    const feed: AgentTimelineFeed = { quotesById: new Map(), stop: () => {}, timer: null, inFlight: false, dirty: false, seq: 0 };
    const load = () => {
      feed.timer = null;
      if (stopped || disposed) return;
      if (feed.inFlight) {
        feed.dirty = true;
        return;
      }
      feed.inFlight = true;
      feed.dirty = false;
      const mySeq = ++feed.seq;
      void handle.timeline.refetch({ direction: "tail", limit: 200, projection: "projected" }).then((page) => {
        if (stopped || disposed || mySeq !== feed.seq) return;
        const next = new Map<string, readonly Quote[]>();
        for (const entry of page.entries) {
          const item = entry.item as Record<string, unknown>;
          if (item.type !== "user_message" || !Array.isArray(item.attachments)) continue;
          const quotes = item.attachments.flatMap((attachment) => {
            const parsed = quoteSchema.safeParse(attachment);
            return parsed.success ? [{ id: parsed.data.externalResource.id, title: parsed.data.externalResource.title, text: parsed.data.text }] : [];
          });
          if (!quotes.length) continue;
          if (typeof item.messageId === "string" && item.messageId) next.set(item.messageId, quotes);
          if (typeof item.clientMessageId === "string" && item.clientMessageId) next.set(item.clientMessageId, quotes);
        }
        feed.quotesById = next;
        schedule();
      }).catch(() => {}).finally(() => {
        feed.inFlight = false;
        if (!stopped && !disposed && feed.dirty && feed.timer === null) {
          feed.dirty = false;
          feed.timer = view.setTimeout(load, 1_200);
        }
      });
    };
    load();
    const unsubscribe = handle.timeline.subscribe((event?: unknown) => {
      if (stopped || disposed || !isTimelineRefreshRelevant(event)) return;
      if (feed.inFlight) {
        feed.dirty = true;
        return;
      }
      if (feed.timer === null) feed.timer = view.setTimeout(load, 1_200);
    });
    feed.stop = () => {
      stopped = true;
      feed.dirty = false;
      if (feed.timer !== null) view.clearTimeout(feed.timer);
      feed.timer = null;
      unsubscribe();
    };
    agentFeeds.set(agentId, feed);
    return feed;
  }
  function needsTimelineFallback(scroll: HTMLElement): boolean {
    if (discoveryFailed) return true;
    if (!capability) return false;
    if (scroll.querySelector(NATIVE)) return false;
    const rows = scroll.querySelectorAll<HTMLElement>("[data-history-row-id]");
    for (const row of rows) {
      if (row.getClientRects().length === 0) continue;
      if (row.querySelector('[data-testid="assistant-message"],[data-testid^="tool-"],[data-testid="reasoning-block"]')) continue;
      return true;
    }
    return false;
  }
  function reconcileTimelineFallback() {
    if (!options.paseo) return;
    const routeHost = currentHostId(view.location.href);
    if (routeHost && routeHost !== options.owner.hostId) {
      for (const [host, decoration] of timelineDecorations) { removeTimeline(decoration); timelineDecorations.delete(host); }
      for (const [agentId, feed] of agentFeeds) { feed.stop(); agentFeeds.delete(agentId); }
      return;
    }
    const activeAgents = new Set<string>();
    const activeHosts = new Set<HTMLElement>();
    for (const scroll of doc.querySelectorAll<HTMLElement>('[data-testid="agent-chat-scroll"]')) {
      if (scroll.getClientRects().length === 0) continue;
      if (!needsTimelineFallback(scroll)) continue;
      const pane = scroll.closest<HTMLElement>('[data-testid^="workspace-pane-"]');
      if (!pane) continue;
      const tabs = Array.from(pane.querySelectorAll<HTMLElement>('[data-testid^="workspace-tab-agent_"][aria-selected="true"]'))
        .filter((node) => node.getClientRects().length > 0);
      if (tabs.length !== 1) continue;
      const agentId = tabs[0]!.getAttribute("data-testid")?.slice("workspace-tab-agent_".length);
      if (!agentId) continue;
      activeAgents.add(agentId);
      const feed = ensureAgentFeed(agentId);
      if (!feed || feed.quotesById.size === 0) continue;

      const handledIds = new Set<string>();
      for (const dec of decorations.values()) {
        if (!scroll.contains(dec.row.row)) continue;
        if (dec.row.identity.kind === "canonical") handledIds.add(dec.row.identity.messageId);
        handledIds.add(dec.row.localId);
        const histId = dec.row.row.getAttribute("data-history-row-id");
        if (histId) handledIds.add(histId);
      }

      const candidates = Array.from(scroll.querySelectorAll<HTMLElement>("[data-history-row-id],[data-message-id]"));
      for (const candidate of candidates) {
        if (candidate.getClientRects().length === 0) continue;
        const rowId = candidate.getAttribute("data-history-row-id") || candidate.getAttribute("data-message-id");
        if (!rowId || handledIds.has(rowId)) continue;
        const quotes = feed.quotesById.get(rowId);
        if (!quotes?.length) continue;
        // Skip rows already handled by native UserMessage path or nested inside another matching host.
        const nativeInRow = candidate.querySelector<HTMLElement>(NATIVE);
        if (nativeInRow && decorations.has(nativeInRow)) { handledIds.add(rowId); continue; }
        if (candidate.querySelector(`[data-history-row-id="${CSS_ESCAPE(rowId)}"]`)) continue;
        const parent = candidate.parentElement;
        if (!parent) continue;
        handledIds.add(rowId);

        const signature = JSON.stringify([rowId, quotes]);
        const existing = timelineDecorations.get(candidate);
        if (existing && (existing.signature !== signature || existing.element.parentElement !== parent || existing.element.nextSibling !== candidate)) {
          removeTimeline(existing);
          timelineDecorations.delete(candidate);
        }
        let currentDec = timelineDecorations.get(candidate);
        const paletteAnchor = candidate.querySelector<HTMLElement>("[data-message-text],[data-prompt-text],span,p") ?? candidate;
        if (!currentDec) {
          currentDec = createTimelineDecoration(candidate, candidate, quotes, signature);
          annotationPalette(currentDec.element, paletteAnchor, scroll);
          annotationPalette(currentDec.popup, paletteAnchor, scroll);
          parent.insertBefore(currentDec.element, candidate);
          doc.body.append(currentDec.popup);
          timelineDecorations.set(candidate, currentDec);
        } else {
          annotationPalette(currentDec.element, paletteAnchor, scroll);
          annotationPalette(currentDec.popup, paletteAnchor, scroll);
        }
        placeTimeline(currentDec);
        activeHosts.add(candidate);
      }
    }
    for (const [host, decoration] of timelineDecorations) {
      if (!activeHosts.has(host)) { removeTimeline(decoration); timelineDecorations.delete(host); }
    }
    for (const [agentId, feed] of agentFeeds) {
      if (!activeAgents.has(agentId)) { feed.stop(); agentFeeds.delete(agentId); }
    }
  }
  function CSS_ESCAPE(value: string): string {
    return value.replace(/["\\]/g, "\\$&");
  }
  function reconcile() {
    scheduled = false;
    if (disposed) return;
    if (capability) {
      const active = new Set<HTMLElement>();
      const commits = new Map<Root, Committed | undefined>();
      for (const native of doc.querySelectorAll<HTMLElement>(NATIVE)) {
        const previous = decorations.get(native);
        for (const entry of previous?.overrides ?? []) if (!ownsOverride(entry)) relinquished.add(entry.element);
        const row = readRow(native, commits);
        let decoration = decorations.get(native);
        if (!row) continue;
        if (decoration && (!sameRow(decoration.row, row) || decoration.element.parentElement !== row.slot || decoration.element.nextSibling !== native ||
            decoration.overrides.some((entry) => !ownsOverride(entry)))) {
          remove(decoration); decorations.delete(native); decoration = undefined;
        }
        if (!decoration) {
          const latest = readRow(native, commits);
          if (!latest || !sameRow(row, latest) || latest.root.current !== latest.current) continue;
          decoration = create(latest);
          annotationPalette(decoration.element, row.labelText, row.slot); annotationPalette(decoration.popup, row.labelText, row.slot);
          const confirmed = readRow(native, commits);
          if (!confirmed || !sameRow(latest, confirmed) || confirmed.root.current !== confirmed.current) continue;
          decoration.overrides = [...(row.rootOnly ? [native] : []), ...row.frames].map((element) => ({ element, value: element.style.getPropertyValue("display"), priority: element.style.getPropertyPriority("display"), token: crypto.randomUUID() }));
          decorations.set(native, decoration);
          row.slot.insertBefore(decoration.element, native); doc.body.append(decoration.popup);
          for (const override of decoration.overrides) {
            override.element.setAttribute(HIDDEN, override.token); override.element.style.setProperty("display", "none", "important");
          }
        } else {
          decoration.row = row;
          decoration.element.setAttribute("aria-busy", String(row.pending));
          decoration.panel.setAttribute("aria-label", row.pending ? "注释" : "已发送的注释");
          annotationPalette(decoration.element, row.labelText, row.slot); annotationPalette(decoration.popup, row.labelText, row.slot);
        }
        place(decoration); active.add(native);
      }
      for (const [native, decoration] of decorations) if (!active.has(native)) { remove(decoration); decorations.delete(native); }
    }
    reconcileTimelineFallback();
  }
  function schedule() {
    if (disposed || scheduled) return;
    scheduled = true; queueMicrotask(reconcile);
  }
  const owned = (node: Node) => isElement(node) && (node.hasAttribute(OWNED) || !!node.closest(`[${OWNED}]`));
  const NON_USER_STREAM_SELECTOR = '[data-testid="assistant-message"],[data-testid^="tool-"],[data-testid="reasoning-block"]';
  const relevantNode = (node: Node): boolean => {
    if (!isElement(node)) return false;
    if (owned(node)) return false;
    if (node.matches(`${NATIVE},[data-message-id],[data-history-row-id],[data-testid="agent-chat-scroll"]`)) return true;
    return Boolean(node.querySelector(`${NATIVE},[data-message-id],[data-history-row-id]`));
  };
  const isIrrelevantStreamTarget = (target: Node): boolean => {
    const element = isElement(target) ? target : target.parentElement;
    if (!element) return true;
    if (owned(element)) return true;
    const streamContainer = element.closest(NON_USER_STREAM_SELECTOR);
    if (!streamContainer) return false;
    return !element.closest(NATIVE);
  };
  const observer = new view.MutationObserver((changes) => {
    if (changes.some((change) => {
      if (owned(change.target)) return false;
      if (change.type === "childList") {
        const nodes = [...change.addedNodes, ...change.removedNodes];
        if (nodes.length > 0 && nodes.every(owned)) return false;
        if (isIrrelevantStreamTarget(change.target)) return nodes.some(relevantNode);
        return true;
      }
      if (isIrrelevantStreamTarget(change.target)) return false;
      return true;
    })) schedule();
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true, attributes: true,
    attributeFilter: ["class", "style", "hidden", "aria-hidden", "aria-busy", "data-message-id", "data-history-row-id", "data-testid", HIDDEN] });
  const onOutside = (event: Event) => {
    for (const decoration of decorations.values()) if (!event.composedPath().includes(decoration.element) && !event.composedPath().includes(decoration.popup)) decoration.close();
    for (const decoration of timelineDecorations.values()) if (!event.composedPath().includes(decoration.element) && !event.composedPath().includes(decoration.popup)) decoration.close();
  };
  const onViewport = () => {
    for (const decoration of decorations.values()) place(decoration);
    for (const decoration of timelineDecorations.values()) placeTimeline(decoration);
  };
  const onVisible = () => { if (doc.visibilityState === "visible") schedule(); };
  doc.addEventListener("pointerdown", onOutside, true);
  doc.addEventListener("visibilitychange", onVisible);
  view.addEventListener("resize", onViewport);
  view.addEventListener("scroll", onViewport, true);
  const timer = view.setInterval(onVisible, 1_000);
  void (options.discover ?? discoverSentNative)(lifetime.signal)
    .then((native) => { if (!disposed) { capability = native; schedule(); } })
    .catch(() => {
      if (!disposed) {
        discoveryFailed = true;
        console.warn("引用插件无法确认原生消息组件，已保留原生附件。");
        if (options.paseo) schedule();
      }
    });
  return () => {
    if (disposed) return;
    disposed = true; lifetime.abort(); observer.disconnect(); view.clearInterval(timer);
    doc.removeEventListener("pointerdown", onOutside, true); doc.removeEventListener("visibilitychange", onVisible);
    view.removeEventListener("resize", onViewport); view.removeEventListener("scroll", onViewport, true);
    for (const decoration of decorations.values()) remove(decoration);
    decorations.clear();
    for (const decoration of timelineDecorations.values()) removeTimeline(decoration);
    timelineDecorations.clear();
    for (const feed of agentFeeds.values()) feed.stop();
    agentFeeds.clear();
  };
}
