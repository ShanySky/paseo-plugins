import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { z } from "zod";
import {
  bindComposer,
  bindingStatus,
  composerCard,
  discoverDraftHost,
  discoverInstallationOwner,
  installationOwnerSchema,
  isComposerInput,
  isComposerInputLocked,
  readComposerInputText,
  readQuotes,
  type DraftHost,
  type DraftInput,
  type QuoteAttachment,
} from "../client/host-draft-bridge";
import { installQuoteComposer } from "../client/quote-composer";
import { discoverSentNative } from "../client/sent-native";
import { discoverSourceHost } from "../client/host-source-bridge";
import { createSettingsLanguage } from "../client/settings-language";

const fixtureOwner = installationOwnerSchema.parse({ hostId: "fixture-host" });
const settle = async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

const GLOBAL_KEYS = [
  "window",
  "document",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLTextAreaElement",
  "HTMLButtonElement",
  "MutationObserver",
  "DOMRect",
  "getComputedStyle",
  "fetch",
  "__r",
] as const;

function saveGlobals(): () => void {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  return () => {
    for (const [key, desc] of saved) {
      if (desc === undefined) Reflect.deleteProperty(globalThis, key);
      else Object.defineProperty(globalThis, key, desc);
    }
  };
}

function setupPromptEditorDom(options?: {
  editorHtml?: string;
  editorAttrs?: string;
  scripts?: string[];
  extraBodyHtml?: string;
}) {
  const restoreGlobals = saveGlobals();
  const scriptsHtml = (options?.scripts ?? [])
    .map((src) => `<script src="${src}"></script>`)
    .join("");
  const editorAttrs =
    options?.editorAttrs ??
    `class="paseo-prompt-editor" data-prompt-editor="" contenteditable="true" data-empty=""`;
  const editorHtml = options?.editorHtml ?? `<p><br></p>`;
  const dom = new JSDOM(
    `<html><head></head><body>${options?.extraBodyHtml ?? ""}<div data-testid="workspace-pane-one"><div data-testid="workspace-tab-agent_agent-one" aria-selected="true"></div><div data-testid="agent-chat-scroll"><p id="selection">Paseo 0.23.0 选区原文内容</p></div><div data-testid="message-input-root"><div id="presentation"><div id="wrapper" style="display:flex;flex-direction:column;border:1px solid #444;border-radius:12px;background:rgb(255,255,255)"><div data-testid="composer-attachment-tray"><div data-testid="composer-plugin-resource-attachment-pill">1 attachment</div></div><div ${editorAttrs}>${editorHtml}</div></div></div></div></div>${scriptsHtml}</body></html>`,
    { pretendToBeVisual: true, url: "https://app.paseo.test/h/fixture-host/workspace/workspace-one" },
  );
  const { window } = dom;
  Object.assign(globalThis, {
    window,
    document: window.document,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    HTMLButtonElement: window.HTMLButtonElement,
    MutationObserver: window.MutationObserver,
    DOMRect: window.DOMRect,
    getComputedStyle: window.getComputedStyle.bind(window),
  });
  window.document.querySelector<HTMLElement>('[data-testid="workspace-pane-one"]')!.getBoundingClientRect = () =>
    new window.DOMRect(0, 0, window.innerWidth, window.innerHeight);
  window.HTMLElement.prototype.getClientRects = function () {
    const values = [{ left: 10, top: 10, bottom: 40, right: 100, width: 90, height: 30, x: 10, y: 10, toJSON: () => ({}) }];
    return Object.assign(values, { item: (index: number) => values[index] ?? null });
  };
  const rangeRect = new window.DOMRect(10, 10, 90, 30);
  window.Range.prototype.getClientRects = () => Object.assign([rangeRect], { item: () => rangeRect });
  window.Range.prototype.getBoundingClientRect = () => rangeRect;
  const editor = window.document.querySelector<HTMLElement>("[data-prompt-editor]")!;
  const anchor = window.document.querySelector<HTMLElement>("#selection")!;
  const wrapper = window.document.querySelector<HTMLElement>("#wrapper")!;
  const cleanup = () => {
    dom.window.close();
    restoreGlobals();
  };
  return { dom, editor, anchor, wrapper, cleanup };
}

function createFakeDraftHost(): {
  host: DraftHost;
  drafts: Map<string, DraftInput>;
  key: (hostId: string, agentId: string) => string;
} {
  const drafts = new Map<string, DraftInput>();
  const listeners = new Set<() => void>();
  const key = (hostId: string, agentId: string) => `${hostId}::${agentId}`;
  const host: DraftHost = {
    key,
    hasAgent: (hostId, agentId) => hostId === fixtureOwner.hostId && agentId === "agent-one",
    hydrate: async () => {},
    read: (k) => drafts.get(k),
    save: (k, input) => {
      drafts.set(k, structuredClone(input));
      for (const listener of listeners) listener();
    },
    flush: async () => {},
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    validateAttachment: (_attachment: QuoteAttachment) => {},
  };
  return { host, drafts, key };
}

function stubFetchByPath(scriptsByPath: Record<string, string>) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.signal?.aborted) throw new Error("aborted");
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = scriptsByPath[url.pathname];
    return { ok: Boolean(body), text: async () => body ?? "" } as Response;
  }) as typeof fetch;
}

test("discoverInstallationOwner skips 0.23.0 __common chunk referencing pluginRegistry and resolves index chunk", async () => {
  const { cleanup } = setupPromptEditorDom({
    scripts: [
      "/_expo/static/js/web/__expo-metro-runtime.js",
      "/_expo/static/js/web/__common-611be65c.js",
      "/_expo/static/js/web/__false-positive-both.js",
      "/_expo/static/js/web/index-1de251c2.js",
    ],
  });
  try {
    const paseo = { marker: "host-paseo" };
    const pluginRegistry = {
      getSnapshot: () => [{ serverId: "srv_remote_023", paseo }],
      subscribe: () => () => {},
    };
    stubFetchByPath({
      "/_expo/static/js/web/__expo-metro-runtime.js": `var __r=function(){};`,
      "/_expo/static/js/web/__common-611be65c.js": `__d(function(g,r,i,a,m,e,d){e.usePluginListing=function(t){return r(d[0]).useHostFeature(t,"pluginRegistry")}},12,[1]);`,
      "/_expo/static/js/web/__false-positive-both.js": `__d(function(g,r,i,a,m,e,d){console.log("pluginRegistry","useInstalledPlugins")},99,[]);`,
      "/_expo/static/js/web/index-1de251c2.js": `__d(function(g,r,i,a,m,e,d){Object.defineProperty(e,"pluginRegistry",{get:function(){return n}});e.useInstalledPlugins=function(){}},803,[]);`,
    });
    Reflect.set(globalThis, "__r", (id: number) => {
      assert.equal(id, 803);
      return { pluginRegistry };
    });

    const owner = await discoverInstallationOwner({
      client: { paseo },
      signal: new AbortController().signal,
    });
    assert.equal(owner.hostId, "srv_remote_023");

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      discoverInstallationOwner({ client: { paseo }, signal: aborted.signal }),
      /已关闭/,
    );
  } finally {
    cleanup();
  }
});

test("discoverDraftHost, discoverSentNative, discoverSourceHost, and discoverI18n skip non-matching earlier chunks and resolve index chunk", async () => {
  const { dom, cleanup } = setupPromptEditorDom({
    scripts: [
      "/_expo/static/js/web/__common.js",
      "/_expo/static/js/web/index.js",
      "/_expo/static/js/web/__common-after.js",
    ],
  });
  try {
    const UserMessageFn = function UserMessage(props: Record<string, unknown>) {
      return [
        props.serverId,
        props.agentId,
        props.messageId,
        props.message,
        props.images,
        props.attachments,
        props.isPending,
        "user-message",
        "user-message-trailing-row",
      ];
    };
    const UserMessage = { $$typeof: Symbol.for("react.memo"), type: UserMessageFn };
    const CompactMessageAttachments = function CompactMessageAttachments(props: Record<string, unknown>) {
      return [props.images, props.attachments, "CompactAttachments"];
    };
    let i18nLanguage = "zh-CN";
    const i18nListeners = new Set<() => void>();
    const i18nInstance = {
      get language() {
        return i18nLanguage;
      },
      on: (_event: string, cb: () => void) => {
        i18nListeners.add(cb);
      },
      off: (_event: string, cb: () => void) => {
        i18nListeners.delete(cb);
      },
    };
    const passthroughSchema = { safeParse: (value: unknown) => ({ success: true, data: value }) };
    const draftState = {
      getDraftInput: () => undefined,
      hydrateDraftInput: async () => {},
      saveDraftInput: () => {},
    };

    const indexBundle = [
      `__d(function(g,r,i,a,m,e,d){e.useDraftStore=s;e.flushDraftPersistStorage=f},2315,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.CanonicalDraftInputSchema=c;e.editDraftRecordText=t},2319,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.buildDraftStoreKey=k;e.buildNewWorkspaceDraftKey=n},2154,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.createPluginResourceAttachment=a;e.togglePluginResourceAttachment=b;e.pluginResourceAttachmentToAgentAttachment=c},2321,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.useSessionStore=s;e.normalizeWorkspaceDescriptor=n},669,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.UserMessage=u;e.AssistantMessage=a;e.MessageOuterSpacingProvider=p;e.STREAM_METADATA_FONT_SIZE=12},4358,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.CompactMessageAttachments=c},4362,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.parseHostWorkspaceRouteFromPathname=p;e.decodeWorkspaceIdFromPathSegment=d},1688,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.normalizeWorkspaceOpaqueId=n;e.resolveWorkspaceMapKeyByIdentity=r},386,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.buildWorkspaceTabPersistenceKey=b},2155,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.selectWorkspaceDirectory=a;e.selectWorkspaceExists=b},2348,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.useWorkspaceLayoutStore=a;e.collectAllTabs=b;e.findPaneById=c},789,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.PaneProvider=a;e.usePaneContext=b;e.PaneFocusProvider=c},2358,[]);`,
      `__d(function(g,r,i,a,m,e,d){e.getI18n=g;e.useTranslation=u;e.I18nextProvider=p},737,[]);`,
    ].join("\n");

    stubFetchByPath({
      "/_expo/static/js/web/__common.js": `__d(function(g,r,i,a,m,e,d){console.log("flushDraftPersistStorage","MessageOuterSpacingProvider","useWorkspaceLayoutStore","getI18n")},1,[]);`,
      "/_expo/static/js/web/index.js": indexBundle,
      "/_expo/static/js/web/__common-after.js": `__d(function(g,r,i,a,m,e,d){console.log("MessageOuterSpacingProvider")},2,[]);`,
    });

    const modules: Record<number, unknown> = {
      2315: {
        useDraftStore: { getState: () => draftState, subscribe: () => () => {} },
        flushDraftPersistStorage: async () => {},
      },
      2319: { CanonicalDraftInputSchema: passthroughSchema, editDraftRecordText: () => {} },
      2154: {
        buildDraftStoreKey: ({ serverId, agentId }: { serverId: string; agentId: string }) => `${serverId}::${agentId}`,
        buildNewWorkspaceDraftKey: () => "new",
      },
      2321: {
        PluginResourceComposerAttachmentSchema: passthroughSchema,
        pluginResourceAttachmentToAgentAttachment: (att: QuoteAttachment) => ({
          type: "text",
          mimeType: "text/plain",
          text: att.item.text,
        }),
      },
      669: {
        useSessionStore: {
          getState: () => ({ sessions: {} }),
          subscribe: () => () => {},
        },
      },
      4358: {
        UserMessage,
        AssistantMessage: () => null,
        MessageOuterSpacingProvider: () => null,
        STREAM_METADATA_FONT_SIZE: 12,
      },
      4362: { CompactMessageAttachments },
      1688: { parseHostWorkspaceRouteFromPathname: () => ({ serverId: fixtureOwner.hostId, workspaceId: "ws-1" }) },
      386: { resolveWorkspaceMapKeyByIdentity: () => "ws-1" },
      2155: { buildWorkspaceTabPersistenceKey: () => "ws-key" },
      2348: { selectWorkspaceDirectory: () => "/tmp" },
      789: {
        useWorkspaceLayoutStore: {
          getState: () => ({ layoutByWorkspace: {}, sheetsByWorkspace: {} }),
          subscribe: () => () => {},
        },
        collectAllTabs: () => [],
        findPaneById: () => null,
      },
      2358: { PaneProvider: () => null },
      737: { getI18n: () => i18nInstance },
    };
    Reflect.set(globalThis, "__r", (id: number) => {
      if (!(id in modules)) throw new Error(`Unexpected module id ${id}`);
      return modules[id];
    });

    const draftHost = await discoverDraftHost(new AbortController().signal);
    assert.equal(draftHost.key("fixture-host", "agent-one"), "fixture-host::agent-one");

    const sent = await discoverSentNative(new AbortController().signal);
    assert.equal(sent.kind, "compact");
    assert.equal(sent.user, UserMessage);

    const sourceHost = await discoverSourceHost({ owner: fixtureOwner, signal: new AbortController().signal });
    sourceHost.dispose();

    const language = createSettingsLanguage();
    try {
      await settle();
      await settle();
      assert.equal(language.getSnapshot(), "zh");
    } finally {
      language.dispose();
    }

    // Preserve real compact inspect error even when a later chunk matches the prefilter string.
    modules[4362] = { CompactMessageAttachments: function broken() { return null; } };
    await assert.rejects(discoverSentNative(new AbortController().signal), /原生消息组件已变化/);
    assert.ok(dom.window.document.scripts.length === 3);

    // Abort signal rejects cleanly without hanging.
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(discoverDraftHost(abort.signal), /aborted|已关闭/);
  } finally {
    cleanup();
  }
});

test("0.23.0 readComposerInputText preserves single LF across <p>, ignores browser innerText double-LF and <br>, and restores data-token-source", async () => {
  const { dom, editor, anchor, wrapper, cleanup } = setupPromptEditorDom({
    editorAttrs: `class="paseo-prompt-editor" data-prompt-editor="" contenteditable="true"`,
    editorHtml: `<p>第一行 <span data-token-source="@&quot;src/abc.ts&quot;" contenteditable="false"><span data-testid="prompt-token-pill">abc.ts</span></span> 结束</p><p><br class="ProseMirror-trailingBreak"></p><p>第三行</p>`,
  });
  const { host, drafts, key } = createFakeDraftHost();

  try {
    // Simulate real browser innerText behavior: adjacent block <p> produces double LF and drops data-token-source.
    Object.defineProperty(editor, "innerText", {
      configurable: true,
      get: () => "第一行 abc.ts 结束\n\n\n\n第三行",
    });

    assert.equal(isComposerInput(editor), true);
    assert.equal(composerCard(editor), wrapper);
    assert.equal(isComposerInputLocked(editor), false);
    assert.equal(readComposerInputText(editor), '第一行 @"src/abc.ts" 结束\n\n第三行');

    editor.setAttribute("data-empty", "");
    assert.equal(readComposerInputText(editor), "");
    editor.removeAttribute("data-empty");

    const binding = bindComposer(editor, anchor, "agent-one");
    assert.ok(binding, "0.23.0 [data-prompt-editor] must bind cleanly");
    assert.equal(bindingStatus(binding), "ready");

    editor.setAttribute("aria-readonly", "true");
    assert.equal(isComposerInputLocked(editor), true);
    assert.equal(bindingStatus(binding), "locked");
    editor.removeAttribute("aria-readonly");

    editor.setAttribute("contenteditable", "false");
    assert.equal(isComposerInputLocked(editor), true);
    assert.equal(bindingStatus(binding), "locked");
    editor.setAttribute("contenteditable", "true");
    assert.equal(bindingStatus(binding), "ready");

    const composer = installQuoteComposer({
      owner: fixtureOwner,
      discover: async () => host,
    });
    try {
      await settle();
      const range = dom.window.document.createRange();
      range.selectNodeContents(anchor);
      const outcome = await composer.add({
        composer: editor,
        anchor,
        agentId: "agent-one",
        formattedText: "> Paseo 0.23.0 选区原文内容",
        preview: "Paseo 0.23.0 选区原文内容",
        sourceRange: range,
        openComment: true,
        focusComposer: false,
      });
      assert.equal(outcome.kind, "committed");
      const savedDraft = drafts.get(key(fixtureOwner.hostId, "agent-one"));
      assert.equal(savedDraft?.text, '第一行 @"src/abc.ts" 结束\n\n第三行');
      assert.equal(readQuotes(savedDraft).length, 1);

      const nativeTray = wrapper.querySelector<HTMLElement>('[data-testid="composer-attachment-tray"]')!;
      if (outcome.kind === "committed") {
        nativeTray.innerHTML = `<div data-testid="composer-plugin-resource-attachment-pill">quote-${outcome.ref.id}</div>`;
      }
      await settle();
      const chipHost = wrapper.querySelector<HTMLElement>("[data-paseo-quote-chip]");
      assert.ok(chipHost, "horizontal quote card tray must mount inside composer card for [data-prompt-editor]");
      assert.equal(chipHost.shadowRoot?.querySelectorAll(".card").length, 1);
      assert.ok(nativeTray.hasAttribute("data-paseo-quote-hidden"), "confirmed quote-only native attachment tray must stay concealed");
    } finally {
      composer.dispose();
    }
  } finally {
    cleanup();
  }
});

test("0.23.0 selection toolbar tracks live lock changes, multi-pane readActiveWebAgentId picks [data-prompt-editor] pane, and locked async add never traps comment box", async () => {
  const { dom, editor, anchor, cleanup } = setupPromptEditorDom({
    scripts: [
      "/_expo/static/js/web/__common-611be65c.js",
      "/_expo/static/js/web/index-1de251c2.js",
    ],
    extraBodyHtml: `<div data-testid="workspace-pane-other"><div data-testid="workspace-tab-agent_agent-other" aria-selected="true"></div></div>`,
  });
  let remove: (() => void) | null = null;
  const hydrateGate: { release: (() => void) | null } = { release: null };
  let holdHydrate = false;

  try {
    const { host: baseHost, drafts, key } = createFakeDraftHost();
    const host: DraftHost = {
      ...baseHost,
      hydrate: async (k) => {
        if (holdHydrate) {
          await new Promise<void>((resolve) => {
            hydrateGate.release = resolve;
          });
        }
        await baseHost.hydrate(k);
      },
    };
    const paseo = { marker: "paseo-023" };
    const pluginRegistry = {
      getSnapshot: () => [{ serverId: fixtureOwner.hostId, paseo }],
      subscribe: () => () => {},
    };
    stubFetchByPath({
      "/_expo/static/js/web/__common-611be65c.js": `__d(function(g,r,i,a,m,e,d){e.usePluginListing=function(t){return r(d[0]).useHostFeature(t,"pluginRegistry")}},12,[1]);`,
      "/_expo/static/js/web/index-1de251c2.js": `__d(function(g,r,i,a,m,e,d){Object.defineProperty(e,"pluginRegistry",{get:function(){return n}});e.useInstalledPlugins=function(){}},803,[]);`,
    });
    Reflect.set(globalThis, "__r", (id: number) => {
      if (id === 803) return { pluginRegistry };
      throw new Error(`Unexpected module id ${id}`);
    });

    const bundled = await build({
      entryPoints: [fileURLToPath(new URL("../client/web.ts", import.meta.url))],
      bundle: true,
      write: false,
      platform: "node",
      format: "cjs",
      external: ["react-native", "./quote-composer", "./sent-quotes"],
    });
    const mod = { exports: {} };
    const nativeRequire = createRequire(import.meta.url);
    compileFunction(bundled.outputFiles[0]!.text, ["require", "module", "exports"])(
      (name: string) => {
        if (name === "react-native") return { Platform: { OS: "web" } };
        if (name === "./quote-composer") {
          return {
            installQuoteComposer: (options: Parameters<typeof installQuoteComposer>[0]) =>
              installQuoteComposer({ ...options, discover: async () => host }),
          };
        }
        if (name === "./sent-quotes") return { installSentQuotes: () => () => {} };
        return nativeRequire(name);
      },
      mod,
      mod.exports,
    );
    const { installSelectionBar, readActiveWebAgentId } = z
      .object({
        installSelectionBar: z.custom<(client: { paseo: unknown; openPanel: (...args: unknown[]) => void }) => () => void>(
          (value) => typeof value === "function",
        ),
        readActiveWebAgentId: z.custom<() => string | null>((value) => typeof value === "function"),
      })
      .parse(mod.exports);

    remove = installSelectionBar({ paseo, openPanel() {} });
    await settle();
    await settle();

    // Two visible agent tabs exist; only workspace-pane-one has a visible [data-prompt-editor].
    assert.equal(readActiveWebAgentId(), "agent-one");

    const range = dom.window.document.createRange();
    range.selectNodeContents(anchor);
    dom.window.getSelection()?.removeAllRanges();
    dom.window.getSelection()?.addRange(range);
    anchor.dispatchEvent(new dom.window.Event("pointerup", { bubbles: true }));
    await settle();

    const toolbarHost = dom.window.document.querySelector<HTMLElement>("[data-paseo-quote]");
    assert.ok(toolbarHost, "selection toolbar host must be mounted");
    assert.equal(toolbarHost.style.display, "block");
    const quoteBtn = toolbarHost.shadowRoot?.querySelector<HTMLButtonElement>('[data-action="quote"]');
    assert.ok(quoteBtn);
    assert.equal(quoteBtn.disabled, false);

    // P1-2 case A: toggle lock AFTER toolbar is already open, WITHOUT dispatching another pointerup.
    editor.setAttribute("aria-readonly", "true");
    await settle();
    assert.equal(quoteBtn.disabled, true, "open toolbar quote button must disable immediately on aria-readonly");
    quoteBtn.click();
    await settle();
    assert.equal(dom.window.document.querySelector("[data-paseo-quote-editor]"), null, "locked toolbar click must not open comment box");

    editor.removeAttribute("aria-readonly");
    await settle();
    assert.equal(quoteBtn.disabled, false, "open toolbar quote button must re-enable after unlock");

    editor.setAttribute("contenteditable", "false");
    await settle();
    assert.equal(quoteBtn.disabled, true, "open toolbar quote button must disable immediately on contenteditable=false");
    editor.setAttribute("contenteditable", "true");
    await settle();
    assert.equal(quoteBtn.disabled, false);

    // P1-2 case B: mid-flight lock with NON-EMPTY comment retains comment & same-ID retry across Enter/Escape/button/outside, then commits on retry after unlock.
    holdHydrate = true;
    quoteBtn.click();
    await settle();
    const commentHost = dom.window.document.querySelector<HTMLElement>("[data-paseo-quote-editor]");
    assert.ok(commentHost, "comment box opens while async add is in flight");
    const commentField = commentHost.querySelector<HTMLTextAreaElement>("textarea")!;
    commentField.value = "不可丢失的评论";
    commentField.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    commentHost.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    editor.setAttribute("aria-readonly", "true");
    hydrateGate.release?.();
    holdHydrate = false;
    await settle();
    await settle();
    assert.equal(readQuotes(drafts.get(key(fixtureOwner.hostId, "agent-one"))).length, 0);
    const retryBtn = commentHost.shadowRoot?.querySelector<HTMLButtonElement>('[data-action="retry"]');
    assert.equal(commentHost.isConnected, true, "non-empty comment must stay open on mid-flight lock add-error");
    assert.equal(retryBtn?.hidden, false, "mid-flight lock failure must expose retry instead of sticking in adding");
    assert.equal(commentField.value, "不可丢失的评论");

    // Repeated Enter / Escape / finish button while non-empty in add-error must NOT discard the comment.
    commentHost.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    commentHost.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    commentHost.shadowRoot?.querySelector<HTMLButtonElement>('[data-action="finish"]')?.click();
    await settle();
    assert.equal(commentHost.isConnected, true, "dismissals must not silently drop non-empty comment in add-error");

    // Unlock and retry -> commits quote with preserved comment and closes editor.
    editor.removeAttribute("aria-readonly");
    retryBtn!.click();
    await settle();
    await settle();
    const committedQuotes = readQuotes(drafts.get(key(fixtureOwner.hostId, "agent-one")));
    assert.equal(committedQuotes.length, 1);
    assert.equal(committedQuotes[0]!.item.subtitle, "不可丢失的评论");
    assert.equal(dom.window.document.querySelector("[data-paseo-quote-editor]"), null);

    // P1-2 case C: mid-flight lock with EMPTY comment enters add-error and IS dismissible with Escape.
    dom.window.getSelection()?.removeAllRanges();
    dom.window.getSelection()?.addRange(range);
    anchor.dispatchEvent(new dom.window.Event("pointerup", { bubbles: true }));
    await settle();
    holdHydrate = true;
    quoteBtn.click();
    await settle();
    const emptyErrHost = dom.window.document.querySelector<HTMLElement>("[data-paseo-quote-editor]")!;
    editor.setAttribute("aria-readonly", "true");
    hydrateGate.release?.();
    holdHydrate = false;
    await settle();
    await settle();
    assert.equal(emptyErrHost.isConnected, true);
    emptyErrHost.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    assert.equal(dom.window.document.querySelector("[data-paseo-quote-editor]"), null, "Escape must dismiss empty add-error box");
    editor.removeAttribute("aria-readonly");
  } finally {
    remove?.();
    cleanup();
  }
});

test("0.23.0 empty create dismissal when composer locks between save and flush preserves retry-delete instead of leaving orphan quote", async () => {
  const { dom, editor, anchor, cleanup } = setupPromptEditorDom();
  const { host: baseHost, drafts, key } = createFakeDraftHost();
  const flushGate: { release: (() => void) | null } = { release: null };
  let holdFlush = false;
  const host: DraftHost = {
    ...baseHost,
    flush: async () => {
      if (holdFlush) {
        await new Promise<void>((resolve) => {
          flushGate.release = resolve;
        });
      }
      await baseHost.flush();
    },
  };
  const composer = installQuoteComposer({
    owner: fixtureOwner,
    discover: async () => host,
  });
  try {
    await settle();
    const range = dom.window.document.createRange();
    range.selectNodeContents(anchor);
    holdFlush = true;
    const adding = composer.add({
      composer: editor,
      anchor,
      agentId: "agent-one",
      formattedText: "> 待取消的空评论引用",
      preview: "待取消的空评论引用",
      sourceRange: range,
      openComment: true,
      focusComposer: false,
    });
    await settle();
    // Quote has been saved to store, flush is pending.
    assert.equal(readQuotes(drafts.get(key(fixtureOwner.hostId, "agent-one"))).length, 1);
    const commentHost = dom.window.document.querySelector<HTMLElement>("[data-paseo-quote-editor]")!;
    assert.ok(commentHost);
    // Request empty dismissal, then lock composer before flush completes.
    commentHost.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    editor.setAttribute("aria-readonly", "true");
    holdFlush = false;
    flushGate.release?.();
    assert.equal((await adding).kind, "uncertain");
    await settle();
    await settle();

    // Editor must stay open in retry-delete state instead of closing silently with an orphan quote.
    assert.equal(commentHost.isConnected, true, "must not close silently while orphan quote remains in locked draft");
    const retryBtn = commentHost.shadowRoot?.querySelector<HTMLButtonElement>('[data-action="retry"]');
    assert.equal(retryBtn?.hidden, false);
    assert.equal(retryBtn?.textContent, "重试删除");
    assert.equal(readQuotes(drafts.get(key(fixtureOwner.hostId, "agent-one"))).length, 1);

    // Unlock and click retry-delete -> removes the orphan quote cleanly and closes editor.
    editor.removeAttribute("aria-readonly");
    retryBtn!.click();
    await settle();
    await settle();
    assert.equal(readQuotes(drafts.get(key(fixtureOwner.hostId, "agent-one"))).length, 0);
    assert.equal(commentHost.isConnected, false);
  } finally {
    holdFlush = false;
    flushGate.release?.();
    composer.dispose();
    cleanup();
  }
});
