import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isAgyProvider, type WatchSnapshotEvent } from "../shared/contracts.js";
import { extractAgyConversationId, isSafeConversationId } from "../server/conversation-id.js";
import { JsonlTailer } from "../server/jsonl-tailer.js";
import {
  openSafeTranscriptFile,
  resolveSafeConversationLogDir,
  resolveSafeTranscriptFile,
  validateLogAbsoluteUri,
} from "../server/path-safety.js";
import {
  MAX_DETAIL_LENGTH,
  SubagentTranscriptParser,
  extractCreatedSubagentPayload,
  extractSubagentLabel,
  unwrapCompactToolArgs,
} from "../server/subagent-parser.js";
import { SubagentWatchHub, type WatchSubscriptionContext } from "../server/watch-hub.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-subagent-test-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function makeTranscriptDir(brainRoot: string, convId: string): string {
  const logsDir = path.join(brainRoot, convId, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  return logsDir;
}

function jsonlLine(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj)}\n`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(stepMs);
  }
  assert.fail(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function createFakePaseo(
  refreshImpl: (agentId: string) => Promise<{ agent: unknown } | null>,
): WatchSubscriptionContext["paseo"] {
  return {
    agents: {
      ref(id: string) {
        return {
          refresh: () => refreshImpl(id),
        };
      },
    },
  } as unknown as WatchSubscriptionContext["paseo"];
}

// ---------------------------------------------------------------------------
// 1. persistence 双格式与 provider 校验
// ---------------------------------------------------------------------------

test("isAgyProvider accepts AGY providers and rejects others", () => {
  assert.equal(isAgyProvider("antigravity"), true);
  assert.equal(isAgyProvider("antigravity/gemini-4-neon"), true);
  assert.equal(isAgyProvider("better-paseo-antigravity"), true);
  assert.equal(isAgyProvider("Better-Paseo-Antigravity/gemini-4-hydrogen"), true);
  assert.equal(isAgyProvider("codex/gpt-6.3-astra"), false);
  assert.equal(isAgyProvider("claude"), false);
  assert.equal(isAgyProvider(""), false);
  assert.equal(isAgyProvider(null), false);
});

test("extractAgyConversationId supports metadata and plugin: envelopes for sessionId & conversationId", () => {
  const idA = "11111111-2222-3333-4444-555555555555";
  const idB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  assert.deepEqual(
    extractAgyConversationId(
      {
        id: "ag-1",
        provider: "better-paseo-antigravity/gemini-4-neon",
        persistence: {
          provider: "better-paseo-antigravity",
          sessionId: "",
          metadata: {
            pluginProviderPersistence: { version: 1, data: { sessionId: idA } },
          },
        },
      },
      "ag-1",
    ),
    { kind: "ok", conversationId: idA },
  );

  assert.deepEqual(
    extractAgyConversationId(
      {
        id: "ag-2",
        provider: "antigravity",
        persistence: {
          provider: "antigravity",
          sessionId: "",
          metadata: {
            pluginProviderPersistence: { version: 1, data: { conversationId: idB } },
          },
        },
      },
      "ag-2",
    ),
    { kind: "ok", conversationId: idB },
  );

  assert.deepEqual(
    extractAgyConversationId(
      {
        id: "ag-3",
        provider: "better-paseo-antigravity",
        persistence: {
          provider: "better-paseo-antigravity",
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: idA } })}`,
        },
      },
      "ag-3",
    ),
    { kind: "ok", conversationId: idA },
  );

  assert.deepEqual(
    extractAgyConversationId(
      {
        id: "ag-4",
        provider: "antigravity/gemini-4-neon",
        persistence: {
          provider: "antigravity",
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: idB } })}`,
        },
      },
      "ag-4",
    ),
    { kind: "ok", conversationId: idB },
  );
});

test("extractAgyConversationId rejects conflicts, non-AGY providers, mismatches, and handles waiting/fallback", () => {
  const idA = "11111111-2222-3333-4444-555555555555";
  const idB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  // Metadata vs plugin: sessionId conflict.
  const conflictRes = extractAgyConversationId(
    {
      id: "ag-1",
      provider: "better-paseo-antigravity",
      persistence: {
        provider: "better-paseo-antigravity",
        sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: idB } })}`,
        metadata: {
          pluginProviderPersistence: { version: 1, data: { sessionId: idA } },
        },
      },
    },
    "ag-1",
  );
  assert.equal(conflictRes.kind, "conflict");

  // Same ID in both sources is accepted.
  assert.deepEqual(
    extractAgyConversationId(
      {
        id: "ag-1",
        provider: "better-paseo-antigravity",
        persistence: {
          provider: "better-paseo-antigravity",
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: idA } })}`,
          metadata: {
            pluginProviderPersistence: { version: 1, data: { sessionId: idA } },
          },
        },
      },
      "ag-1",
    ),
    { kind: "ok", conversationId: idA },
  );

  // Bare UUID fallback only works for AGY provider.
  assert.deepEqual(
    extractAgyConversationId(
      {
        id: "ag-raw",
        provider: "better-paseo-antigravity",
        persistence: {
          provider: "better-paseo-antigravity",
          sessionId: idA,
        },
      },
      "ag-raw",
    ),
    { kind: "ok", conversationId: idA },
  );

  // Non-AGY rejected even with valid bare UUID.
  assert.deepEqual(
    extractAgyConversationId(
      {
        id: "codex-1",
        provider: "codex/gpt-6.3-astra",
        persistence: {
          provider: "codex",
          sessionId: idA,
        },
      },
      "codex-1",
    ),
    { kind: "not_agy" },
  );

  // Agent ID mismatch rejected.
  assert.deepEqual(
    extractAgyConversationId(
      {
        id: "other-agent",
        provider: "antigravity",
        persistence: { provider: "antigravity", sessionId: idA },
      },
      "expected-agent",
    ),
    { kind: "not_agy" },
  );

  // Provider mismatch between agent and persistence rejected.
  assert.equal(
    extractAgyConversationId(
      {
        id: "ag-mismatch",
        provider: "better-paseo-antigravity",
        persistence: { provider: "antigravity", sessionId: idA },
      },
      "ag-mismatch",
    ).kind,
    "conflict",
  );

  // Missing persistence -> waiting_persistence.
  assert.deepEqual(
    extractAgyConversationId(
      {
        id: "ag-wait",
        provider: "better-paseo-antigravity",
        persistence: null,
      },
      "ag-wait",
    ),
    { kind: "waiting_persistence" },
  );

  // Broken plugin JSON -> conflict.
  assert.equal(
    extractAgyConversationId(
      {
        id: "ag-bad-json",
        provider: "better-paseo-antigravity",
        persistence: { provider: "better-paseo-antigravity", sessionId: "plugin:{broken" },
      },
      "ag-bad-json",
    ).kind,
    "conflict",
  );
});

// ---------------------------------------------------------------------------
// 2. 路径安全与 Windows junction / symlink 防护
// ---------------------------------------------------------------------------

test("isSafeConversationId and validateLogAbsoluteUri enforce strict local boundaries", async () => {
  await withTempDir(async (tmp) => {
    const brainRoot = path.join(tmp, "brain");
    const convId = "conv-1234-abcd-5678";
    const logsDir = makeTranscriptDir(brainRoot, convId);
    const validFile = path.join(logsDir, "transcript.jsonl");
    writeFileSync(validFile, "", "utf8");

    assert.equal(isSafeConversationId(convId), true);
    assert.equal(isSafeConversationId("../escape"), false);
    assert.equal(isSafeConversationId("short"), false);
    assert.equal(isSafeConversationId("a/b/c/defg"), false);
    assert.equal(isSafeConversationId("a\\b\\c\\defg"), false);

    // Valid local URI passes.
    assert.equal(
      await validateLogAbsoluteUri(pathToFileURL(validFile).href, brainRoot, convId),
      true,
    );
    assert.equal(await validateLogAbsoluteUri(undefined, brainRoot, convId), true);

    // UNC / remote host rejected.
    assert.equal(
      await validateLogAbsoluteUri(
        `file://evil-server/share/${convId}/.system_generated/logs/transcript.jsonl`,
        brainRoot,
        convId,
      ),
      false,
    );

    // Non-file scheme rejected.
    assert.equal(
      await validateLogAbsoluteUri("https://example.com/transcript.jsonl", brainRoot, convId),
      false,
    );

    // Encoded separators / traversal rejected.
    const validHref = pathToFileURL(validFile).href;
    assert.equal(
      await validateLogAbsoluteUri(validHref.replace("transcript.jsonl", "..%2ftranscript.jsonl"), brainRoot, convId),
      false,
    );
    assert.equal(
      await validateLogAbsoluteUri(validHref.replace("transcript.jsonl", "..%5ctranscript.jsonl"), brainRoot, convId),
      false,
    );
    assert.equal(
      await validateLogAbsoluteUri(validHref.replace(convId, `${convId}/../other`), brainRoot, convId),
      false,
    );

    // Wrong conversation ID or wrong filename rejected.
    assert.equal(
      await validateLogAbsoluteUri(validHref.replace(convId, "other-9999-zzzz-0000"), brainRoot, convId),
      false,
    );
    assert.equal(
      await validateLogAbsoluteUri(validHref.replace("transcript.jsonl", "secret.txt"), brainRoot, convId),
      false,
    );

    // Wrong drive rejected on Windows.
    if (process.platform === "win32") {
      const otherDrive = brainRoot.toUpperCase().startsWith("C:") ? "D:" : "C:";
      const crossDriveUri = `file:///${otherDrive}/fake/${convId}/.system_generated/logs/transcript.jsonl`;
      assert.equal(await validateLogAbsoluteUri(crossDriveUri, brainRoot, convId), false);
    }

    // Invalid URI string rejected.
    assert.equal(await validateLogAbsoluteUri("not a valid uri:::", brainRoot, convId), false);
  });
});

test("resolveSafeConversationLogDir and resolveSafeTranscriptFile block junction/symlink escape", async () => {
  await withTempDir(async (tmp) => {
    const brainRoot = path.join(tmp, "brain");
    const outsideDir = path.join(tmp, "outside");
    const outsideLogs = path.join(outsideDir, ".system_generated", "logs");
    mkdirSync(brainRoot, { recursive: true });
    mkdirSync(outsideLogs, { recursive: true });
    writeFileSync(path.join(outsideLogs, "transcript_full.jsonl"), "{}\n", "utf8");

    const linkType = process.platform === "win32" ? "junction" : "dir";

    // Escape at <brainRoot>/<convId>
    const convEscapeId = "conv-escape-root-0001";
    symlinkSync(outsideDir, path.join(brainRoot, convEscapeId), linkType);
    assert.equal(await resolveSafeConversationLogDir(brainRoot, convEscapeId), null);
    assert.equal(await resolveSafeTranscriptFile(brainRoot, convEscapeId), null);

    // Escape at <brainRoot>/<convId>/.system_generated
    const convInnerId = "conv-escape-inner-0002";
    const convInnerDir = path.join(brainRoot, convInnerId);
    mkdirSync(convInnerDir, { recursive: true });
    const outsideSysGen = path.join(outsideDir, ".system_generated");
    symlinkSync(outsideSysGen, path.join(convInnerDir, ".system_generated"), linkType);
    assert.equal(await resolveSafeConversationLogDir(brainRoot, convInnerId), null);
    assert.equal(await resolveSafeTranscriptFile(brainRoot, convInnerId), null);

    // Valid directory resolves properly.
    const validId = "conv-valid-local-0003";
    const validLogs = makeTranscriptDir(brainRoot, validId);
    writeFileSync(path.join(validLogs, "transcript.jsonl"), "{}\n", "utf8");
    const resolved = await resolveSafeTranscriptFile(brainRoot, validId);
    assert.ok(resolved);
    assert.equal(resolved.kind, "compact");
  });
});

// ---------------------------------------------------------------------------
// 3. Tailer 边界：UTF-8 半行、超长行、截断/替换/compact->full 重播、dispose 阻断
// ---------------------------------------------------------------------------

test("JsonlTailer decodes split UTF-8 chunks, drops oversize lines, and resets on truncate/replace/upgrade", async () => {
  await withTempDir(async (tmp) => {
    const brainRoot = path.join(tmp, "brain");
    const convId = "tailer-conv-0001";
    const logsDir = makeTranscriptDir(brainRoot, convId);
    const compactPath = path.join(logsDir, "transcript.jsonl");
    const fullPath = path.join(logsDir, "transcript_full.jsonl");

    const lines: Array<{ text?: string; kind: string; gen: number }> = [];
    const resets: Array<{ kind: string; gen: number }> = [];
    const truncated: number[] = [];

    // Use tiny chunkBytes (7 bytes) to force multi-byte Chinese characters across chunk boundaries.
    const tailer = new JsonlTailer({
      brainRoot,
      conversationId: convId,
      pollIntervalMs: 5000,
      chunkBytes: 7,
      maxLineBytes: 120,
      onLine: ({ record, fileKind, generation }) => {
        lines.push({
          text: typeof record.text === "string" ? record.text : undefined,
          kind: fileKind,
          gen: generation,
        });
      },
      onReset: ({ fileKind, generation }) => {
        resets.push({ kind: fileKind, gen: generation });
      },
      onTruncatedLine: ({ droppedBytes }) => {
        truncated.push(droppedBytes);
      },
    });

    try {
      // Partial line followed by completion + Chinese UTF-8 + oversize line + next valid line.
      writeFileSync(compactPath, '{"text":"你好世界第一行', "utf8");
      await tailer.readNow();
      assert.equal(lines.length, 0);

      appendFileSync(compactPath, '"}\n', "utf8");
      await tailer.readNow();
      assert.equal(lines.length, 1);
      assert.equal(lines[0]?.text, "你好世界第一行");
      assert.equal(lines[0]?.kind, "compact");

      const hugePayload = `{"text":"${"长".repeat(100)}"}\n${jsonlLine({ text: "超长行后恢复" })}`;
      appendFileSync(compactPath, hugePayload, "utf8");
      await tailer.readNow();
      assert.equal(truncated.length, 1);
      assert.ok(truncated[0]! > 120);
      assert.equal(lines.at(-1)?.text, "超长行后恢复");

      // Truncate file (size < offset) -> reset and replay.
      writeFileSync(compactPath, jsonlLine({ text: "截断后内容" }), "utf8");
      await tailer.readNow();
      assert.equal(resets.length, 1);
      assert.equal(resets[0]?.kind, "compact");
      assert.equal(lines.at(-1)?.text, "截断后内容");

      // Replace file (new inode via unlink+write or rename) -> reset and replay.
      const replacement = path.join(logsDir, "replacement.tmp");
      writeFileSync(replacement, jsonlLine({ text: "替换后新文件且比之前更长一些确保size大于旧offset" }), "utf8");
      try {
        unlinkSync(compactPath);
      } catch {
        // Ignore if rename handles it.
      }
      renameSync(replacement, compactPath);
      await tailer.readNow();
      assert.equal(resets.length, 2);
      assert.equal(lines.at(-1)?.text, "替换后新文件且比之前更长一些确保size大于旧offset");

      // Upgrade compact -> full -> reset and replay from full.
      writeFileSync(fullPath, jsonlLine({ text: "升级到full日志" }), "utf8");
      await tailer.readNow();
      assert.equal(resets.length, 3);
      assert.equal(resets[2]?.kind, "full");
      assert.equal(lines.at(-1)?.text, "升级到full日志");
      assert.equal(lines.at(-1)?.kind, "full");

      // Dispose stops any subsequent callbacks.
      const countBeforeDispose = lines.length;
      const genBeforeDispose = tailer.getGeneration();
      tailer.dispose();
      assert.ok(tailer.getGeneration() > genBeforeDispose);
      appendFileSync(fullPath, jsonlLine({ text: "销毁后不应收到" }), "utf8");
      await tailer.readNow();
      assert.equal(lines.length, countBeforeDispose);
    } finally {
      tailer.dispose();
    }
    // Returning from withTempDir immediately removes tmp dir, proving file handles are closed cleanly.
  });
});

// ---------------------------------------------------------------------------
// 4. 单批统一工具槽位配对与 JSON 对象提取
// ---------------------------------------------------------------------------

test("extractCreatedSubagentPayload anchors marker and stops at first balanced JSON object", () => {
  const content = [
    "Created At: 2026-12-11T12:16:30+08:00",
    "Completed At: 2026-12-11T12:16:31+08:00",
    "Created the following subagent:",
    "{",
    '  "conversationId": "e2bf4a2b-79ba-4972-9a05-8f16abab93aa",',
    '  "logAbsoluteUri": "file:///C:/Users/example/.gemini/antigravity-cli/brain/e2bf4a2b-79ba-4972-9a05-8f16abab93aa/.system_generated/logs/transcript.jsonl",',
    '  "note": "contains {braces} and } quote \\" safely"',
    "}",
    "The subagent will send you a message when it has completed its task {trailing: ignored}.",
  ].join("\n");

  const payload = extractCreatedSubagentPayload(content);
  assert.deepEqual(payload, {
    conversationId: "e2bf4a2b-79ba-4972-9a05-8f16abab93aa",
    logAbsoluteUri:
      "file:///C:/Users/example/.gemini/antigravity-cli/brain/e2bf4a2b-79ba-4972-9a05-8f16abab93aa/.system_generated/logs/transcript.jsonl",
  });
});

test("SubagentTranscriptParser pairs parallel tool slots accurately without double-FIFO drift", () => {
  const discovered: Array<{ id: string; label: string }> = [];
  const parser = new SubagentTranscriptParser({
    id: "root-conv-0001",
    parentId: "",
    trackState: false,
    onSubagentDiscovered: (info) => {
      discovered.push({ id: info.conversationId, label: info.label });
    },
  });

  // Batch 1: run_command + invoke_subagent(1) + SYSTEM_MESSAGE interleaved + invoke_subagent(2)
  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "run_command", args: { CommandLine: "echo hi" } },
        { name: "invoke_subagent", args: { Role: "第一个审者", TypeName: "research" } },
        { name: "invoke_subagent", args: { Prompt: "\nPrompt 回退标题\n第二行" } },
      ],
    },
    "full",
  );

  // run_command returns RUNNING receipt containing the deceptive marker text -> must NOT trigger discovery!
  parser.processRecord(
    {
      type: "GENERIC",
      status: "RUNNING",
      content: 'Created At: ...\nCreated the following subagent:\n{"conversationId":"fake-0000-0000-0000"}',
    },
    "full",
  );

  // SYSTEM_MESSAGE inside batch must NOT consume any slot.
  parser.processRecord({ type: "SYSTEM_MESSAGE", status: "DONE", content: "notice" }, "full");

  // First invoke_subagent fails -> must NOT trigger discovery, yet MUST consume slot 2.
  parser.processRecord(
    {
      type: "GENERIC",
      status: "ERROR",
      content: 'Created the following subagent:\n{"conversationId":"failed-0000-0000-0000"}',
    },
    "full",
  );

  // Second invoke_subagent succeeds -> must pair with slot 3 label ("Prompt 回退标题").
  parser.processRecord(
    {
      type: "GENERIC",
      status: "DONE",
      content:
        'Created At: x\nCompleted At: y\nCreated the following subagent:\n{"conversationId":"sub-second-0000-0002"}\nTrailing note.',
    },
    "full",
  );

  assert.deepEqual(discovered, [{ id: "sub-second-0000-0002", label: "Prompt 回退标题" }]);

  // Batch 2: CANCELED PLANNER_RESPONSE leaves zero slots so subsequent GENERIC cannot pair wrongly.
  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "CANCELED",
      tool_calls: [{ name: "invoke_subagent", args: { Role: "被取消的调用" } }],
    },
    "full",
  );
  parser.processRecord(
    {
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"canceled-0000-0000-0003"}',
    },
    "full",
  );
  assert.equal(discovered.length, 1);

  // Batch 3: Parallel double invoke_subagent succeeds in exact order.
  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "invoke_subagent", args: { Role: "并行甲" } },
        { name: "invoke_subagent", args: { Role: "并行乙" } },
      ],
    },
    "full",
  );
  parser.processRecord(
    {
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"sub-par-a-0000-0004"}',
    },
    "full",
  );
  parser.processRecord(
    {
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"sub-par-b-0000-0005"}',
    },
    "full",
  );
  assert.deepEqual(discovered.slice(1), [
    { id: "sub-par-a-0000-0004", label: "并行甲" },
    { id: "sub-par-b-0000-0005", label: "并行乙" },
  ]);

  assert.equal(extractSubagentLabel({ Role: "主审", TypeName: "research" }), "主审");
  assert.equal(extractSubagentLabel({ TypeName: "research", Prompt: "fallback" }), "research");
  assert.equal(extractSubagentLabel({}), "子代理");
});

// ---------------------------------------------------------------------------
// 5. 三态状态机、ERROR_MESSAGE、compact 解包与 detail 8000 字符硬上限
// ---------------------------------------------------------------------------

test("SubagentTranscriptParser state machine tracks running/done/error, wakeups, and detail truncation", () => {
  const parser = new SubagentTranscriptParser({
    id: "sub-state-0001",
    parentId: "root-0001",
    label: "状态测试",
    trackState: true,
  });

  assert.equal(parser.getState().status, "running");

  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-4-neon-medium",
      created_at: "2026-12-19T01:00:00Z",
      thinking: "分析问题",
      tool_calls: [{ name: "read_file", args: { Path: "a.ts", Huge: "x".repeat(6000) } }],
    },
    "full",
  );
  assert.equal(parser.getState().status, "running");
  assert.equal(parser.getState().model, "gemini-4-neon-medium");
  assert.equal(parser.getState().currentAction, "调用 read_file");

  parser.processRecord(
    {
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-19T01:00:01Z",
      content: "y".repeat(6000),
    },
    "full",
  );
  const toolStep = parser.getState().steps.find((s) => s.type === "tool");
  assert.ok(toolStep?.detail);
  assert.ok(toolStep.detail.length <= MAX_DETAIL_LENGTH);
  assert.ok(toolStep.detail.includes("截断"));

  // Finish turn -> done.
  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-19T01:00:02Z",
      content: "第一轮完成",
    },
    "full",
  );
  assert.equal(parser.getState().status, "done");
  assert.equal(parser.getState().currentAction, undefined);

  // ERROR_MESSAGE records an error step without overwriting terminal done state.
  parser.processRecord(
    {
      type: "ERROR_MESSAGE",
      status: "DONE",
      created_at: "2026-12-19T01:00:03Z",
      error: "HTTP 503 retryable",
    },
    "full",
  );
  assert.equal(parser.getState().status, "done");
  assert.equal(parser.getState().steps.at(-1)?.type, "error");
  assert.ok(parser.getState().steps.at(-1)?.summary.includes("503"));

  // SYSTEM_MESSAGE wakes done -> running.
  parser.processRecord(
    {
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-12-19T01:00:04Z",
      content: "new task",
    },
    "full",
  );
  assert.equal(parser.getState().status, "running");

  // GENERIC error -> error state and tool step upgraded to error.
  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-19T01:00:05Z",
      tool_calls: [{ name: "run_command", args: { CommandLine: "fail" } }],
    },
    "full",
  );
  parser.processRecord(
    {
      type: "GENERIC",
      status: "ERROR",
      created_at: "2026-12-19T01:00:06Z",
      content: "permission denied",
    },
    "full",
  );
  assert.equal(parser.getState().status, "error");
  assert.equal(parser.getState().currentAction, undefined);
  assert.equal(parser.getState().steps.at(-1)?.type, "error");
});

test("unwrapCompactToolArgs unwraps compact args safely without corrupting full args", () => {
  const quoted = '"hello \\"world\\""';
  assert.equal(unwrapCompactToolArgs({ Message: quoted }, "full", false).Message, quoted);
  assert.equal(unwrapCompactToolArgs({ Message: quoted }, "compact", false).Message, 'hello "world"');

  const truncated = unwrapCompactToolArgs(
    { Message: '"第一行\\n第二行\\"尾巴\\' },
    "compact",
    true,
  );
  assert.equal(typeof truncated.Message, "string");
  assert.ok((truncated.Message as string).startsWith('第一行\n第二行"尾巴'));
  assert.ok((truncated.Message as string).includes("日志已截断"));
});

// ---------------------------------------------------------------------------
// 6. watch-hub 生命周期、背压、防环、waiting_log 转换与重播清理
// ---------------------------------------------------------------------------

test("SubagentWatchHub reuses sessions, handles idempotent release, early abort, and slow push backpressure", async () => {
  await withTempDir(async (tmp) => {
    const brainRoot = path.join(tmp, "brain");
    const rootConvId = "hub-root-0001-aaaa";
    const subConvId = "hub-sub-0002-bbbb";
    const rootLogs = makeTranscriptDir(brainRoot, rootConvId);
    const subLogs = makeTranscriptDir(brainRoot, subConvId);
    const rootFile = path.join(rootLogs, "transcript_full.jsonl");
    const subFile = path.join(subLogs, "transcript_full.jsonl");

    writeFileSync(
      rootFile,
      jsonlLine({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "单测子代理" } }],
      }) +
        jsonlLine({
          type: "GENERIC",
          status: "DONE",
          content: `Created the following subagent:\n${JSON.stringify({
            conversationId: subConvId,
            logAbsoluteUri: pathToFileURL(subFile).href,
          })}`,
        }),
      "utf8",
    );
    writeFileSync(
      subFile,
      jsonlLine({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T02:00:00Z",
        content: "子代理完成",
      }),
      "utf8",
    );

    let refreshCalls = 0;
    const paseo = createFakePaseo(async (agentId) => {
      refreshCalls += 1;
      return {
        agent: {
          id: agentId,
          provider: "better-paseo-antigravity/gemini-4-neon",
          persistence: {
            provider: "better-paseo-antigravity",
            sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: rootConvId } })}`,
          },
        },
      };
    });

    const hub = new SubagentWatchHub({
      brainRoot,
      throttleMs: 10,
      tailerPollIntervalMs: 60,
      reprobeIntervalMs: 60,
    });

    try {
      // Concurrent dual subscribers reuse one session and one refresh.
      const events1: WatchSnapshotEvent[] = [];
      const events2: WatchSnapshotEvent[] = [];
      const ac1 = new AbortController();
      const ac2 = new AbortController();

      const rel1 = hub.subscribe("ag-1", {
        paseo,
        signal: ac1.signal,
        push: async (e) => {
          events1.push(e);
        },
      });
      const rel2 = hub.subscribe("ag-1", {
        paseo,
        signal: ac2.signal,
        push: async (e) => {
          events2.push(e);
        },
      });

      assert.equal(hub.getActiveSessionCount(), 1);
      assert.equal(refreshCalls, 1);

      await waitFor(
        () =>
          (events1.at(-1)?.subagents.length ?? 0) === 1 &&
          events1.at(-1)?.subagents[0]?.status === "done" &&
          (events2.at(-1)?.subagents.length ?? 0) === 1,
      );

      // Idempotent double release (abort + manual release) must not drop the second subscriber.
      ac1.abort();
      rel1();
      rel1();
      assert.equal(hub.getActiveSessionCount(), 1);

      ac2.abort();
      rel2();
      assert.equal(hub.getActiveSessionCount(), 0);

      // Early unsubscribe during pending refresh prevents late mount.
      let resolveRefresh!: (val: { agent: unknown } | null) => void;
      const slowPaseo = createFakePaseo(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      );
      const lateEvents: WatchSnapshotEvent[] = [];
      const acEarly = new AbortController();
      const relEarly = hub.subscribe("ag-early", {
        paseo: slowPaseo,
        signal: acEarly.signal,
        push: async (e) => {
          lateEvents.push(e);
        },
      });
      acEarly.abort();
      relEarly();
      assert.equal(hub.getActiveSessionCount(), 0);
      resolveRefresh({
        agent: {
          id: "ag-early",
          provider: "better-paseo-antigravity",
          persistence: {
            provider: "better-paseo-antigravity",
            sessionId: rootConvId,
          },
        },
      });
      await delay(40);
      assert.equal(hub.getActiveSessionCount(), 0);
      assert.equal(lateEvents.length, 0);

      // Slow push keeps at most 1 in-flight push and delivers the latest snapshot.
      let activePushes = 0;
      let maxInFlight = 0;
      const receivedSlow: WatchSnapshotEvent[] = [];
      const releasePushQueue: Array<() => void> = [];
      const acSlow = new AbortController();
      const relSlow = hub.subscribe("ag-slow", {
        paseo,
        signal: acSlow.signal,
        push: (e) => {
          activePushes += 1;
          maxInFlight = Math.max(maxInFlight, activePushes);
          receivedSlow.push(e);
          return new Promise<void>((resolve) => {
            releasePushQueue.push(() => {
              activePushes -= 1;
              resolve();
            });
          });
        },
      });

      await waitFor(() => receivedSlow.length === 1);
      // Append multiple updates while first push is blocked.
      appendFileSync(
        subFile,
        jsonlLine({ type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-19T02:01:00Z" }),
        "utf8",
      );
      await delay(40);
      appendFileSync(
        subFile,
        jsonlLine({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-19T02:02:00Z",
          content: "二轮完成",
        }),
        "utf8",
      );
      await delay(40);
      assert.equal(maxInFlight, 1);

      // Drain queued slow pushes.
      while (releasePushQueue.length > 0) {
        releasePushQueue.shift()!();
        await delay(30);
      }
      await waitFor(() => {
        const last = receivedSlow.at(-1);
        return (
          last?.subagents[0]?.status === "done" &&
          last?.subagents[0]?.updatedAt === "2026-12-19T02:02:00Z"
        );
      });
      assert.equal(maxInFlight, 1);
      relSlow();
    } finally {
      hub.disposeAll();
    }
  });
});

test("SubagentWatchHub handles waiting_log -> active, 5-level depth + cycles, and reset subtree cleanup", async () => {
  await withTempDir(async (tmp) => {
    const brainRoot = path.join(tmp, "brain");
    const rootId = "tree-node-0000";
    const chainIds = [
      rootId,
      "tree-node-0001",
      "tree-node-0002",
      "tree-node-0003",
      "tree-node-0004",
      "tree-node-0005",
      "tree-node-0006", // depth 6 -> must be ignored
    ];

    const paseo = createFakePaseo(async (agentId) => ({
      agent: {
        id: agentId,
        provider: "antigravity",
        persistence: {
          provider: "antigravity",
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: rootId } })}`,
        },
      },
    }));

    const hub = new SubagentWatchHub({
      brainRoot,
      throttleMs: 10,
      tailerPollIntervalMs: 50,
      reprobeIntervalMs: 40,
      maxDepth: 5,
    });

    try {
      const events: WatchSnapshotEvent[] = [];
      const ac = new AbortController();
      hub.subscribe("ag-tree", {
        paseo,
        signal: ac.signal,
        push: async (e) => {
          events.push(e);
        },
      });

      // Initially directory does not exist -> waiting_log.
      await waitFor(() => events.at(-1)?.status === "waiting_log");

      // Create chain of 6 children (plus a cycle back to rootId).
      for (let i = 0; i < chainIds.length; i += 1) {
        const id = chainIds[i]!;
        const logs = makeTranscriptDir(brainRoot, id);
        const file = path.join(logs, "transcript_full.jsonl");
        const nextId = chainIds[i + 1];
        let content = "";
        if (nextId) {
          content +=
            jsonlLine({
              type: "PLANNER_RESPONSE",
              status: "DONE",
              tool_calls: [{ name: "invoke_subagent", args: { Role: `层级-${i + 1}` } }],
            }) +
            jsonlLine({
              type: "GENERIC",
              status: "DONE",
              content: `Created the following subagent:\n${JSON.stringify({ conversationId: nextId })}`,
            });
        }
        // Inject cycle back to rootId from node 2.
        if (i === 2) {
          content +=
            jsonlLine({
              type: "PLANNER_RESPONSE",
              status: "DONE",
              tool_calls: [{ name: "invoke_subagent", args: { Role: "环引用" } }],
            }) +
            jsonlLine({
              type: "GENERIC",
              status: "DONE",
              content: `Created the following subagent:\n${JSON.stringify({ conversationId: rootId })}`,
            });
        }
        content += jsonlLine({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: `节点-${i}完成`,
        });
        writeFileSync(file, content, "utf8");
      }

      // Should auto-transition waiting_log -> active and discover exactly 5 levels (not depth 6, not cycle).
      await waitFor(() => {
        const last = events.at(-1);
        return last?.status === "active" && last.subagents.length === 5;
      });
      const ids = events.at(-1)!.subagents.map((s) => s.id);
      assert.deepEqual(ids, chainIds.slice(1, 6));

      // Truncate root log to empty -> reset destroys entire subtree (no ghost subagents).
      const rootFile = path.join(brainRoot, rootId, ".system_generated", "logs", "transcript_full.jsonl");
      writeFileSync(rootFile, jsonlLine({ type: "PLANNER_RESPONSE", status: "DONE", content: "重置" }), "utf8");

      await waitFor(() => {
        const last = events.at(-1);
        return last?.status === "active" && last.subagents.length === 0;
      });

      ac.abort();
    } finally {
      hub.disposeAll();
    }
  });
});

// ---------------------------------------------------------------------------
// 7. 节点 2 代码审回归测试（B1–B2、M1–M4 与 Minor）
// ---------------------------------------------------------------------------

test("B1: openSafeTranscriptFile closes handle on dev/ino mismatch, post-check mismatch, and read error", async () => {
  const baseResolved = {
    filePath: "C:\\fake\\brain\\conv-b1-0001\\.system_generated\\logs\\transcript_full.jsonl",
    logsDir: "C:\\fake\\brain\\conv-b1-0001\\.system_generated\\logs",
    kind: "full" as const,
    dev: 1n,
    ino: 100n,
  };

  function makeFakeHandle(statDev: bigint, statIno: bigint, readError?: Error) {
    let closed = 0;
    const handle = {
      async stat() {
        return {
          isFile: () => true,
          dev: statDev,
          ino: statIno,
          size: 16n,
          birthtimeNs: 1n,
        };
      },
      async read() {
        if (readError) throw readError;
        return { bytesRead: 0, buffer: Buffer.alloc(0) };
      },
      async close() {
        closed += 1;
      },
      getClosed: () => closed,
    };
    return handle;
  }

  // Case 1: stat ino mismatch after open -> must reject and close handle.
  const mismatchHandle = makeFakeHandle(1n, 999n);
  let openCalls = 0;
  const r1 = await openSafeTranscriptFile("C:\\fake\\brain", "conv-b1-0001", {
    resolve: async () => baseResolved,
    open: async () => {
      openCalls += 1;
      return mismatchHandle as unknown as import("node:fs/promises").FileHandle;
    },
  });
  assert.equal(r1, null);
  assert.equal(openCalls, 1);
  assert.equal(mismatchHandle.getClosed(), 1);

  // Case 2: post-open resolve changes path/ino -> must reject and close handle.
  const postChangeHandle = makeFakeHandle(1n, 100n);
  let resolveCount = 0;
  const r2 = await openSafeTranscriptFile("C:\\fake\\brain", "conv-b1-0001", {
    resolve: async () => {
      resolveCount += 1;
      return resolveCount === 1 ? baseResolved : { ...baseResolved, ino: 200n };
    },
    open: async () => postChangeHandle as unknown as import("node:fs/promises").FileHandle,
  });
  assert.equal(r2, null);
  assert.equal(postChangeHandle.getClosed(), 1);

  // Case 3: matching open succeeds, and tailer closes handle even when read throws or disposes in-flight.
  let activeHandle = makeFakeHandle(1n, 100n, new Error("boom"));
  const errTailer = new JsonlTailer({
    brainRoot: "C:\\fake\\brain",
    conversationId: "conv-b1-0001",
    openTranscriptFile: async () => ({
      fh: activeHandle as unknown as import("node:fs/promises").FileHandle,
      stat: (await activeHandle.stat()) as unknown as import("node:fs").BigIntStats,
      filePath: baseResolved.filePath,
      logsDir: baseResolved.logsDir,
      kind: "full",
    }),
    onLine: () => {},
    onReset: () => {},
  });
  await errTailer.readNow();
  assert.equal(activeHandle.getClosed(), 1);

  // In-flight read blocked by dispose(): no line delivered and handle closed exactly once.
  let releaseRead!: () => void;
  let closeCount = 0;
  const payload = Buffer.from(jsonlLine({ type: "PLANNER_RESPONSE", status: "DONE", content: "迟到数据" }), "utf8");
  const delayedLines: unknown[] = [];
  const delayedHandle = {
    async read(target: Buffer) {
      await new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      payload.copy(target, 0);
      return { bytesRead: payload.length, buffer: target };
    },
    async close() {
      closeCount += 1;
    },
  };
  const inflightTailer = new JsonlTailer({
    brainRoot: "C:\\fake\\brain",
    conversationId: "conv-b1-0001",
    openTranscriptFile: async () => ({
      fh: delayedHandle as unknown as import("node:fs/promises").FileHandle,
      stat: {
        isFile: () => true,
        dev: 1n,
        ino: 100n,
        size: BigInt(payload.length),
        birthtimeNs: 1n,
      } as unknown as import("node:fs").BigIntStats,
      filePath: baseResolved.filePath,
      logsDir: baseResolved.logsDir,
      kind: "full",
    }),
    onLine: (e) => {
      delayedLines.push(e.record);
    },
    onReset: () => {},
  });
  const readPromise = inflightTailer.readNow();
  await waitFor(() => typeof releaseRead === "function");
  inflightTailer.dispose();
  releaseRead();
  await readPromise;
  assert.equal(delayedLines.length, 0);
  assert.equal(closeCount, 1);
});

test("B2 & M3: strict marker anchoring, invalid URI rejection, malformed/oversize batch invalidation, GENERIC:CANCELED", async () => {
  // Marker buried in command output must return null.
  assert.equal(
    extractCreatedSubagentPayload(
      'echo: Created the following subagent:\n{"conversationId":"bad-mid-0000-0001"}',
    ),
    null,
  );
  // Non-string / empty / null logAbsoluteUri must fail both parser and validator.
  assert.equal(
    extractCreatedSubagentPayload(
      'Created the following subagent:\n{"conversationId":"bad-uri-0000-0002","logAbsoluteUri":42}',
    ),
    null,
  );
  assert.equal(
    extractCreatedSubagentPayload(
      'Created the following subagent:\n{"conversationId":"bad-uri-0000-0003","logAbsoluteUri":""}',
    ),
    null,
  );
  assert.equal(
    extractCreatedSubagentPayload(
      'Created the following subagent:\n{"conversationId":"bad-uri-0000-0004","logAbsoluteUri":null}',
    ),
    null,
  );
  assert.equal(await validateLogAbsoluteUri("", "C:\\brain", "conv-valid-0001"), false);
  assert.equal(await validateLogAbsoluteUri(42, "C:\\brain", "conv-valid-0001"), false);
  assert.equal(await validateLogAbsoluteUri(null, "C:\\brain", "conv-valid-0001"), false);

  const discovered: string[] = [];
  const parser = new SubagentTranscriptParser({
    id: "root-b2-0001",
    parentId: "",
    trackState: false,
    onSubagentDiscovered: (info) => discovered.push(info.conversationId),
  });

  // [invoke_subagent, run_command] followed by malformed JSON line -> whole batch invalidated so
  // subsequent run_command receipt cannot be mistaken for invoke_subagent.
  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "invoke_subagent", args: { Role: "甲" } },
        { name: "run_command", args: { CommandLine: "echo ok" } },
      ],
    },
    "full",
  );
  parser.recordMalformedLine();
  parser.processRecord(
    {
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"drift-0000-0000-0001"}',
    },
    "full",
  );
  assert.equal(discovered.length, 0);

  // Oversize truncated receipt invalidates batch too.
  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "run_command", args: { CommandLine: "huge" } },
        { name: "invoke_subagent", args: { Role: "乙" } },
      ],
    },
    "full",
  );
  parser.recordTruncatedLine(999);
  parser.processRecord(
    {
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"after-trunc-0002"}',
    },
    "full",
  );
  assert.equal(discovered.length, 0);

  // Malformed tool_calls array entry abandons pairing for the whole batch.
  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        "not-an-object",
        { name: "invoke_subagent", args: { Role: "丙" } },
      ],
    },
    "full",
  );
  parser.processRecord(
    {
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"bad-tc-0000-0003"}',
    },
    "full",
  );
  assert.equal(discovered.length, 0);

  // Unknown record type invalidates batch, while CHECKPOINT & ERROR_MESSAGE preserve slots.
  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "invoke_subagent", args: { Role: "丁" } }],
    },
    "full",
  );
  parser.processRecord({ type: "CHECKPOINT", status: "DONE" }, "full");
  parser.processRecord({ type: "ERROR_MESSAGE", status: "DONE", error: "transient 503" }, "full");
  parser.processRecord(
    {
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"kept-slot-0004"}',
    },
    "full",
  );
  assert.deepEqual(discovered, ["kept-slot-0004"]);

  parser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "invoke_subagent", args: { Role: "戊" } }],
    },
    "full",
  );
  parser.processRecord({ type: "UNKNOWN_FUTURE_EVENT", status: "DONE" }, "full");
  parser.processRecord(
    {
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"unknown-evt-0005"}',
    },
    "full",
  );
  assert.deepEqual(discovered, ["kept-slot-0004"]);

  // GENERIC:CANCELED consumes slot and sets subagent state to error.
  const subParser = new SubagentTranscriptParser({
    id: "sub-cancel-0001",
    parentId: "root-0001",
    trackState: true,
  });
  subParser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 10" } }],
    },
    "full",
  );
  subParser.processRecord(
    { type: "GENERIC", status: "CANCELED", content: "aborted by user" },
    "full",
  );
  assert.equal(subParser.getState().status, "error");
  assert.equal(subParser.getState().currentAction, undefined);
  assert.equal(subParser.getState().steps.at(-1)?.type, "error");

  // Reset increments step.id epoch so old UI expanded keys do not collide.
  const firstStepId = subParser.getState().steps[0]?.id;
  subParser.reset();
  subParser.processRecord(
    { type: "PLANNER_RESPONSE", status: "DONE", content: "replayed" },
    "full",
  );
  const replayedStepId = subParser.getState().steps[0]?.id;
  assert.ok(firstStepId && replayedStepId);
  assert.notEqual(firstStepId, replayedStepId);
});

test("M1, M2, and pending replay: huge timestamp rejection, snapshot budget, width cap, push reject release, case-insensitive cycle prevention", async () => {
  // Huge created_at (500k chars) must be dropped rather than replicated across steps.
  const hugeTsParser = new SubagentTranscriptParser({
    id: "sub-ts-0001",
    parentId: "root-0001",
    trackState: true,
  });
  hugeTsParser.processRecord(
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2".repeat(500_000),
      model: "m".repeat(500),
      tool_calls: [{ name: "t".repeat(500), args: { ok: true } }],
    },
    "full",
  );
  const hugeTsState = hugeTsParser.getState();
  assert.equal(hugeTsState.startedAt, undefined);
  assert.equal(hugeTsState.updatedAt, undefined);
  assert.equal(hugeTsState.steps[0]?.timestamp, undefined);
  assert.ok((hugeTsState.model?.length ?? 0) <= 128);
  assert.ok((hugeTsState.steps[0]?.name?.length ?? 0) <= 128);

  await withTempDir(async (tmp) => {
    const brainRoot = path.join(tmp, "brain");
    const rootId = "ROOT-CASE-0001";
    const subAId = "SUB-CASE-0002";
    const subBId = "SUB-CASE-0003";
    const subCId = "SUB-CASE-0004";
    const rootLogs = makeTranscriptDir(brainRoot, rootId);
    const rootFile = path.join(rootLogs, "transcript_full.jsonl");
    for (const id of [subAId, subBId, subCId]) {
      const logs = makeTranscriptDir(brainRoot, id);
      writeFileSync(
        path.join(logs, "transcript_full.jsonl"),
        jsonlLine({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "长".repeat(2000),
        }),
        "utf8",
      );
    }

    // Root references lowercase self (cycle), uppercase+lowercase subA (duplicate), subB, and subC (over maxSubagents=2).
    writeFileSync(
      rootFile,
      jsonlLine({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "invoke_subagent", args: { Role: "self-lower" } },
          { name: "invoke_subagent", args: { Role: "dup-upper" } },
          { name: "invoke_subagent", args: { Role: "dup-lower" } },
          { name: "invoke_subagent", args: { Role: "sub-b" } },
          { name: "invoke_subagent", args: { Role: "sub-c" } },
        ],
      }) +
        jsonlLine({
          type: "GENERIC",
          status: "DONE",
          content: `Created the following subagent:\n${JSON.stringify({ conversationId: rootId.toLowerCase() })}`,
        }) +
        jsonlLine({
          type: "GENERIC",
          status: "DONE",
          content: `Created the following subagent:\n${JSON.stringify({ conversationId: subAId })}`,
        }) +
        jsonlLine({
          type: "GENERIC",
          status: "DONE",
          content: `Created the following subagent:\n${JSON.stringify({ conversationId: subAId.toLowerCase() })}`,
        }) +
        jsonlLine({
          type: "GENERIC",
          status: "DONE",
          content: `Created the following subagent:\n${JSON.stringify({ conversationId: subBId })}`,
        }) +
        jsonlLine({
          type: "GENERIC",
          status: "DONE",
          content: `Created the following subagent:\n${JSON.stringify({ conversationId: subCId })}`,
        }),
      "utf8",
    );

    const paseo = createFakePaseo(async (agentId) => ({
      agent: {
        id: agentId,
        provider: "antigravity",
        persistence: { provider: "antigravity", sessionId: rootId },
      },
    }));

    const hub = new SubagentWatchHub({
      brainRoot,
      throttleMs: 10,
      tailerPollIntervalMs: 50,
      maxSubagents: 2,
      maxSnapshotBytes: 1200,
      caseInsensitiveIds: true,
    });

    try {
      const events: WatchSnapshotEvent[] = [];
      const ac = new AbortController();
      hub.subscribe("ag-m12", {
        paseo,
        signal: ac.signal,
        push: async (e) => {
          events.push(e);
        },
      });
      await waitFor(() => (events.at(-1)?.subagents.length ?? 0) === 2);
      const last = events.at(-1)!;
      assert.deepEqual(
        last.subagents.map((s) => s.id),
        [subAId, subBId],
      );
      assert.ok(Buffer.byteLength(JSON.stringify(last), "utf8") <= 1200);
      assert.ok(JSON.stringify(last).includes("省略"));
      ac.abort();
      assert.equal(hub.getActiveSessionCount(), 0);

      // Push rejection releases subscriber and cleans up session.
      const acReject = new AbortController();
      hub.subscribe("ag-reject", {
        paseo,
        signal: acReject.signal,
        push: async () => {
          throw new Error("subscriber disconnected");
        },
      });
      await waitFor(() => hub.getActiveSessionCount() === 0);
    } finally {
      hub.disposeAll();
    }

    // Pending same-ID replay race: first validateUri hangs while root resets and replays same child ID.
    const pendingRootId = "pending-root-0001";
    const pendingChildId = "pending-child-0002";
    const pRootLogs = makeTranscriptDir(brainRoot, pendingRootId);
    const pChildLogs = makeTranscriptDir(brainRoot, pendingChildId);
    const pRootFile = path.join(pRootLogs, "transcript_full.jsonl");
    writeFileSync(
      path.join(pChildLogs, "transcript_full.jsonl"),
      jsonlLine({ type: "PLANNER_RESPONSE", status: "DONE", content: "child ready" }),
      "utf8",
    );
    const rootContent =
      jsonlLine({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "竞态子代理" } }],
      }) +
      jsonlLine({
        type: "GENERIC",
        status: "DONE",
        content: `Created the following subagent:\n${JSON.stringify({ conversationId: pendingChildId })}`,
      });
    writeFileSync(pRootFile, rootContent, "utf8");

    const resolvers: Array<() => void> = [];
    const pendingHub = new SubagentWatchHub({
      brainRoot,
      throttleMs: 10,
      tailerPollIntervalMs: 40,
      validateUri: async () => {
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        return true;
      },
    });
    const pendingPaseo = createFakePaseo(async (agentId) => ({
      agent: {
        id: agentId,
        provider: "antigravity",
        persistence: { provider: "antigravity", sessionId: pendingRootId },
      },
    }));

    try {
      const pEvents: WatchSnapshotEvent[] = [];
      const acP = new AbortController();
      pendingHub.subscribe("ag-pending", {
        paseo: pendingPaseo,
        signal: acP.signal,
        push: async (e) => {
          pEvents.push(e);
        },
      });
      await waitFor(() => resolvers.length === 1);

      // Truncate then rewrite root file with identical child ID to force reset while gen-0 check is pending.
      writeFileSync(pRootFile, "", "utf8");
      await delay(80);
      writeFileSync(pRootFile, rootContent, "utf8");
      await waitFor(() => resolvers.length === 2);

      // Release stale gen-0 validation first, then current gen-2 validation.
      resolvers[0]!();
      await delay(30);
      assert.equal(pEvents.at(-1)?.subagents.length ?? 0, 0);

      resolvers[1]!();
      await waitFor(() => pEvents.at(-1)?.subagents.length === 1);
      assert.equal(pEvents.at(-1)?.subagents[0]?.id, pendingChildId);
      assert.equal(pEvents.at(-1)?.subagents[0]?.status, "done");
      acP.abort();
    } finally {
      pendingHub.disposeAll();
    }
  });
});
