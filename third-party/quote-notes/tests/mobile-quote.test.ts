import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import * as esbuild from "esbuild";
import {
  buildMobileQuoteMessage,
  consumePendingMobileQuote,
  extractRecentAssistantParagraphs,
  setPendingMobileQuote,
  subscribePendingMobileQuote,
  tryInsertIntoComposer,
} from "../client/mobile-quote-logic";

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
            contents: `const os = ${JSON.stringify(os)}; module.exports = { Platform: { OS: os, select: (m) => (os in m ? m[os] : m.default) }, View: () => null, Text: () => null, TextInput: () => null, Pressable: () => null, ScrollView: () => null, StyleSheet: { create: (s) => s } };`,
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

test("contribute skips full-workspace side-chat header buttons on ios/android while preserving them on web", async () => {
  const runCase = async (os: "web" | "ios" | "android") => {
    const contribute = await loadContributeForPlatform(os);
    const headerButtonWorkspaces: string[] = [];
    const removedHeaderWorkspaces: string[] = [];
    const panels: string[] = [];
    const slashCommands: string[] = [];
    const commandItems: string[] = [];
    const composerPills: string[] = [];
    let workspaceListCalls = 0;
    let subscriptionReleased = false;

    const fakeClient = {
      rpc: async () => ({ status: "ready", values: {} }),
      addSettingsScreen: () => () => {},
      addWorkspacePanel: (def: { id: string }) => {
        panels.push(def.id);
        return () => {};
      },
      addCommandCenterItem: (def: { id: string }) => {
        commandItems.push(def.id);
        return () => {};
      },
      addSlashCommand: (def: { name: string }) => {
        slashCommands.push(def.name);
        return () => {};
      },
      addComposerPillItem: (def: { id: string }) => {
        composerPills.push(def.id);
        return () => {};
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
});
