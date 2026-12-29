import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  clearHostBundleCache,
  loadHostBundle,
  splitHostBundleChunks,
} from "../client/host-bundle-cache";

function withDom(fn: () => Promise<void>): Promise<void> {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost:3000/" });
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const priorDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const priorFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true, writable: true });
  return fn().finally(() => {
    clearHostBundleCache();
    globalThis.fetch = priorFetch;
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (priorDocument) Object.defineProperty(globalThis, "document", priorDocument);
    else Reflect.deleteProperty(globalThis, "document");
    dom.window.close();
  });
}

test("loadHostBundle deduplicates concurrent and sequential fetches and reuses split chunks", async () => {
  await withDom(async () => {
    let fetchCount = 0;
    const bundleText = "__d(function(g,r,i,a,m,e,d){e.alpha=1;},1,[]);__d(function(g,r,i,a,m,e,d){e.beta=2;},2,[]);";
    globalThis.fetch = (async () => {
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(bundleText, { status: 200 });
    }) as typeof fetch;

    const ac = new AbortController();
    const [a, b, c] = await Promise.all([
      loadHostBundle("http://localhost:3000/index.js", ac.signal),
      loadHostBundle("http://localhost:3000/index.js", ac.signal),
      loadHostBundle("http://localhost:3000/index.js", ac.signal),
    ]);
    const d = await loadHostBundle("http://localhost:3000/index.js", ac.signal);

    assert.equal(fetchCount, 1);
    assert.ok(a && b && c && d);
    assert.equal(a.chunks, b.chunks);
    assert.equal(splitHostBundleChunks(a.source), a.chunks);
    assert.equal(a.chunks.length, 2);

    clearHostBundleCache();
    const e = await loadHostBundle("http://localhost:3000/index.js", ac.signal);
    assert.ok(e);
    assert.equal(fetchCount, 2);
  });
});

test("aborting one caller does not break concurrent peer and failed fetch can retry", async () => {
  await withDom(async () => {
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      await new Promise((r) => setTimeout(r, 20));
      if (attempts === 1) {
        return new Response("not found", { status: 500 });
      }
      return new Response("__d(function(){},7,[]);", { status: 200 });
    }) as typeof fetch;

    // First attempt returns non-ok -> returns null and evicts cache so retry works.
    const first = await loadHostBundle("http://localhost:3000/app.js", new AbortController().signal);
    assert.equal(first, null);
    assert.equal(attempts, 1);

    // Second attempt: caller 1 aborts early, caller 2 still succeeds on the shared fetch.
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = loadHostBundle("http://localhost:3000/app.js", ac1.signal, "caller-1-aborted");
    const p2 = loadHostBundle("http://localhost:3000/app.js", ac2.signal, "caller-2-aborted");
    ac1.abort();

    await assert.rejects(p1, /caller-1-aborted/);
    const res2 = await p2;
    assert.ok(res2);
    assert.equal(attempts, 2);
    assert.equal(res2.chunks.length, 1);
  });
});
