import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import {
  computeMixedTrayLayout,
  inspectComposerImageHost,
  PreviewUrlPool,
  type ComposerImageHost,
  type ComposerImageMetadata,
  type NativeCompactEntry,
} from "../client/composer-images";
import {
  installQuoteComposer,
} from "../client/quote-composer";
import {
  installationOwnerSchema,
  makeQuote,
  type DraftHost,
  type DraftInput,
} from "../client/host-draft-bridge";

const owner = installationOwnerSchema.parse({ hostId: "srv_local" });
const flushTicks = async (count = 4) => {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

function makeLocalImage(id: string, fileName = `${id}.png`, byteSize?: number) {
  return {
    kind: "image",
    metadata: {
      id,
      fileName,
      mimeType: "image/png",
      storageType: "desktop-file",
      storageKey: `key-${id}`,
      ...(byteSize !== undefined ? { byteSize } : {}),
    },
  };
}

function makeRestoredImage(id: string, fileName = `${id}.png`) {
  return {
    kind: "agent_attachment",
    attachment: {
      type: "uploaded_file",
      role: "image",
      id,
      fileName,
      mimeType: "image/png",
      path: `/uploads/${id}.png`,
    },
  };
}

function makeDraftHost(initial: Record<string, DraftInput>) {
  const drafts = new Map<string, DraftInput>(Object.entries(initial));
  const listeners = new Set<() => void>();
  const host: DraftHost = {
    key: (hostId, agentId) => `${hostId}\0${agentId}`,
    hasAgent: () => true,
    hydrate: async () => {},
    read: (key) => drafts.get(key),
    save: (key, input) => {
      drafts.set(key, input);
      for (const listener of listeners) listener();
    },
    flush: async () => {},
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    validateAttachment: () => {},
  };
  return {
    host,
    setDraft(key: string, input: DraftInput) {
      drafts.set(key, input);
      for (const listener of listeners) listener();
    },
    drafts,
  };
}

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

function linkFiber(parent: FakeFiber | null, node: FakeFiber): FakeFiber {
  node.return = parent;
  return node;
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

function setupComposerDom(options?: { width?: number }) {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div data-testid="workspace-pane-main">
        <div data-testid="workspace-tab-agent_ag-1" aria-selected="true"></div>
        <div data-testid="agent-chat-scroll"><p>assistant text</p></div>
        <div data-testid="message-input-root">
          <div id="composer-wrapper">
            <div id="composer-card" style="display:flex;flex-direction:column;border:1px solid #ccc;border-radius:16px;background-color:#ffffff">
              <div data-testid="composer-attachment-tray"></div>
              <div data-prompt-editor contenteditable="true" data-empty=""></div>
            </div>
          </div>
        </div>
      </div>
    </body></html>`,
    { url: "https://paseo.test/h/srv_local/workspace/ws-1" },
  );
  const { window } = dom;
  const { document } = window;
  const width = options?.width ?? 520;
  const rect = { left: 10, top: 20, right: 10 + width, bottom: 80, width, height: 60, x: 10, y: 20, toJSON() { return this; } };
  for (const el of document.querySelectorAll("*")) {
    Object.defineProperty(el, "getClientRects", { configurable: true, value: () => [rect] });
    Object.defineProperty(el, "getBoundingClientRect", { configurable: true, value: () => rect });
    Object.defineProperty(el, "clientWidth", { configurable: true, get: () => width });
  }
  const origProtoRects = window.HTMLElement.prototype.getClientRects;
  const origProtoBcr = window.HTMLElement.prototype.getBoundingClientRect;
  const origProtoClientWidth = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, "clientWidth");
  Object.defineProperty(window.HTMLElement.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });

  const prev = {
    window: Reflect.get(globalThis, "window"),
    document: Reflect.get(globalThis, "document"),
    Element: Reflect.get(globalThis, "Element"),
    HTMLElement: Reflect.get(globalThis, "HTMLElement"),
    HTMLImageElement: Reflect.get(globalThis, "HTMLImageElement"),
    HTMLTextAreaElement: Reflect.get(globalThis, "HTMLTextAreaElement"),
    Node: Reflect.get(globalThis, "Node"),
    MutationObserver: Reflect.get(globalThis, "MutationObserver"),
    getComputedStyle: Reflect.get(globalThis, "getComputedStyle"),
    requestAnimationFrame: Reflect.get(globalThis, "requestAnimationFrame"),
    cancelAnimationFrame: Reflect.get(globalThis, "cancelAnimationFrame"),
  };

  let rafCount = 0;
  const raf = (cb: FrameRequestCallback) => {
    rafCount += 1;
    return window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
  };
  const caf = (id: number) => window.clearTimeout(id);
  Object.defineProperty(window, "requestAnimationFrame", { configurable: true, value: raf });
  Object.defineProperty(window, "cancelAnimationFrame", { configurable: true, value: caf });

  Object.assign(globalThis, {
    window,
    document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLImageElement: window.HTMLImageElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Node: window.Node,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
  });

  const ComposerCompactAttachments = function ComposerCompactAttachments() { return "composer-attachment-tray"; };
  const CompactAttachments = function CompactAttachments() { return "AttachmentLightbox"; };
  const AttachmentChips = function AttachmentChips() { return "AttachmentChip"; };
  const AttachmentChip = function AttachmentChip(props: Record<string, unknown>) {
    const { entry, onOpen, hidden } = props;
    return { entry, onOpen, hidden };
  };

  const imageHost: ComposerImageHost = inspectComposerImageHost({
    composerCompact: { ComposerCompactAttachments },
    compact: { CompactAttachments },
    chips: { AttachmentChips },
    chip: { AttachmentChip },
  });

  const tray = document.querySelector<HTMLElement>('[data-testid="composer-attachment-tray"]')!;
  const fiberRoot = { current: null as unknown };

  function mountCommittedFiber(input: {
    composerAttachments: readonly unknown[];
    entries: readonly NativeCompactEntry[];
    disabled?: boolean;
    folded?: boolean;
    onOpen?: (entry: NativeCompactEntry) => void;
    renderedSrcByKey?: Record<string, string>;
    mountChipKeys?: readonly string[];
    summaryText?: string;
  }) {
    tray.innerHTML = "";
    const lineEl = document.createElement("div");
    lineEl.setAttribute("data-testid", "attachment-line");
    tray.append(lineEl);

    const rootFiber = makeFiber({ tag: 3, stateNode: fiberRoot });
    fiberRoot.current = rootFiber;

    const composerFiber = linkFiber(rootFiber, makeFiber({
      elementType: ComposerCompactAttachments,
      memoizedProps: { attachments: input.composerAttachments },
    }));
    rootFiber.child = composerFiber;

    const trayFiber = linkFiber(composerFiber, makeFiber({ tag: 5, stateNode: tray }));
    composerFiber.child = trayFiber;

    const compactFiber = linkFiber(trayFiber, makeFiber({
      elementType: CompactAttachments,
      memoizedProps: { entries: input.entries, disabled: input.disabled ?? false },
    }));
    trayFiber.child = compactFiber;

    const lineFiber = linkFiber(compactFiber, makeFiber({ tag: 5, stateNode: lineEl }));
    compactFiber.child = lineFiber;

    const chipsFiber = linkFiber(lineFiber, makeFiber({
      elementType: AttachmentChips,
      memoizedProps: {
        entries: input.entries,
        onOpen: input.onOpen ?? (() => {}),
        hidden: input.folded === true,
      },
    }));
    lineFiber.child = chipsFiber;

    if (input.folded) {
      const summary = document.createElement("div");
      summary.className = "folded-summary";
      summary.textContent = input.summaryText ?? `${input.entries.length} 个附件`;
      lineEl.append(summary);
    }

    const chipSet = input.mountChipKeys ? new Set(input.mountChipKeys) : null;
    let prevChipFiber: FakeFiber | null = null;
    for (const entry of input.entries) {
      if (chipSet && !chipSet.has(entry.key)) continue;
      const chipEl = document.createElement("div");
      chipEl.setAttribute("data-chip-key", entry.key);
      if (input.folded) chipEl.setAttribute("aria-hidden", "true");
      const src = input.renderedSrcByKey?.[entry.key];
      if (src) {
        const img = document.createElement("img");
        img.setAttribute("src", src);
        chipEl.append(img);
      }
      lineEl.append(chipEl);

      const chipFiber = linkFiber(chipsFiber, makeFiber({
        elementType: AttachmentChip,
        memoizedProps: { entry, hidden: input.folded === true },
      }));
      const chipHostFiber = linkFiber(chipFiber, makeFiber({ tag: 5, stateNode: chipEl }));
      chipFiber.child = chipHostFiber;
      if (!prevChipFiber) chipsFiber.child = chipFiber;
      else prevChipFiber.sibling = chipFiber;
      prevChipFiber = chipFiber;
    }

    Reflect.set(tray, "__reactFiber$test", trayFiber);
    return { tray, lineEl };
  }

  return {
    dom,
    window,
    document,
    tray,
    imageHost,
    mountCommittedFiber,
    getRafCount: () => rafCount,
    resetRafCount: () => { rafCount = 0; },
    cleanup() {
      Object.defineProperty(window.HTMLElement.prototype, "getClientRects", { configurable: true, value: origProtoRects });
      Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", { configurable: true, value: origProtoBcr });
      if (origProtoClientWidth) Object.defineProperty(window.HTMLElement.prototype, "clientWidth", origProtoClientWidth);
      Object.assign(globalThis, prev);
      dom.window.close();
    },
  };
}

test("computeMixedTrayLayout keeps images on left, reserves rightmost quote slot on mixed overflow, and handles narrow widths", () => {
  // Fits everything with no overflow
  assert.deepEqual(
    computeMixedTrayLayout({ containerWidth: 520, imageCount: 2, quoteCount: 2 }),
    { visibleImages: 2, visibleQuotes: 2, overflowCount: 0 },
  );

  // Mixed overflow: reserves rightmost quote slot, fills leftmost images first
  const mixed = computeMixedTrayLayout({ containerWidth: 420, imageCount: 4, quoteCount: 2 });
  assert.ok(mixed.visibleQuotes >= 1, "at least 1 rightmost quote slot reserved");
  assert.ok(mixed.visibleImages >= 2, "fills remaining budget with leftmost images");
  assert.equal(mixed.overflowCount, (4 - mixed.visibleImages) + (2 - mixed.visibleQuotes));

  // Pure images overflow folds into +N
  const pureImages = computeMixedTrayLayout({ containerWidth: 320, imageCount: 7, quoteCount: 0 });
  assert.ok(pureImages.visibleImages >= 1 && pureImages.visibleImages < 7);
  assert.equal(pureImages.visibleQuotes, 0);
  assert.equal(pureImages.overflowCount, 7 - pureImages.visibleImages);

  // Very narrow width with mixed items keeps quote + overflow accessible
  const narrow = computeMixedTrayLayout({ containerWidth: 180, imageCount: 3, quoteCount: 2 });
  assert.equal(narrow.visibleQuotes, 1);
  assert.equal(narrow.visibleImages, 0);
  assert.equal(narrow.overflowCount, 4);
});

test("PreviewUrlPool enforces known byteSize, single/total byte limits, concurrency, settle-time accounting, and out-of-order release", async () => {
  type Deferred = { resolve: (url: string) => void; reject: (err: Error) => void; metadata: ComposerImageMetadata };
  const deferreds: Deferred[] = [];
  const released: Array<{ id: string; url: string }> = [];
  const releasedTokens: Array<{ key: string; token: number }> = [];
  let changeCount = 0;

  const pool = new PreviewUrlPool({
    resolvePreviewUrl: (metadata) =>
      new Promise<string>((resolve, reject) => {
        deferreds.push({ resolve, reject, metadata: metadata as ComposerImageMetadata });
      }),
    releasePreviewUrl: async ({ attachment, url }) => {
      released.push({ id: (attachment as ComposerImageMetadata).id, url });
    },
    onChange: () => { changeCount += 1; },
    onRelease: (key, token) => { releasedTokens.push({ key, token }); },
    maxEntries: 4,
    maxBytes: 10 * 1024 * 1024,
    maxSingleBytes: 6 * 1024 * 1024,
    maxConcurrent: 2,
  });

  // Unknown, zero, negative, NaN, and oversized (>6MiB) must never enter owned pool
  assert.deepEqual(pool.acquire({ id: "u1" }), { status: "placeholder" });
  assert.deepEqual(pool.acquire({ id: "u2", byteSize: 0 }), { status: "placeholder" });
  assert.deepEqual(pool.acquire({ id: "u3", byteSize: -10 }), { status: "placeholder" });
  assert.deepEqual(pool.acquire({ id: "u4", byteSize: Number.NaN }), { status: "placeholder" });
  assert.deepEqual(pool.acquire({ id: "big", byteSize: 7 * 1024 * 1024 }), { status: "placeholder" });
  assert.equal(deferreds.length, 0);

  // Acquire img1 (5MiB) and img2 (5MiB) -> hits concurrency=2 and totalBytes=10MiB
  const m1: ComposerImageMetadata = { id: "img1", byteSize: 5 * 1024 * 1024 };
  const m2: ComposerImageMetadata = { id: "img2", byteSize: 5 * 1024 * 1024 };
  const m3: ComposerImageMetadata = { id: "img3", byteSize: 2 * 1024 * 1024 };
  const r1 = pool.acquire(m1);
  const r2 = pool.acquire(m2);
  assert.equal(r1.status, "loading");
  assert.equal(r2.status, "loading");
  assert.deepEqual(pool.acquire(m3), { status: "placeholder" });

  // Cancel img1 via retain(empty); cancelled in-flight request still occupies concurrency/bytes until settle
  pool.retain(new Set());
  assert.equal(pool.stats().inFlightCount, 2);
  assert.equal(pool.stats().inFlightBytes, 10 * 1024 * 1024);
  assert.deepEqual(pool.acquire(m3), { status: "placeholder" });

  // Re-acquire img1 after img2 settles with error -> old img1 resolves late, must release independently without clearing new img1 token
  deferreds[1]!.reject(new Error("boom"));
  await flushTicks(2);
  assert.equal(pool.stats().inFlightCount, 1);

  const r1Again = pool.acquire(m1);
  assert.equal(r1Again.status, "loading");
  assert.notEqual(r1Again.token, r1.token);

  // Resolve newer request FIRST, then resolve stale older request LATE (out-of-order)
  deferreds[2]!.resolve("blob:img1-new");
  await flushTicks(2);
  const ready = pool.acquire(m1);
  assert.equal(ready.status, "ready");
  assert.equal(ready.url, "blob:img1-new");
  const releasesBeforeStale = releasedTokens.length;

  deferreds[0]!.resolve("blob:img1-stale");
  await flushTicks(2);
  assert.deepEqual(released, [{ id: "img1", url: "blob:img1-stale" }]);
  assert.equal(releasedTokens.length, releasesBeforeStale, "stale release must NOT clear newer token img.src");
  assert.equal(pool.acquire(m1).status, "ready");

  // Dispose releases all active resolved entries immediately
  pool.dispose();
  assert.equal(pool.stats().resolvedCount, 0);
  assert.equal(pool.stats().resolvedBytes, 0);
  assert.ok(released.some((item) => item.url === "blob:img1-new"));
  assert.ok(changeCount > 0);
});

test("Plan B: pure image displays ChatGPT thumbnail borrowing native src, hides tray, opens lightbox after closing +N, and stops rAF idle spin", async () => {
  const env = setupComposerDom({ width: 220 });
  try {
    const imgs = [
      makeLocalImage("i1", "a.png", 1024),
      makeLocalImage("i2", "b.png", 1024),
      makeLocalImage("i3", "c.png", 1024),
      makeLocalImage("i4", "d.png", 1024),
    ];
    const scope = "srv_local\0ag-1";
    const { host, setDraft } = makeDraftHost({ [scope]: { text: "", attachments: imgs } });
    const openedKeys: string[] = [];
    let resolveCalls = 0;

    const imageHostWithPool: ComposerImageHost = {
      ...env.imageHost,
      resolvePreviewUrl: async () => { resolveCalls += 1; return "blob:owned"; },
      releasePreviewUrl: async () => {},
    };

    const entries: NativeCompactEntry[] = imgs.map((img) => ({
      key: `image:${img.metadata.id}`,
      title: img.metadata.fileName,
      lead: { type: "image", metadata: img.metadata },
      open: { type: "image", metadata: img.metadata },
      onRemove: () => {},
    }));
    env.mountCommittedFiber({
      composerAttachments: imgs,
      entries,
      folded: true,
      renderedSrcByKey: {
        "image:i1": "blob:native-1",
        "image:i2": "blob:native-2",
        "image:i3": "blob:native-3",
        "image:i4": "blob:native-4",
      },
      onOpen: (entry) => openedKeys.push(entry.key),
    });

    const composer = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => imageHostWithPool,
    });
    await flushTicks(6);

    const chipHost = env.document.querySelector<HTMLElement>("[data-paseo-quote-chip]");
    assert.ok(chipHost, "pure-image draft mounts tray without quotes");
    const thumbs = chipHost.shadowRoot!.querySelectorAll<HTMLImageElement>(".img-thumb");
    assert.ok(thumbs.length >= 1 && thumbs.length < 4, "overflows into +N on narrow width");
    assert.equal(thumbs[0]!.getAttribute("src"), "blob:native-1");
    assert.equal(resolveCalls, 0, "borrows native src without duplicate decoding");
    assert.ok(env.tray.hasAttribute("data-paseo-quote-hidden"), "hides native tray when all attachments are handled images");

    // Open pure-image +N preview
    const overflow = chipHost.shadowRoot!.querySelector<HTMLButtonElement>(".overflow")!;
    assert.equal(overflow.hidden, false);
    overflow.click();
    await flushTicks(4);

    const previewEl = env.document.querySelector<HTMLElement>("[data-paseo-quote-preview]");
    assert.ok(previewEl, "pure-image +N preview opens");
    assert.match(previewEl.shadowRoot!.querySelector("header span")!.textContent ?? "", /4 张图片/);

    // Verify no continuous rAF spin while pure-image preview stays open
    env.resetRafCount();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(env.getRafCount(), 0, "pure-image preview must not spin requestAnimationFrame");

    // Clicking image in +N preview closes high z-index preview first, then calls native onOpen
    previewEl.shadowRoot!.querySelector<HTMLButtonElement>(".preview-img-card")!.click();
    assert.equal(env.document.querySelector("[data-paseo-quote-preview]"), null, "closes +N preview before opening lightbox");
    assert.deepEqual(openedKeys, ["image:i1"]);

    // Clearing draft removes projection and restores native tray visibility
    setDraft(scope, { text: "", attachments: [] });
    await flushTicks(4);
    assert.equal(env.document.querySelector("[data-paseo-quote-chip]"), null);
    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false);

    composer.dispose();
  } finally {
    env.cleanup();
  }
});

test("Plan B: mixed images + quotes places images on left and quotes on right; never hides tray with pending/workspace/file attachments", async () => {
  const env = setupComposerDom({ width: 520 });
  try {
    const img1 = makeLocalImage("i1", "one.png", 1024);
    const quote1 = makeQuote("selected text", "note 1", "https://paseo.test/h/srv_local/workspace/ws-1");
    const file1 = { kind: "file", attachment: { id: "f1", fileName: "spec.pdf" } };
    const scope = "srv_local\0ag-1";
    const { host, setDraft } = makeDraftHost({ [scope]: { text: "", attachments: [quote1, img1] } });

    const quoteKey = `${quote1.pluginId}:${quote1.sourceId}:${quote1.item.id}`;
    const makeEntries = (extra: NativeCompactEntry[] = []): NativeCompactEntry[] => [
      { key: "image:i1", title: "one.png", lead: { type: "image", metadata: img1.metadata }, open: { type: "image", metadata: img1.metadata }, onRemove: () => {} },
      { key: quoteKey, title: quote1.item.title, lead: { type: "icon" }, open: null, onRemove: () => {} },
      ...extra,
    ];

    env.mountCommittedFiber({
      composerAttachments: [quote1, img1],
      entries: makeEntries(),
      folded: true,
      renderedSrcByKey: { "image:i1": "blob:native-one" },
    });

    const composer = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => env.imageHost,
    });
    await flushTicks(6);

    const chipHost = env.document.querySelector<HTMLElement>("[data-paseo-quote-chip]")!;
    const trayChildren = Array.from(chipHost.shadowRoot!.querySelector(".tray")!.children);
    assert.equal(trayChildren[0]!.className, "img-wrap", "image appears on the left");
    assert.equal(trayChildren[1]!.className, "card-wrap", "quote appears on the right");
    assert.ok(env.tray.hasAttribute("data-paseo-quote-hidden"), "hides folded tray when only images + quotes exist");

    // Simulate folded pending attachment added (only summary text + props change, no visible DOM pill)
    env.mountCommittedFiber({
      composerAttachments: [quote1, img1],
      entries: makeEntries([{ key: "pending:p1", title: "uploading.pdf", lead: { type: "icon" }, open: null, onRemove: null }]),
      folded: true,
      summaryText: "3 个附件",
      renderedSrcByKey: { "image:i1": "blob:native-one" },
    });
    await flushTicks(6);
    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false, "pending attachment un-hides native tray immediately");

    // Simulate mixed expanded state with regular file: tray stays visible, only confirmed visible image/quote chips hidden
    setDraft(scope, { text: "", attachments: [quote1, img1, file1] });
    env.mountCommittedFiber({
      composerAttachments: [quote1, img1, file1],
      entries: makeEntries([{ key: "file:f1", title: "spec.pdf", lead: { type: "icon" }, open: null, onRemove: () => {} }]),
      folded: false,
      renderedSrcByKey: { "image:i1": "blob:native-one" },
    });
    await flushTicks(6);
    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false, "mixed file keeps native tray visible");
    assert.ok(env.tray.querySelector('[data-chip-key="image:i1"]')?.hasAttribute("data-paseo-quote-hidden"));
    assert.ok(env.tray.querySelector(`[data-chip-key="${quoteKey}"]`)?.hasAttribute("data-paseo-quote-hidden"));
    assert.equal(env.tray.querySelector('[data-chip-key="file:f1"]')?.hasAttribute("data-paseo-quote-hidden"), false);

    // Restored image with null metadata (not yet downloaded) must NOT hide native tray
    const restored = makeRestoredImage("r1", "remote.png");
    setDraft(scope, { text: "", attachments: [restored] });
    env.mountCommittedFiber({
      composerAttachments: [restored],
      entries: [{ key: "restored:r1", title: "remote.png", lead: { type: "image", metadata: null }, open: null, onRemove: () => {} }],
      folded: false,
    });
    await flushTicks(6);
    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false, "unready restored image preserves native tray");

    composer.dispose();
  } finally {
    env.cleanup();
  }
});

test("Plan B: safe image removal verifies source array order against store, blocks stale Fiber or rapid cross-key clicks, and restores native tray on mismatch", async () => {
  const env = setupComposerDom({ width: 520 });
  try {
    const quote1 = makeQuote("q", "q", "https://paseo.test/h/srv_local/workspace/ws-1");
    const imgA = makeLocalImage("a", "a.png", 512);
    const imgB = makeLocalImage("b", "b.png", 512);
    const scope = "srv_local\0ag-1";
    const { host, setDraft } = makeDraftHost({ [scope]: { text: "", attachments: [quote1, imgA, imgB] } });

    const removed: string[] = [];
    const entries: NativeCompactEntry[] = [
      { key: "image:a", title: "a.png", lead: { type: "image", metadata: imgA.metadata }, open: { type: "image", metadata: imgA.metadata }, onRemove: () => removed.push("a") },
      { key: "image:b", title: "b.png", lead: { type: "image", metadata: imgB.metadata }, open: { type: "image", metadata: imgB.metadata }, onRemove: () => removed.push("b") },
      { key: `${quote1.pluginId}:${quote1.sourceId}:${quote1.item.id}`, title: quote1.item.title, lead: { type: "icon" }, open: null, onRemove: () => {} },
    ];
    env.mountCommittedFiber({
      composerAttachments: [quote1, imgA, imgB],
      entries,
      folded: true,
      renderedSrcByKey: { "image:a": "blob:a", "image:b": "blob:b" },
    });

    const composer = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => env.imageHost,
    });
    await flushTicks(6);

    const chipHost = env.document.querySelector<HTMLElement>("[data-paseo-quote-chip]")!;
    const closeBtns = chipHost.shadowRoot!.querySelectorAll<HTMLButtonElement>(".img-wrap .card-close");
    assert.equal(closeBtns.length, 2);

    // Rapid cross-key clicks: first click runs, second click on different image is blocked by scope lock
    closeBtns[0]!.click();
    closeBtns[1]!.click();
    assert.deepEqual(removed, ["a"], "scope lock prevents rapid cross-key mis-delete");

    // Wait for lock timeout, then simulate store updated first ([imgA, imgB]) while Fiber still holds stale [quote1, imgA, imgB]
    await new Promise((resolve) => setTimeout(resolve, 180));
    setDraft(scope, { text: "", attachments: [imgA, imgB] });
    await flushTicks(4);

    const closeBtnA = env.document
      .querySelector<HTMLElement>("[data-paseo-quote-chip]")!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-image-key="image:a"] .card-close')!;
    closeBtnA.click();
    await flushTicks(4);

    assert.deepEqual(removed, ["a"], "stale Fiber mismatch aborts removal to avoid deleting wrong attachment");
    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false, "restores native tray on mismatch");

    composer.dispose();
  } finally {
    env.cleanup();
  }
});

test("Plan B: empty draft short-circuits before touching React Fiber and legacy fallback preserves native images when discoverImages fails", async () => {
  const env = setupComposerDom({ width: 520 });
  try {
    const scope = "srv_local\0ag-1";
    const { host, setDraft } = makeDraftHost({ [scope]: { text: "hello", attachments: [] } });
    let fiberTouched = false;
    Object.defineProperty(env.tray, "__reactFiber$test", {
      configurable: true,
      enumerable: true,
      get() {
        fiberTouched = true;
        return null;
      },
    });

    const composer = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => env.imageHost,
    });
    await flushTicks(6);
    assert.equal(fiberTouched, false, "empty draft must short-circuit before inspecting React Fiber");
    composer.dispose();

    // Legacy fallback when discoverImages fails: image-only draft leaves native tray untouched
    const img = makeLocalImage("legacy1", "legacy.png", 512);
    setDraft(scope, { text: "", attachments: [img] });
    const composerLegacy = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => { throw new Error("legacy host"); },
    });
    await flushTicks(6);
    assert.equal(env.document.querySelector("[data-paseo-quote-chip]"), null);
    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false, "legacy fallback preserves native image tray");
    composerLegacy.dispose();
  } finally {
    env.cleanup();
  }
});

test("P1-1 regression: staggered rejected previews and invalid URLs never loop-retry while visible", async () => {
  const env = setupComposerDom({ width: 520 });
  try {
    const img1 = makeLocalImage("fail1", "fail1.png", 512);
    const img2 = makeLocalImage("fail2", "fail2.png", 512);
    const imgBad = makeLocalImage("badurl", "bad.png", 512);
    const scope = "srv_local\0ag-1";
    const { host } = makeDraftHost({ [scope]: { text: "", attachments: [img1, img2, imgBad] } });

    const calls = new Map<string, number>();
    const imageHostWithFailingPool: ComposerImageHost = {
      ...env.imageHost,
      resolvePreviewUrl: (metadata) => {
        const id = (metadata as ComposerImageMetadata).id;
        calls.set(id, (calls.get(id) ?? 0) + 1);
        return new Promise<string>((resolve, reject) => {
          setTimeout(() => {
            if (id === "badurl") resolve("javascript:alert(1)");
            else reject(new Error(`failed ${id}`));
          }, id === "fail1" ? 5 : 10);
        });
      },
      releasePreviewUrl: async () => {},
    };

    // Mount Fiber WITHOUT native AttachmentChip nodes so fallback PreviewUrlPool is exercised.
    env.mountCommittedFiber({
      composerAttachments: [img1, img2, imgBad],
      entries: [img1, img2, imgBad].map((img) => ({
        key: `image:${img.metadata.id}`,
        title: img.metadata.fileName,
        lead: { type: "image", metadata: img.metadata },
        open: { type: "image", metadata: img.metadata },
        onRemove: () => {},
      })),
      folded: true,
      mountChipKeys: [],
    });

    const composer = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => imageHostWithFailingPool,
    });
    await new Promise((resolve) => setTimeout(resolve, 120));

    assert.equal(calls.get("fail1"), 1, "first rejected image must only attempt once");
    assert.equal(calls.get("fail2"), 1, "second rejected image must only attempt once");
    assert.equal(calls.get("badurl"), 1, "invalid URL image must only attempt once");
    composer.dispose();
  } finally {
    env.cleanup();
  }
});

test("P1-2 regression: missing Fiber snapshot on modern host never hides folded tray, and duplicate keys revoke local chip hiding", async () => {
  const env = setupComposerDom({ width: 520 });
  try {
    const quote1 = makeQuote("hello", "note", "https://paseo.test/h/srv_local/workspace/ws-1");
    const img1 = makeLocalImage("dup1", "dup1.png", 512);
    const scope = "srv_local\0ag-1";
    const { host, setDraft } = makeDraftHost({ [scope]: { text: "", attachments: [quote1] } });

    // Modern host detected, but Fiber is missing (unconfirmed) while folded tray holds quote + pending file
    env.tray.innerHTML = `<button type="button">2 个附件 摘要 ^</button>`;
    Reflect.deleteProperty(env.tray, "__reactFiber$test");

    const composer = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => env.imageHost,
    });
    await flushTicks(6);
    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false, "unconfirmed Fiber snapshot must NOT hide folded tray");

    // Duplicate entry key in expanded state must revoke local chip hiding for that key
    const quoteKey = `${quote1.pluginId}:${quote1.sourceId}:${quote1.item.id}`;
    setDraft(scope, { text: "", attachments: [quote1, img1] });
    env.mountCommittedFiber({
      composerAttachments: [quote1, img1],
      entries: [
        { key: "image:dup1", title: "dup1.png", lead: { type: "image", metadata: img1.metadata }, open: { type: "image", metadata: img1.metadata }, onRemove: () => {} },
        { key: "image:dup1", title: "dup1.png", lead: { type: "image", metadata: img1.metadata }, open: { type: "image", metadata: img1.metadata }, onRemove: () => {} },
        { key: quoteKey, title: quote1.item.title, lead: { type: "icon" }, open: null, onRemove: () => {} },
      ],
      folded: false,
      renderedSrcByKey: { "image:dup1": "blob:dup1" },
    });
    await flushTicks(6);
    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false);
    for (const dupChip of env.tray.querySelectorAll('[data-chip-key="image:dup1"]')) {
      assert.equal(dupChip.hasAttribute("data-paseo-quote-hidden"), false, "duplicate key must not hide local chip");
    }
    composer.dispose();
  } finally {
    env.cleanup();
  }
});

test("P1-3 regression: no-op onRemove timeout unlocks UI & restores native tray; throwing onRemove falls back immediately", async () => {
  const env = setupComposerDom({ width: 520 });
  try {
    const imgA = makeLocalImage("noopA", "a.png", 512);
    const imgB = makeLocalImage("noopB", "b.png", 512);
    const scope = "srv_local\0ag-1";
    const { host, setDraft } = makeDraftHost({ [scope]: { text: "", attachments: [imgA, imgB] } });

    env.mountCommittedFiber({
      composerAttachments: [imgA, imgB],
      entries: [
        { key: "image:noopA", title: "a.png", lead: { type: "image", metadata: imgA.metadata }, open: { type: "image", metadata: imgA.metadata }, onRemove: () => {} },
        { key: "image:noopB", title: "b.png", lead: { type: "image", metadata: imgB.metadata }, open: { type: "image", metadata: imgB.metadata }, onRemove: () => { throw new Error("sync failure"); } },
      ],
      folded: true,
      renderedSrcByKey: { "image:noopA": "blob:a", "image:noopB": "blob:b" },
    });

    const composer = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => env.imageHost,
    });
    await flushTicks(6);
    assert.ok(env.tray.hasAttribute("data-paseo-quote-hidden"));

    // Click no-op remove on A: wait past 160ms timeout without modifying draft -> UI must unlock & native tray must become visible
    const closeA = env.document.querySelector<HTMLElement>("[data-paseo-quote-chip]")!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-image-key="image:noopA"] .card-close')!;
    closeA.click();
    await new Promise((resolve) => setTimeout(resolve, 230));

    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false, "timeout with unchanged draft restores native tray");

    // Reset with a fresh draft signature to test synchronous throw fallback
    const imgC = makeLocalImage("throwC", "c.png", 512);
    setDraft(scope, { text: "", attachments: [imgC] });
    env.mountCommittedFiber({
      composerAttachments: [imgC],
      entries: [
        { key: "image:throwC", title: "c.png", lead: { type: "image", metadata: imgC.metadata }, open: { type: "image", metadata: imgC.metadata }, onRemove: () => { throw new Error("sync boom"); } },
      ],
      folded: false,
      renderedSrcByKey: { "image:throwC": "blob:c" },
    });
    await flushTicks(6);
    assert.ok(env.tray.hasAttribute("data-paseo-quote-hidden"));

    const closeC = env.document.querySelector<HTMLElement>("[data-paseo-quote-chip]")!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-image-key="image:throwC"] .card-close')!;
    closeC.click();
    await flushTicks(4);
    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false, "sync throw in onRemove immediately restores native tray");

    composer.dispose();
  } finally {
    env.cleanup();
  }
});

test("P1-4 regression: 25 images + quote in compact viewport exposes unified scrollable preview-body, working pagination, last image actions, and reachable quotes", async () => {
  const env = setupComposerDom({ width: 320 });
  try {
    const imgs = Array.from({ length: 25 }, (_, i) => makeLocalImage(`img-${i + 1}`, `photo-${i + 1}.png`, 1024));
    const quote1 = makeQuote("important excerpt", "my comment", "https://paseo.test/h/srv_local/workspace/ws-1");
    const scope = "srv_local\0ag-1";
    const allAttachments = [...imgs, quote1];
    const { host } = makeDraftHost({ [scope]: { text: "", attachments: allAttachments } });

    const openedKeys: string[] = [];
    const removedKeys: string[] = [];
    const renderedSrcByKey: Record<string, string> = {};
    const entries: NativeCompactEntry[] = [
      ...imgs.map((img) => {
        const key = `image:${img.metadata.id}`;
        renderedSrcByKey[key] = `blob:${img.metadata.id}`;
        return {
          key,
          title: img.metadata.fileName,
          lead: { type: "image", metadata: img.metadata },
          open: { type: "image", metadata: img.metadata },
          onRemove: () => removedKeys.push(key),
        };
      }),
      {
        key: `${quote1.pluginId}:${quote1.sourceId}:${quote1.item.id}`,
        title: quote1.item.title,
        lead: { type: "icon" },
        open: null,
        onRemove: () => {},
      },
    ];
    env.mountCommittedFiber({
      composerAttachments: allAttachments,
      entries,
      folded: true,
      renderedSrcByKey,
      onOpen: (entry) => openedKeys.push(entry.key),
    });

    const composer = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => env.imageHost,
    });
    await flushTicks(6);

    const chipHost = env.document.querySelector<HTMLElement>("[data-paseo-quote-chip]")!;
    chipHost.shadowRoot!.querySelector<HTMLButtonElement>(".overflow")!.click();
    await flushTicks(4);

    const previewEl = env.document.querySelector<HTMLElement>("[data-paseo-quote-preview]")!;
    const shadow = previewEl.shadowRoot!;
    const body = shadow.querySelector<HTMLElement>(".preview-body");
    assert.ok(body, "unified scrollable .preview-body exists");
    assert.ok(body.contains(shadow.querySelector(".preview-images")), "images section lives inside scrollable preview-body");
    assert.ok(body.contains(shadow.querySelector(".entries")), "quote entries live inside scrollable preview-body");
    assert.equal(shadow.querySelectorAll(".preview-img-wrap").length, 16, "page 1 renders 16 images");
    assert.equal(shadow.querySelector<HTMLElement>(".pager")!.hidden, false, "pager is visible for 25 images");
    assert.equal(shadow.querySelectorAll(".entry").length, 1, "quote entry is rendered and reachable");

    // Advance to page 2 -> 9 remaining images including img-25
    shadow.querySelector<HTMLButtonElement>('[data-action="next-page"]')!.click();
    await flushTicks(4);
    assert.equal(shadow.querySelectorAll(".preview-img-wrap").length, 9, "page 2 renders remaining 9 images");
    const lastImgWrap = shadow.querySelector<HTMLElement>('[data-image-key="image:img-25"]');
    assert.ok(lastImgWrap, "25th image is reachable on page 2");

    // Click last image to open lightbox -> closes preview and opens native lightbox for img-25
    lastImgWrap.querySelector<HTMLButtonElement>(".preview-img-card")!.click();
    assert.equal(env.document.querySelector("[data-paseo-quote-preview]"), null);
    assert.deepEqual(openedKeys, ["image:img-25"]);

    // Re-open, go to page 2, click remove on img-25
    chipHost.shadowRoot!.querySelector<HTMLButtonElement>(".overflow")!.click();
    await flushTicks(4);
    const preview2 = env.document.querySelector<HTMLElement>("[data-paseo-quote-preview]")!.shadowRoot!;
    preview2.querySelector<HTMLButtonElement>('[data-action="next-page"]')!.click();
    await flushTicks(4);
    preview2.querySelector<HTMLButtonElement>('[data-image-key="image:img-25"] .card-close')!.click();
    assert.deepEqual(removedKeys, ["image:img-25"]);

    composer.dispose();
  } finally {
    env.cleanup();
  }
});

test("Legacy fallback P1 regression: shared attachment-line with composer-pending-file-attachment never hides pending sibling or ancestors", async () => {
  const env = setupComposerDom({ width: 520 });
  try {
    const quote1 = makeQuote("shared row quote", "note", "https://paseo.test/h/srv_local/workspace/ws-1");
    const scope = "srv_local\0ag-1";
    const { host } = makeDraftHost({ [scope]: { text: "", attachments: [quote1] } });

    // Nested 0.23.0-like expanded DOM under legacy fallback (discoverImages rejects):
    // tray > attachment-line > visible row > [matching quote pill, composer-pending-file-attachment]
    env.tray.innerHTML = `
      <div data-testid="attachment-line">
        <div class="visible-row" aria-hidden="false">
          <div data-testid="composer-plugin-resource-attachment-pill">quote-${quote1.item.id}</div>
          <div data-testid="composer-pending-file-attachment">uploading.pdf</div>
        </div>
      </div>
    `;
    const composer = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => { throw new Error("legacy host"); },
    });
    await flushTicks(6);

    const quotePill = env.tray.querySelector<HTMLElement>('[data-testid="composer-plugin-resource-attachment-pill"]')!;
    const pendingPill = env.tray.querySelector<HTMLElement>('[data-testid="composer-pending-file-attachment"]')!;
    const visibleRow = env.tray.querySelector<HTMLElement>(".visible-row")!;
    const line = env.tray.querySelector<HTMLElement>('[data-testid="attachment-line"]')!;

    assert.ok(quotePill.hasAttribute("data-paseo-quote-hidden"), "confirmed quote pill itself is hidden");
    assert.equal(pendingPill.hasAttribute("data-paseo-quote-hidden"), false, "pending attachment stays visible");
    assert.equal(visibleRow.hasAttribute("data-paseo-quote-hidden"), false, "shared row ancestor stays visible");
    assert.equal(line.hasAttribute("data-paseo-quote-hidden"), false, "attachment-line stays visible");
    assert.equal(env.tray.hasAttribute("data-paseo-quote-hidden"), false, "tray stays visible");

    composer.dispose();
  } finally {
    env.cleanup();
  }
});

test("PreviewUrlPool P2 regression: retain freeing settled budget wakes deferred page-2 previews without manual resize", async () => {
  const env = setupComposerDom({ width: 205 });
  try {
    const imgs = Array.from({ length: 18 }, (_, i) => makeLocalImage(`big-${i}`, `big-${i}.png`, 16 * 1024 * 1024));
    const scope = "srv_local\0ag-1";
    const { host } = makeDraftHost({ [scope]: { text: "", attachments: imgs } });

    const resolvedIds: string[] = [];
    const releasedUrls: string[] = [];
    const imageHostWithTightPool: ComposerImageHost = {
      ...env.imageHost,
      resolvePreviewUrl: async (metadata) => {
        const id = (metadata as ComposerImageMetadata).id;
        resolvedIds.push(id);
        return `blob:${id}`;
      },
      releasePreviewUrl: async ({ url }) => {
        releasedUrls.push(url);
      },
    };

    env.mountCommittedFiber({
      composerAttachments: imgs,
      entries: imgs.map((img) => ({
        key: `image:${img.metadata.id}`,
        title: img.metadata.fileName,
        lead: { type: "image", metadata: img.metadata },
        open: { type: "image", metadata: img.metadata },
        onRemove: () => {},
      })),
      folded: true,
      mountChipKeys: [],
    });

    const composer = installQuoteComposer({
      owner,
      discover: async () => host,
      discoverImages: async () => imageHostWithTightPool,
    });
    await flushTicks(8);

    const chipHost = env.document.querySelector<HTMLElement>("[data-paseo-quote-chip]")!;
    chipHost.shadowRoot!.querySelector<HTMLButtonElement>(".overflow")!.click();
    await flushTicks(8);

    // Page 1 fills 48 MiB budget (3 * 16 MiB = big-0, big-1, big-2). Switch to page 2 (big-16, big-17).
    const previewEl = env.document.querySelector<HTMLElement>("[data-paseo-quote-preview]")!;
    previewEl.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="next-page"]')!.click();
    await flushTicks(10);

    const page2Imgs = Array.from(previewEl.shadowRoot!.querySelectorAll<HTMLImageElement>(".preview-img-card .img-thumb"));
    assert.equal(page2Imgs.length, 2);
    assert.equal(page2Imgs[0]!.getAttribute("src"), "blob:big-16", "page 2 first image wakes and loads automatically after retain frees page 1 budget");
    assert.equal(page2Imgs[1]!.getAttribute("src"), "blob:big-17", "page 2 second image wakes and loads automatically");
    assert.ok(releasedUrls.includes("blob:big-1") && releasedUrls.includes("blob:big-2"));

    composer.dispose();
  } finally {
    env.cleanup();
  }
});
