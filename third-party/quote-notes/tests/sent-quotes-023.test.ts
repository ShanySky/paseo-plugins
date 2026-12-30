import assert from "node:assert/strict";
import { test } from "node:test";
import { memo } from "react";
import { JSDOM } from "jsdom";
import { inspectCompactSentNative } from "../client/sent-native";
import { installSentQuotes } from "../client/sent-quotes";
import { installationOwnerSchema } from "../client/host-draft-bridge";
import { QUOTE_PLUGIN_ID } from "../client/quote-identity";

const owner = installationOwnerSchema.parse({ hostId: "srv_local" });
const flushTicks = async (count = 4) => {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

interface FakeFiber {
  tag: number;
  child: FakeFiber | null;
  sibling: FakeFiber | null;
  return: FakeFiber | null;
  stateNode: unknown;
  elementType: unknown;
  memoizedProps: unknown;
  memoizedState: unknown;
}

function makeFiber(init: Partial<FakeFiber>): FakeFiber {
  return {
    tag: 0,
    child: null,
    sibling: null,
    return: null,
    stateNode: null,
    elementType: null,
    memoizedProps: {},
    memoizedState: null,
    ...init,
  };
}

function link(parent: FakeFiber, child: FakeFiber): FakeFiber {
  child.return = parent;
  return child;
}

function makeQuoteAttachment(id: string, text: string, title = "引文") {
  return {
    type: "text",
    mimeType: "text/plain",
    text,
    externalResource: {
      provider: QUOTE_PLUGIN_ID,
      resourceType: "quote",
      id,
      identifier: `quote-${id}`,
      title,
      providerLabel: "引用",
    },
  };
}

test("inspectCompactSentNative supports both 0.22.4 single-layer and 0.23.0 thin-shell UserMessage with optional AttachmentChip", () => {
  const UserMessage022 = memo(function UserMessage(props: Record<string, unknown>) {
    const { serverId, agentId, messageId, message, images, attachments, isPending } = props;
    void ["user-message", "user-message-trailing-row", serverId, agentId, messageId, message, images, attachments, isPending];
    return null;
  });
  const UserMessage023 = memo(function UserMessage(props: Record<string, unknown>) {
    const { author, images, attachments, isFirstInGroup, isLastInGroup, isPending } = props;
    void [author, images, attachments, isFirstInGroup, isLastInGroup, isPending];
    return null;
  });
  const CompactMessageAttachments = function CompactMessageAttachments(props: Record<string, unknown>) {
    const { images, attachments } = props;
    void ["CompactAttachments", images, attachments];
    return null;
  };
  const AttachmentChip = function AttachmentChip(props: Record<string, unknown>) {
    const { entry, onOpen, hidden } = props;
    void [entry, onOpen, hidden];
    return null;
  };
  const baseModule = {
    AssistantMessage: () => null,
    MessageOuterSpacingProvider: () => null,
    STREAM_METADATA_FONT_SIZE: 13,
  };

  const v022 = inspectCompactSentNative({ ...baseModule, UserMessage: UserMessage022 }, { CompactMessageAttachments });
  assert.equal(v022.kind, "compact");
  assert.equal(v022.user, UserMessage022);
  assert.equal(v022.chip, undefined);

  const v023 = inspectCompactSentNative(
    { ...baseModule, UserMessage: UserMessage023 },
    { CompactMessageAttachments },
    { AttachmentChip },
  );
  assert.equal(v023.kind, "compact");
  assert.equal(v023.user, UserMessage023);
  assert.equal(v023.chip, AttachmentChip);

  // Invalid optional chip module must NOT break compact discovery
  const v023NoChip = inspectCompactSentNative(
    { ...baseModule, UserMessage: UserMessage023 },
    { CompactMessageAttachments },
    { AttachmentChip: () => null },
  );
  assert.equal(v023NoChip.user, UserMessage023);
  assert.equal(v023NoChip.chip, undefined);
});

test("0.23.0 sent-quotes: quote+text hides attachment container, quote-only collapses empty bubble while keeping trailing row, mixed expanded hides only quote chip, mixed folded keeps summary", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "https://paseo.test/h/srv_local/workspace/ws-1",
  });
  const { window } = dom;
  const { document } = window;
  const rect = { left: 10, top: 10, right: 410, bottom: 80, width: 400, height: 70, x: 10, y: 10, toJSON() { return this; } };
  Object.defineProperty(window.HTMLElement.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });

  const prev = {
    window: Reflect.get(globalThis, "window"),
    document: Reflect.get(globalThis, "document"),
    HTMLElement: Reflect.get(globalThis, "HTMLElement"),
  };
  Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement });

  const UserMessage023 = memo(function UserMessage(props: Record<string, unknown>) {
    const { author, images, attachments, isFirstInGroup, isLastInGroup, isPending } = props;
    void [author, images, attachments, isFirstInGroup, isLastInGroup, isPending];
    return null;
  });
  const CompactMessageAttachments = function CompactMessageAttachments(props: Record<string, unknown>) {
    const { images, attachments } = props;
    void ["CompactAttachments", images, attachments];
    return null;
  };
  const AttachmentChip = function AttachmentChip(props: Record<string, unknown>) {
    const { entry, onOpen, hidden } = props;
    void [entry, onOpen, hidden];
    return null;
  };

  try {
    const fiberRoot = { current: null as unknown };
    const rootFiber = makeFiber({ tag: 3, stateNode: fiberRoot });
    fiberRoot.current = rootFiber;
    const container = document.getElementById("root")!;
    let lastRowFiber: FakeFiber | null = null;

    function addSentMessage(cfg: {
      id: string;
      message: string;
      images: unknown[];
      attachments: unknown[];
      folded?: boolean;
    }) {
      const slot = document.createElement("div");
      slot.setAttribute("data-message-id", cfg.id);
      slot.setAttribute("data-history-row-id", cfg.id);
      slot.style.display = "flex";
      slot.style.flexDirection = "column";

      const native = document.createElement("div");
      native.setAttribute("data-testid", "user-message");
      native.setAttribute("aria-busy", "false");

      const content = document.createElement("div");
      const authorEl = document.createElement("div");
      authorEl.setAttribute("data-testid", "user-message-author");
      authorEl.textContent = "Test User";

      const bubble = document.createElement("div");
      bubble.setAttribute("data-testid", `bubble-${cfg.id}`);
      const previewWrap = document.createElement("div");
      const attWrap = document.createElement("div");
      attWrap.setAttribute("data-testid", `att-wrap-${cfg.id}`);
      const attLine = document.createElement("div");
      attLine.setAttribute("data-testid", "attachment-line");
      attWrap.append(attLine);
      previewWrap.append(attWrap);

      if (cfg.message.trim()) {
        const textEl = document.createElement("div");
        textEl.setAttribute("data-prompt-text", "true");
        textEl.textContent = cfg.message;
        previewWrap.append(textEl);
      }

      bubble.append(previewWrap);
      const trailingRow = document.createElement("div");
      trailingRow.setAttribute("data-testid", "user-message-trailing-row");
      trailingRow.textContent = "17:26";

      content.append(authorEl, bubble, trailingRow);
      native.append(content);
      slot.append(native);
      container.append(slot);

      const userFiber = link(rootFiber, makeFiber({
        elementType: UserMessage023,
        memoizedProps: {
          serverId: "srv_local",
          agentId: "ag-1",
          messageId: cfg.id,
          message: cfg.message,
          images: cfg.images,
          attachments: cfg.attachments,
          isPending: false,
        },
      }));
      if (!lastRowFiber) rootFiber.child = userFiber;
      else lastRowFiber.sibling = userFiber;
      lastRowFiber = userFiber;

      const nativeFiber = link(userFiber, makeFiber({ tag: 5, stateNode: native }));
      userFiber.child = nativeFiber;
      const compactFiber = link(nativeFiber, makeFiber({ elementType: CompactMessageAttachments }));
      nativeFiber.child = compactFiber;
      const lineFiber = link(compactFiber, makeFiber({ tag: 5, stateNode: attLine }));
      compactFiber.child = lineFiber;

      let prevChip: FakeFiber | null = null;
      cfg.images.forEach((img, idx) => {
        const chipEl = document.createElement("div");
        chipEl.setAttribute("data-chip", `image:${idx}`);
        attLine.append(chipEl);
        const cf = link(lineFiber, makeFiber({
          elementType: AttachmentChip,
          memoizedProps: { entry: { key: `image:${idx}`, type: "PNG" }, hidden: cfg.folded === true },
        }));
        cf.child = link(cf, makeFiber({ tag: 5, stateNode: chipEl }));
        if (!prevChip) lineFiber.child = cf;
        else prevChip.sibling = cf;
        prevChip = cf;
      });
      cfg.attachments.forEach((att, idx) => {
        const rec = att as { externalResource?: { identifier?: string } };
        const chipEl = document.createElement("div");
        chipEl.setAttribute("data-chip", `text:${idx}`);
        attLine.append(chipEl);
        const cf = link(lineFiber, makeFiber({
          elementType: AttachmentChip,
          memoizedProps: {
            entry: { key: `text:${idx}`, type: rec.externalResource?.identifier ?? "file" },
            hidden: cfg.folded === true,
          },
        }));
        cf.child = link(cf, makeFiber({ tag: 5, stateNode: chipEl }));
        if (!prevChip) lineFiber.child = cf;
        else prevChip.sibling = cf;
        prevChip = cf;
      });

      Reflect.set(native, "__reactFiber$test", nativeFiber);
      return { slot, native, bubble, attWrap, attLine, authorEl, trailingRow };
    }

    const q1 = makeQuoteAttachment("11111111-1111-4111-8111-111111111111", "quote A\n\ncomment A", "A");
    const q2 = makeQuoteAttachment("22222222-2222-4222-8222-222222222222", "quote B\n\ncomment B", "B");
    const q3 = makeQuoteAttachment("33333333-3333-4333-8333-333333333333", "quote C\n\ncomment C", "C");
    const q4 = makeQuoteAttachment("44444444-4444-4444-8444-444444444444", "quote D\n\ncomment D", "D");

    const rowWithText = addSentMessage({ id: "m-text", message: "hello world", images: [], attachments: [q1] });
    const rowQuoteOnly = addSentMessage({ id: "m-only", message: "", images: [], attachments: [q2] });
    const rowMixedExpanded = addSentMessage({ id: "m-mix-open", message: "with pic", images: [{ id: "img-1" }], attachments: [q3], folded: false });
    const rowMixedFolded = addSentMessage({ id: "m-mix-fold", message: "folded pic", images: [{ id: "img-2" }], attachments: [q4], folded: true });

    const stop = installSentQuotes({
      owner,
      discover: async () => ({
        kind: "compact",
        user: UserMessage023,
        compact: CompactMessageAttachments,
        chip: AttachmentChip,
      }),
    });
    await flushTicks(6);

    // 1) Quote + text: summary capsule rendered, attachment wrapper hidden, bubble stays visible
    assert.ok(rowWithText.slot.querySelector('[data-paseo-sent-quotes="capsule"]'));
    assert.equal(rowWithText.attWrap.style.getPropertyValue("display"), "none");
    assert.notEqual(rowWithText.bubble.style.getPropertyValue("display"), "none");

    // 2) Pure quote without text: empty bubble collapsed, author + trailing row preserved!
    assert.ok(rowQuoteOnly.slot.querySelector('[data-paseo-sent-quotes="capsule"]'));
    assert.equal(rowQuoteOnly.bubble.style.getPropertyValue("display"), "none", "collapses empty bubble");
    assert.notEqual(rowQuoteOnly.native.style.getPropertyValue("display"), "none", "native row stays visible");
    assert.notEqual(rowQuoteOnly.authorEl.style.getPropertyValue("display"), "none", "author preserved");
    assert.notEqual(rowQuoteOnly.trailingRow.style.getPropertyValue("display"), "none", "trailing row preserved");

    // 3) Mixed expanded: hides ONLY confirmed visible quote chip, keeps image chip intact
    assert.ok(rowMixedExpanded.slot.querySelector('[data-paseo-sent-quotes="capsule"]'));
    const imgChipOpen = rowMixedExpanded.attLine.querySelector<HTMLElement>('[data-chip="image:0"]')!;
    const quoteChipOpen = rowMixedExpanded.attLine.querySelector<HTMLElement>('[data-chip="text:0"]')!;
    assert.notEqual(imgChipOpen.style.getPropertyValue("display"), "none", "image chip stays visible");
    assert.equal(quoteChipOpen.style.getPropertyValue("display"), "none", "quote chip hidden in expanded mixed row");

    // 4) Mixed folded: measurement chips are hidden=true, so native folded summary stays untouched
    assert.ok(rowMixedFolded.slot.querySelector('[data-paseo-sent-quotes="capsule"]'));
    const quoteChipFolded = rowMixedFolded.attLine.querySelector<HTMLElement>('[data-chip="text:0"]')!;
    assert.notEqual(quoteChipFolded.style.getPropertyValue("display"), "none", "measurement chip untouched in folded mixed row");

    // 5) Assistant streaming mutations must NOT trigger redundant committedRows scans
    const assistant = document.createElement("div");
    assistant.setAttribute("data-testid", "assistant-message");
    container.append(assistant);
    await flushTicks(4);

    let fiberReads = 0;
    const origDesc = Object.getOwnPropertyDescriptor(fiberRoot, "current");
    Object.defineProperty(fiberRoot, "current", {
      configurable: true,
      get() {
        fiberReads += 1;
        return rootFiber;
      },
    });
    for (let i = 0; i < 10; i += 1) {
      const span = document.createElement("span");
      span.textContent = `chunk-${i}`;
      assistant.append(span);
    }
    await flushTicks(4);
    assert.equal(fiberReads, 0, "assistant streaming mutations should not trigger sent-quotes Fiber scans");
    if (origDesc) Object.defineProperty(fiberRoot, "current", origDesc);

    // 6) Inserting a new legitimate user-message row must still trigger decoration
    const q5 = makeQuoteAttachment("55555555-5555-4555-8555-555555555555", "quote E\n\ncomment E", "E");
    const rowLate = addSentMessage({ id: "m-late", message: "new user turn", images: [], attachments: [q5] });
    await flushTicks(6);
    assert.ok(rowLate.slot.querySelector('[data-paseo-sent-quotes="capsule"]'), "newly inserted user row is still decorated");

    stop();
  } finally {
    Object.assign(globalThis, prev);
    dom.window.close();
  }
});
