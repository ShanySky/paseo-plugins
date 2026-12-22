import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { scanWorkspaceImages, readImageFile } from "../server/images";
import {
  classifyImageSource,
  extractImagesFromMarkdown,
  type ImageItem,
} from "../shared/images";
import {
  CHAT_IMAGE_VIEWER_DEFAULTS,
  chatImageViewerSettingsSchema,
  contrastForegroundForHex,
  normalizeHexColor,
  resolveConfiguredAccent,
} from "../shared/settings";
import {
  getWorkspaceImagesCache,
  markWorkspaceActive,
  resolveTargetWorkspaceId,
  setCurrentPreferences,
  setSplitSelection,
  setWorkspaceImagesCache,
  subscribePreferences,
  subscribeSplitSelection,
  getCurrentPreferences,
} from "../client/store";

// 1x1 valid PNG binary
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("shared/images: extractImagesFromMarkdown extracts real images and ignores code blocks", () => {
  const md = [
    "这是正文 ![图1](assets/one.png)",
    "```markdown",
    "![代码里的图](ignored.png)",
    "<img src=\"ignored2.png\" />",
    "```",
    "行内 `![行内](inline-ignored.png)` 不应提取。",
    "混合 <img src=\"C:\\\\shots\\\\two.jpg\" alt=\"本地图\" /> 与 ![外链](https://example.com/a.webp)",
  ].join("\n");

  const extracted = extractImagesFromMarkdown(md);
  assert.deepEqual(extracted, [
    { alt: "图1", src: "assets/one.png" },
    { alt: "本地图", src: "C:\\\\shots\\\\two.jpg" },
    { alt: "外链", src: "https://example.com/a.webp" },
  ]);
});

test("shared/images: classifyImageSource handles file URI, Windows path, data URI, and rejects invalid", () => {
  assert.deepEqual(classifyImageSource("https://a.com/x.png"), {
    kind: "remote",
    src: "https://a.com/x.png",
  });
  assert.deepEqual(classifyImageSource("data:image/png;base64,AAAA"), {
    kind: "data",
    src: "data:image/png;base64,AAAA",
  });
  assert.deepEqual(classifyImageSource("file:///C:/Users/Test/a%20b.png"), {
    kind: "file",
    path: "C:/Users/Test/a b.png",
  });
  assert.equal(classifyImageSource("line1\nfoo.png").kind, "none");
  assert.equal(classifyImageSource("plain.txt").kind, "none");
});

test("shared/settings: normalizes hex, computes readable contrast, and resolves accent priority", () => {
  assert.equal(normalizeHexColor("#AbC"), "#aabbcc");
  assert.equal(normalizeHexColor("3b82f6"), "#3b82f6");
  assert.equal(normalizeHexColor("#12345"), null);

  assert.equal(contrastForegroundForHex("#ffffff"), "#111827");
  assert.equal(contrastForegroundForHex("#0f172a"), "#ffffff");

  const themeDefault = resolveConfiguredAccent(CHAT_IMAGE_VIEWER_DEFAULTS, "#123456", "#ffffff");
  assert.deepEqual(themeDefault, { accent: "#123456", accentForeground: "#ffffff" });

  const withPreset = resolveConfiguredAccent(
    { ...CHAT_IMAGE_VIEWER_DEFAULTS, accentPreset: "emerald" },
    "#123456",
    "#ffffff",
  );
  assert.equal(withPreset.accent, "#10b981");

  const withCustom = resolveConfiguredAccent(
    { ...CHAT_IMAGE_VIEWER_DEFAULTS, accentPreset: "emerald", customAccentHex: "#ff0" },
    "#123456",
    "#ffffff",
  );
  assert.deepEqual(withCustom, { accent: "#ffff00", accentForeground: "#111827" });

  const parsedFallback = chatImageViewerSettingsSchema.parse({
    uiStyle: "unknown-value",
    lightboxWrapAround: "not-a-bool",
  });
  assert.equal(parsedFallback.uiStyle, "default");
  assert.equal(parsedFallback.lightboxWrapAround, false);
});

test("server/images: paginated timeline extraction preserves messageId, messageImageIndex, and validates files", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ-unit-"));
  try {
    const aiFile = path.join(dir, "early-ai.png");
    const u1 = path.join(dir, "u1.png");
    const u2 = path.join(dir, "u2.png");
    const u3 = path.join(dir, "u3.png");
    await Promise.all([
      writeFile(aiFile, TINY_PNG),
      writeFile(u1, TINY_PNG),
      writeFile(u2, TINY_PNG),
      writeFile(u3, TINY_PNG),
    ]);

    const olderPage = {
      hasOlder: false,
      startCursor: undefined,
      entries: [
        {
          timestamp: "2026-12-06T10:00:00.000Z",
          item: {
            type: "assistant_message",
            messageId: "msg-ai-1",
            text: `第一张图 ![早期图](early-ai.png)`,
          },
        },
        {
          timestamp: "2026-12-06T10:01:00.000Z",
          item: {
            type: "tool_call",
            callId: "call-1",
            detail: {
              type: "shell",
              command: "echo foo.png",
              stdout: "not-a-file.png\nsecond-line.png",
            },
          },
        },
      ],
    };

    const tailPage = {
      hasOlder: true,
      startCursor: "cursor-1",
      entries: [
        {
          timestamp: "2026-12-06T10:02:00.000Z",
          item: {
            type: "user_message",
            messageId: "msg-user-3pics",
            text: "中间回复三张图",
            images: [
              { id: "up1", fileName: "image.png", mimeType: "image/png", path: u1 },
              { id: "up2", fileName: "image.png", mimeType: "image/png", path: u2 },
              { id: "up3", fileName: "image.png", mimeType: "image/png", path: u3 },
            ],
          },
        },
        {
          timestamp: "2026-12-06T10:03:00.000Z",
          item: {
            type: "assistant_message",
            messageId: "msg-ai-2",
            text: "缺图 ![不存在](missing-file.png) 与 ![外链](https://example.com/tail.png)",
          },
        },
      ],
    };

    const fakeContext = {
      paseo: {
        agents: {
          async list() {
            return {
              entries: [
                {
                  agent: {
                    id: "agent-1",
                    title: "主会话",
                    workspaceId: "wks-1",
                    cwd: dir,
                    archivedAt: null,
                    background: false,
                  },
                },
              ],
            };
          },
          ref() {
            return {
              timeline: {
                async refetch(opts: { direction: string; cursor?: string }) {
                  if (opts.direction === "tail") return tailPage;
                  if (opts.direction === "before" && opts.cursor === "cursor-1") return olderPage;
                  throw new Error("Unexpected cursor");
                },
              },
            };
          },
        },
      },
    };

    const result = await scanWorkspaceImages(
      { workspaceId: "wks-1" },
      fakeContext as never,
    );

    assert.equal(result.images.length, 5);
    assert.deepEqual(
      result.images.map((img) => ({
        messageId: img.messageId,
        idx: img.messageImageIndex,
        source: img.source,
        kind: img.kind,
      })),
      [
        { messageId: "msg-ai-1", idx: 0, source: "assistant", kind: "file" },
        { messageId: "msg-user-3pics", idx: 0, source: "user", kind: "file" },
        { messageId: "msg-user-3pics", idx: 1, source: "user", kind: "file" },
        { messageId: "msg-user-3pics", idx: 2, source: "user", kind: "file" },
        { messageId: "msg-ai-2", idx: 1, source: "assistant", kind: "remote" },
      ],
    );

    const readRes = await readImageFile({ path: "u1.png", cwd: dir });
    assert.equal(readRes.mime, "image/png");
    assert.equal(readRes.width, 1);
    assert.equal(readRes.height, 1);
    assert.equal(readRes.dataUri, `data:image/png;base64,${TINY_PNG.toString("base64")}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("client/store: notifies preference/split subscribers and resolves active workspace", () => {
  const seenPrefs: string[] = [];
  const unsubPrefs = subscribePreferences((p) => seenPrefs.push(p.accentPreset));
  setCurrentPreferences({ ...CHAT_IMAGE_VIEWER_DEFAULTS, accentPreset: "violet" });
  assert.equal(getCurrentPreferences().accentPreset, "violet");
  assert.deepEqual(seenPrefs, ["violet"]);
  unsubPrefs();
  setCurrentPreferences(CHAT_IMAGE_VIEWER_DEFAULTS);

  const items: ImageItem[] = [
    {
      id: "1",
      agentId: "ag-1",
      agentTitle: "Test",
      cwd: "/tmp",
      kind: "remote",
      src: "https://example.com/1.png",
      filePath: null,
      label: "1.png",
      source: "assistant",
      timestamp: "2026-12-06T00:00:00Z",
      messageId: "m1",
      messageImageIndex: 0,
    },
  ];
  setWorkspaceImagesCache("wks-a", items);
  assert.equal(getWorkspaceImagesCache("wks-a").length, 1);

  let splitFired = false;
  const unsubSplit = subscribeSplitSelection((wks, sel) => {
    if (wks === "wks-a" && sel.label === "1.png") splitFired = true;
  });
  setSplitSelection("wks-a", {
    key: "k1",
    uri: "https://example.com/1.png",
    rawSrc: "https://example.com/1.png",
    filePath: null,
    cwd: "/tmp",
    label: "1.png",
    kind: "remote",
    agentId: "ag-1",
    nonce: 1,
  });
  assert.equal(splitFired, true);
  unsubSplit();

  markWorkspaceActive("wks-b");
  const fakeClient = {
    workspaceLayout(id: string) {
      return {
        get() {
          if (id === "wks-a") {
            return { tabs: [{ id: "t0", panelId: "paseo/agent", params: { agentId: "ag-target" } }], focusedTabId: "t0", focusedPaneId: "p0" };
          }
          return id === "wks-b"
            ? { tabs: [{ id: "t1", panelId: "paseo/agent", params: { agentId: "ag-b" } }], focusedTabId: "t1", focusedPaneId: "p1" }
            : { tabs: [], focusedTabId: null, focusedPaneId: null };
        },
      };
    },
  };
  assert.equal(resolveTargetWorkspaceId(fakeClient as never, ["wks-a", "wks-b"]), "wks-b");
  assert.equal(resolveTargetWorkspaceId(fakeClient as never, ["wks-a", "wks-b"], "ag-target"), "wks-a");
});
