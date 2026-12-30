import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import * as esbuild from "esbuild";
import {
  addMobileQuoteAttachment,
  buildMobileQuoteAttachmentItem,
  buildMobileQuoteMessage,
  consumePendingMobileQuote,
  decodeMobileQuoteAttachmentForEdit,
  extractRecentAssistantParagraphs,
  generateQuoteUuid,
  MOBILE_QUOTE_SOURCE_ID,
  removeMobileQuoteAttachment,
  replaceMobileQuoteAttachment,
  setPendingMobileQuote,
  subscribePendingMobileQuote,
  tryInsertIntoComposer,
  type HostComposerAttachmentLike,
} from "../client/mobile-quote-logic";
import { quoteAttachmentSearchRpc } from "../shared/mobile-rpc";
import registerServer from "../index.server";

test("extractRecentAssistantParagraphs returns newest assistant paragraphs including short Chinese replies, skips user turns, dedupes and bounds length", () => {
  const longText = "A".repeat(200);
  const result = extractRecentAssistantParagraphs(
    [
      { role: "user", text: "User question should be ignored" },
      { role: "assistant", text: "可以\n\nSecond paragraph" },
      { role: "assistant", text: `Second paragraph\n\n${longText}` },
    ],
    { maxParagraphs: 3, maxChars: 50 },
  );
  assert.equal(result.length, 3);
  assert.equal(result[0]!.length, 50);
  assert.ok(result[0]!.endsWith("…"));
  assert.equal(result[1], "Second paragraph");
  assert.equal(result[2], "可以");
});

test("buildMobileQuoteMessage formats quote with and without comment", () => {
  assert.equal(buildMobileQuoteMessage("hello world", ""), "> hello world");
  assert.equal(
    buildMobileQuoteMessage("line 1\nline 2", "please clarify"),
    "> line 1\n> line 2\n\nplease clarify",
  );
});

test("buildMobileQuoteAttachmentItem uses RFC4122 UUID, reserved .invalid URL, and lossless decode/edit", () => {
  const uuid = generateQuoteUuid();
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const originalBacktickQuote = "> `inline`";
  const item = buildMobileQuoteAttachmentItem("inline", "initial note", {
    preservedEncodedQuote: originalBacktickQuote,
  });
  assert.equal(item.identifier, `quote-${item.id}`);
  assert.equal(item.url, `https://quote-notes.invalid/quote/${item.id}`);
  assert.equal(item.resourceType, "quote");
  assert.equal(item.subtitle, "initial note");
  assert.equal(item.text, `${originalBacktickQuote}\n\ninitial note`);

  // Lossless edit when only comment changes preserves raw backtick quote verbatim.
  const decoded = decodeMobileQuoteAttachmentForEdit(item);
  assert.equal(decoded.kind, "editable");
  if (decoded.kind === "editable") {
    assert.equal(decoded.rawQuote, originalBacktickQuote);
    assert.equal(decoded.comment, "initial note");
    const updated = buildMobileQuoteAttachmentItem(decoded.displayQuote, "updated note", {
      preservedEncodedQuote: decoded.rawQuote,
    });
    assert.equal(updated.text, `${originalBacktickQuote}\n\nupdated note`);
  }

  // Invalid subtitle/text mismatch refuses lossless overwrite.
  const invalid = decodeMobileQuoteAttachmentForEdit({
    text: "> hello\n\nactual comment",
    subtitle: "different subtitle",
  });
  assert.equal(invalid.kind, "invalid");
});

test("mobile composer attachment add, remove, and add-first replace preserve draft safety", () => {
  let attachments: HostComposerAttachmentLike[] = [
    { sourceId: "other-source", item: buildMobileQuoteAttachmentItem("foreign", "") },
  ];
  let failAdd = false;
  let failRemove = false;
  let failRollback = false;

  const client = {
    composers({ agentId }: { agentId: string }) {
      assert.equal(agentId, "ag-1");
      return [
        {
          prompt: "hello",
          attachments: [...attachments],
          addAttachment({ sourceId, item }: { sourceId: string; item: HostComposerAttachmentLike["item"] }) {
            if (failAdd) throw new Error("add blocked");
            if (!attachments.some((e) => e.sourceId === sourceId && e.item.id === item.id)) {
              attachments = [...attachments, { sourceId, item }];
            }
          },
          removeAttachment({ sourceId, itemId }: { sourceId: string; itemId: string }) {
            if (failRemove) {
              if (!failRollback && attachments.some((e) => e.item.id === itemId) && itemId === item2.id) {
                attachments = attachments.filter((e) => !(e.sourceId === sourceId && e.item.id === itemId));
                return;
              }
              throw new Error("remove locked");
            }
            attachments = attachments.filter((e) => !(e.sourceId === sourceId && e.item.id === itemId));
          },
        },
      ];
    },
  };

  const item1 = buildMobileQuoteAttachmentItem("first quote", "note 1");
  assert.equal(addMobileQuoteAttachment(client, "ag-1", item1).status, "added");
  assert.equal(attachments.filter((e) => e.sourceId === MOBILE_QUOTE_SOURCE_ID).length, 1);

  // 1. Add fails during replace -> original remains untouched.
  const item2 = buildMobileQuoteAttachmentItem("first quote", "note 2");
  failAdd = true;
  const resAddFail = replaceMobileQuoteAttachment(client, "ag-1", item1.id, item2);
  assert.equal(resAddFail.status, "add_failed");
  assert.equal(attachments.some((e) => e.item.id === item1.id), true);
  failAdd = false;

  // 2. Remove fails during replace -> safely rolls back newly appended item2.
  failRemove = true;
  failRollback = false;
  const resRollback = replaceMobileQuoteAttachment(client, "ag-1", item1.id, item2);
  assert.equal(resRollback.status, "remove_failed_rolled_back");
  assert.equal(attachments.some((e) => e.item.id === item1.id), true);
  assert.equal(attachments.some((e) => e.item.id === item2.id), false);

  // 3. Remove fails AND rollback fails -> explicitly reports partial_duplicate.
  failRollback = true;
  const resDup = replaceMobileQuoteAttachment(client, "ag-1", item1.id, item2);
  assert.equal(resDup.status, "partial_duplicate");
  assert.equal(attachments.some((e) => e.item.id === item1.id), true);
  assert.equal(attachments.some((e) => e.item.id === item2.id), true);
  failRemove = false;
  failRollback = false;

  // 4. Clean remove + normal replace leaves foreign attachments untouched.
  assert.equal(removeMobileQuoteAttachment(client, "ag-1", item2.id).status, "removed");
  const item3 = buildMobileQuoteAttachmentItem("first quote", "note 3");
  const resOk = replaceMobileQuoteAttachment(client, "ag-1", item1.id, item3);
  assert.equal(resOk.status, "replaced");
  assert.equal(attachments.some((e) => e.sourceId === "other-source"), true);
  assert.equal(attachments.some((e) => e.item.id === item1.id), false);
  assert.equal(attachments.some((e) => e.item.id === item3.id), true);
});

test("tryInsertIntoComposer distinguishes inserted, focus-throw-still-inserted, unavailable, and error", () => {
  let inserted = "";
  const okClient = {
    composers({ agentId }: { agentId: string }) {
      assert.equal(agentId, "ag-1");
      return [
        {
          prompt: "Existing draft",
          insertText(text: string) {
            inserted = text;
          },
          focus() {
            throw new Error("sync focus failure");
          },
        },
      ];
    },
  };
  assert.deepEqual(tryInsertIntoComposer(okClient, "ag-1", "> quoted"), { status: "inserted" });
  assert.equal(inserted, "\n\n> quoted");

  assert.deepEqual(tryInsertIntoComposer({}, "ag-1", "> quoted"), { status: "unavailable" });
  assert.deepEqual(
    tryInsertIntoComposer({ composers: () => [] }, "ag-1", "> quoted"),
    { status: "unavailable" },
  );

  const errRes = tryInsertIntoComposer(
    {
      composers() {
        throw new Error("composer lookup failed");
      },
    },
    "ag-1",
    "> quoted",
  );
  assert.equal(errRes.status, "error");
});

test("pendingMobileQuote supports both cold consume and live subscription while panel stays mounted", () => {
  setPendingMobileQuote("ag-9", "  sample snippet  ");
  assert.equal(consumePendingMobileQuote("ag-9"), "sample snippet");
  assert.equal(consumePendingMobileQuote("ag-9"), null);

  const received: string[] = [];
  const unsub = subscribePendingMobileQuote("ag-9", (text) => received.push(text));
  setPendingMobileQuote("ag-9", "second quote");
  setPendingMobileQuote("ag-9", "third quote");
  unsub();
  assert.deepEqual(received, ["second quote", "third quote"]);
  assert.equal(consumePendingMobileQuote("ag-9"), null);
});

test("server registers quote.attachments.search handler returning empty items and quote.image handler", async () => {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  registerServer({
    registerSettings() {},
    handle(contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) {
      handlers.set(contract.name, handler);
    },
  } as never);

  assert.equal(quoteAttachmentSearchRpc.name, "quote.attachments.search");
  assert.deepEqual(quoteAttachmentSearchRpc.permissions, ["workspace.read"]);
  assert.ok(handlers.has("quote.attachments.search"));
  assert.ok(handlers.has("quote.image"));

  const searchResult = await handlers.get("quote.attachments.search")!({ query: "hello" }, {});
  assert.deepEqual(searchResult, { items: [] });
});

async function loadContributeForPlatform(os: "web" | "ios" | "android") {
  const entry = path.resolve(__dirname, "../index.client.tsx");
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    plugins: [
      {
        name: "mock-host-deps",
        setup(build) {
          build.onResolve({ filter: /^react-native$/ }, () => ({
            path: "react-native",
            namespace: "mock",
          }));
          build.onResolve({ filter: /^@getpaseo\/plugin\/client\/(ui|react-native)$/ }, (args) => ({
            path: args.path,
            namespace: "mock",
          }));
          build.onResolve({ filter: /^@getpaseo\/plugin\/client$/ }, () => ({
            path: "@getpaseo/plugin/client",
            namespace: "mock",
          }));
          build.onLoad({ filter: /^react-native$/, namespace: "mock" }, () => ({
            contents: `const os = ${JSON.stringify(os)}; module.exports = { Platform: { OS: os, select: (m) => (os in m ? m[os] : m.default) }, Dimensions: { get: () => ({ width: 390, height: 844 }) }, View: () => null, Text: () => null, TextInput: () => null, Pressable: () => null, ScrollView: () => null, Image: () => null, Modal: () => null, StyleSheet: { create: (s) => s } };`,
            loader: "js",
          }));
          build.onLoad({ filter: /^@getpaseo\/plugin\/client/, namespace: "mock" }, () => ({
            contents: `module.exports = new Proxy({ ComposerPill: () => null }, { get: (t, prop) => (prop in t ? t[prop] : prop === "__esModule" ? true : () => null), has: () => true });`,
            loader: "js",
          }));
        },
      },
    ],
  });

  const mod: { exports: { default?: (client: unknown) => () => void } } = { exports: {} };
  const fn = vm.runInThisContext(
    `(function(require, module, exports) {\n${result.outputFiles[0]!.text}\n})`,
  ) as (req: NodeRequire, m: typeof mod, exp: typeof mod.exports) => void;
  fn(require, mod, mod.exports);
  return mod.exports.default!;
}

test("contribute enforces mobile zero-fanout, strict attachment source & renderer-before-transformer order, failure rollback, and preserves web", async () => {
  const runCase = async (os: "web" | "ios" | "android", opts?: { failAtTransformer?: boolean }) => {
    const contribute = await loadContributeForPlatform(os);
    const headerButtonWorkspaces: string[] = [];
    const removedHeaderWorkspaces: string[] = [];
    const panels: string[] = [];
    const slashCommands: string[] = [];
    const commandItems: string[] = [];
    const composerPills: string[] = [];
    const order: string[] = [];
    const disposed: string[] = [];
    let attachmentSourceDef: Record<string, unknown> | null = null;
    let workspaceListCalls = 0;
    let subscriptionReleased = false;

    const fakeClient = {
      rpc: async () => ({ status: "ready", values: {} }),
      addSettingsScreen: () => () => disposed.push("settings"),
      addAttachmentSource: (def: Record<string, unknown>) => {
        // Enforce Paseo 0.23.0 required contract strictly.
        assert.equal(typeof def.id, "string");
        assert.equal(typeof def.title, "string");
        assert.equal(typeof def.icon, "string");
        assert.equal(typeof def.pickerTitle, "string");
        assert.equal(typeof def.searchPlaceholder, "string");
        assert.equal(typeof (def.search as { name?: unknown })?.name, "string");
        attachmentSourceDef = def;
        order.push("attachmentSource");
        return () => disposed.push("attachmentSource");
      },
      addTimelineRenderer: (def: { kind: string; version: number; schema: unknown; Component: unknown }) => {
        assert.equal(def.kind, "quote-notes-mobile-user");
        assert.equal(def.version, 1);
        assert.equal(typeof (def.schema as { safeParse?: unknown })?.safeParse, "function");
        assert.equal(typeof def.Component, "function");
        order.push("timelineRenderer");
        return () => disposed.push("timelineRenderer");
      },
      addTimelineTransformer: (def: { id: string; query: { itemType: string }; transform: unknown }) => {
        if (opts?.failAtTransformer) throw new Error("transformer boom");
        assert.equal(def.id, "quote-notes-mobile-user");
        assert.equal(def.query.itemType, "user_message");
        assert.equal(typeof def.transform, "function");
        order.push("timelineTransformer");
        return () => disposed.push("timelineTransformer");
      },
      addAgentPanel: (def: { id: string }) => {
        panels.push(def.id);
        return () => disposed.push(`agentPanel:${def.id}`);
      },
      addWorkspacePanel: (def: { id: string }) => {
        panels.push(def.id);
        return () => disposed.push(`panel:${def.id}`);
      },
      addCommandCenterItem: (def: { id: string }) => {
        commandItems.push(def.id);
        return () => disposed.push("command");
      },
      addSlashCommand: (def: { name: string }) => {
        slashCommands.push(def.name);
        return () => disposed.push("slash");
      },
      addComposerPillItem: (def: { id: string }) => {
        composerPills.push(def.id);
        return () => disposed.push("pill");
      },
      addHeaderButton: (def: { workspaceId: string }) => {
        headerButtonWorkspaces.push(def.workspaceId);
        return {
          update: () => {},
          remove: () => {
            removedHeaderWorkspaces.push(def.workspaceId);
          },
        };
      },
      openPanel: () => {},
      paseo: {
        workspaces: {
          list: async () => {
            workspaceListCalls += 1;
            return {
              entries: [{ id: "ws-1" }, { id: "ws-2" }],
              subscription: {
                subscribe: () => () => {},
                release: async () => {
                  subscriptionReleased = true;
                },
              },
            };
          },
        },
      },
    };

    if (opts?.failAtTransformer) {
      assert.throws(() => contribute(fakeClient), /transformer boom/);
      return {
        workspaceListCalls,
        headerButtonWorkspaces,
        removedHeaderWorkspaces,
        subscriptionReleased,
        panels,
        slashCommands,
        commandItems,
        composerPills,
        order,
        disposed,
        attachmentSourceDef,
      };
    }

    const dispose = contribute(fakeClient);
    await new Promise((resolve) => setTimeout(resolve, 0));
    dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));

    return {
      workspaceListCalls,
      headerButtonWorkspaces,
      removedHeaderWorkspaces,
      subscriptionReleased,
      panels,
      slashCommands,
      commandItems,
      composerPills,
      order,
      disposed,
      attachmentSourceDef,
    };
  };

  for (const mobileOs of ["android", "ios"] as const) {
    let domReads = 0;
    let observerInstantiations = 0;
    let fetchCalls = 0;
    let requireModuleCalls = 0;
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevObserver = Reflect.get(globalThis, "MutationObserver");
    const prevFetch = globalThis.fetch;
    const prevRequire = Reflect.get(globalThis, "__r");
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      get() {
        domReads += 1;
        return undefined;
      },
    });
    Reflect.set(globalThis, "MutationObserver", class {
      constructor() {
        observerInstantiations += 1;
      }
      observe() {}
      disconnect() {}
    });
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("mobile must not fetch host bundle");
    }) as typeof fetch;
    Reflect.set(globalThis, "__r", () => {
      requireModuleCalls += 1;
      return {};
    });
    try {
      const res = await runCase(mobileOs);
      assert.equal(res.workspaceListCalls, 0, `${mobileOs} must not query workspaces.list on startup`);
      assert.deepEqual(res.headerButtonWorkspaces, [], `${mobileOs} must not mount per-workspace header buttons`);
      assert.equal(domReads, 0, `${mobileOs} must not touch document`);
      assert.equal(observerInstantiations, 0, `${mobileOs} must not instantiate MutationObserver`);
      assert.equal(fetchCalls, 0, `${mobileOs} must not fetch host bundle or preview services`);
      assert.equal(requireModuleCalls, 0, `${mobileOs} must not invoke host __r module loader`);
      assert.ok(res.panels.includes("side-chat"));
      assert.ok(res.panels.includes("mobile-quote"));
      assert.ok(res.slashCommands.includes("quote"));
      assert.ok(res.commandItems.includes("open-mobile-quote"));
      assert.ok(res.composerPills.includes("mobile-quote-pill"));
      assert.ok(res.attachmentSourceDef !== null);
      assert.ok(
        res.order.indexOf("timelineRenderer") >= 0 &&
          res.order.indexOf("timelineRenderer") < res.order.indexOf("timelineTransformer"),
        "renderer must be registered before transformer",
      );

      // Verify rollback cleans up already-registered handles when transformer registration throws.
      const rolled = await runCase(mobileOs, { failAtTransformer: true });
      assert.ok(rolled.disposed.includes("timelineRenderer"));
      assert.ok(rolled.disposed.includes("attachmentSource"));
      assert.ok(rolled.disposed.includes("settings"));
    } finally {
      if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevObserver === undefined) Reflect.deleteProperty(globalThis, "MutationObserver");
      else Reflect.set(globalThis, "MutationObserver", prevObserver);
      globalThis.fetch = prevFetch;
      if (prevRequire === undefined) Reflect.deleteProperty(globalThis, "__r");
      else Reflect.set(globalThis, "__r", prevRequire);
    }
  }

  const webRes = await runCase("web");
  assert.equal(webRes.workspaceListCalls, 1);
  assert.deepEqual(webRes.headerButtonWorkspaces, ["ws-1", "ws-2"]);
  assert.deepEqual(webRes.removedHeaderWorkspaces, ["ws-1", "ws-2"]);
  assert.equal(webRes.subscriptionReleased, true);
  assert.equal(webRes.attachmentSourceDef, null, "web must not register mobile attachmentSource");
  assert.deepEqual(webRes.order, [], "web must not register mobile timeline hooks");
});
