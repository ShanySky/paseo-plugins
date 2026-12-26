import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { forgetHasDocuments, hasDocuments } from "../server/recent";
import { workspace } from "./helpers";

const opened = vi.hoisted(() => ({
  count: 0,
  gate: null as null | (() => Promise<void>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      opened.count++;
      const dir = await actual.opendir(...args);
      if (opened.gate) {
        const wait = opened.gate;
        opened.gate = null;
        await dir.close().catch(() => {});
        await wait();
        return {
          async *[Symbol.asyncIterator]() {},
          close: async () => {},
        } as unknown as Awaited<ReturnType<typeof actual.opendir>>;
      }
      return dir;
    },
  };
});

afterEach(() => {
  opened.gate = null;
  vi.useRealTimers();
});

describe("docs.any", () => {
  it("stops at the first supported file instead of scanning the workspace", async () => {
    const files: Record<string, string> = { "report.pdf": "%PDF-" };
    for (let i = 0; i < 40; i++) files[`src/module-${i}/index.ts`] = "";
    const root = workspace(files);
    opened.count = 0;
    expect(await hasDocuments(root)).toBe(true);
    expect(opened.count).toBe(1);
  });

  it("follows the Documents scan rules", async () => {
    expect(await hasDocuments(workspace({ "notes.txt": "", ".cache/hidden.pdf": "", "node_modules/pkg/doc.pdf": "", "~$lock.docx": "" }))).toBe(false);
    expect(await hasDocuments(workspace({ "a/b/c/song.mp3": "" }))).toBe(true);
    expect(await hasDocuments(workspace())).toBe(false);
  });

  it("deduplicates concurrent probes and reuses cached result within TTL", async () => {
    const root = workspace({ "report.pdf": "%PDF-" });
    opened.count = 0;
    const [a, b] = await Promise.all([hasDocuments(root), hasDocuments(root)]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(opened.count).toBe(1);

    expect(await hasDocuments(root)).toBe(true);
    expect(opened.count).toBe(1);
  });

  it("refreshes after invalidation and expires after TTL", async () => {
    vi.useFakeTimers();
    const root = workspace({ "notes.txt": "" });
    opened.count = 0;
    expect(await hasDocuments(root)).toBe(false);
    expect(opened.count).toBe(1);

    writeFileSync(join(root, "new.pdf"), "%PDF-");
    expect(await hasDocuments(root)).toBe(false);
    expect(opened.count).toBe(1);

    forgetHasDocuments(root);
    expect(await hasDocuments(root)).toBe(true);
    expect(opened.count).toBe(2);

    unlinkSync(join(root, "new.pdf"));
    await vi.advanceTimersByTimeAsync(60_001);
    expect(await hasDocuments(root)).toBe(false);
    expect(opened.count).toBe(3);
  });

  it("does not allow an invalidated in-flight probe to repopulate cache", async () => {
    const root = workspace({ "notes.txt": "" });
    opened.count = 0;

    // 拦截第一次探测并固定返回空快照，阻塞在完成前以确定性复现旧值回填风险
    let releaseStale!: () => void;
    let staleStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => (staleStarted = resolve));
    opened.gate = () => {
      staleStarted();
      return new Promise<void>((resolve) => (releaseStale = resolve));
    };

    const stale = hasDocuments(root);
    await startedPromise;

    writeFileSync(join(root, "added.pdf"), "%PDF-");
    forgetHasDocuments(root);

    const fresh = await hasDocuments(root);
    expect(fresh).toBe(true);
    const scansAfterFresh = opened.count;

    releaseStale();
    expect(await stale).toBe(false);

    expect(await hasDocuments(root)).toBe(true);
    expect(opened.count).toBe(scansAfterFresh);
  });

  it("does not allow a stale probe to overwrite fresh cache after epoch eviction", async () => {
    const root = workspace({ "notes.txt": "" });
    opened.count = 0;

    let releaseStale!: () => void;
    let staleStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => (staleStarted = resolve));
    opened.gate = () => {
      staleStarted();
      return new Promise<void>((resolve) => (releaseStale = resolve));
    };

    const stale = hasDocuments(root);
    await startedPromise;

    writeFileSync(join(root, "added.pdf"), "%PDF-");
    forgetHasDocuments(root);

    // 触发超过 1024 上限的 epoch 淘汰，模拟目标根 epoch 被清除后回退到默认 0
    for (let i = 0; i < 1025; i++) {
      forgetHasDocuments(`evict-dummy-root-${i}`);
    }

    const fresh = await hasDocuments(root);
    expect(fresh).toBe(true);
    const scansAfterFresh = opened.count;

    releaseStale();
    expect(await stale).toBe(false);

    expect(await hasDocuments(root)).toBe(true);
    expect(opened.count).toBe(scansAfterFresh);
  });
});
