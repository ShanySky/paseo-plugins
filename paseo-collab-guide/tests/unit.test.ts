import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { AgentToolDefinition, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  COLLAB_GUIDE_AUTO_PROMPT,
  COLLAB_GUIDE_MANUAL_ONLY_PROMPT,
  COLLAB_GUIDE_MARKER,
  COLLAB_GUIDE_REFERENCE_PATH,
  COLLAB_ROLE_LABEL_KEY,
} from "../server/collab-guide-prompt";
import { evaluateAgentOpenBefore } from "../server/guide";
import { COLLAB_GUIDE_DEFAULTS, parseCollabGuideSettings } from "../shared/settings";

function makeOpenRequest(overrides: Partial<PluginSessionOpenRequest> = {}): PluginSessionOpenRequest {
  return {
    agentId: "agent_1",
    workspaceId: "wks_1",
    provider: "better-paseo-antigravity",
    cwd: "E:/Programs/project/cnooc/visualization",
    reason: "create",
    purpose: "interactive",
    title: "测试会话",
    background: false,
    labels: {},
    metadata: {},
    appendSystemPrompt: [],
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
  };
}

describe("paseo-collab-guide settings", () => {
  it("falls back to defaults for empty or invalid input", () => {
    assert.deepEqual(parseCollabGuideSettings(null), COLLAB_GUIDE_DEFAULTS);
    assert.deepEqual(parseCollabGuideSettings({ enabled: "yes" }), COLLAB_GUIDE_DEFAULTS);
    assert.deepEqual(
      parseCollabGuideSettings({ enabled: true, allowAutoReadOnlyTriggers: false }),
      { enabled: true, allowAutoReadOnlyTriggers: false },
    );
  });
});

describe("paseo-collab-guide agent.open.before", () => {
  it("injects compact auto collaboration prompt within budget for normal interactive non-background sessions", () => {
    const req = makeOpenRequest();
    const res = evaluateAgentOpenBefore(req, COLLAB_GUIDE_DEFAULTS);
    assert.ok(res);
    assert.equal(res.appendSystemPrompt?.length, 1);
    const prompt = res.appendSystemPrompt?.[0] ?? "";
    assert.equal(prompt, COLLAB_GUIDE_AUTO_PROMPT);
    assert.ok(
      Buffer.byteLength(prompt, "utf8") <= 614,
      `COLLAB_GUIDE_AUTO_PROMPT exceeds 0.6 KB budget: ${Buffer.byteLength(prompt, "utf8")} bytes`,
    );
    assert.ok(prompt.includes(COLLAB_GUIDE_MARKER));
    assert.ok(prompt.includes("list_profiles"));
    assert.ok(prompt.includes("windows"));
    assert.ok(prompt.includes("balances"));
    assert.ok(prompt.includes("credits"));
    assert.ok(prompt.includes("paseo-committee"));
    assert.ok(prompt.includes("paseo-advisor"));
    assert.ok(prompt.includes("paseo-handoff"));
    assert.ok(prompt.includes("交权后旧会话立即停写"));
    assert.ok(prompt.includes(`labels.${COLLAB_ROLE_LABEL_KEY}`));
    assert.ok(prompt.includes("禁递归"));
    assert.ok(prompt.includes("以项目规则为准"));
    assert.ok(prompt.includes(COLLAB_GUIDE_REFERENCE_PATH));

    const referenceDoc = readFileSync(path.resolve(process.cwd(), "REFERENCE.md"), "utf8");
    assert.ok(referenceDoc.includes("周配额不足但点数充裕时照常可用 Codex"));
    assert.ok(referenceDoc.includes("不做过期或节省判断"));
    assert.ok(referenceDoc.includes("settings.systemPrompt"));
    assert.ok(referenceDoc.includes('isolation: "local"'));
    assert.ok(referenceDoc.includes("git worktree add"));
    assert.ok(referenceDoc.includes("最多 2 轮"));
    assert.ok(referenceDoc.includes("REVISE"));
  });

  it("injects compact manual-only prompt within budget when allowAutoReadOnlyTriggers is false", () => {
    const req = makeOpenRequest();
    const res = evaluateAgentOpenBefore(req, { enabled: true, allowAutoReadOnlyTriggers: false });
    assert.ok(res);
    const prompt = res.appendSystemPrompt?.[0] ?? "";
    assert.equal(prompt, COLLAB_GUIDE_MANUAL_ONLY_PROMPT);
    assert.ok(
      Buffer.byteLength(prompt, "utf8") <= 614,
      `COLLAB_GUIDE_MANUAL_ONLY_PROMPT exceeds 0.6 KB budget: ${Buffer.byteLength(prompt, "utf8")} bytes`,
    );
    assert.ok(prompt.includes("仅显式调用模式"));
    assert.ok(prompt.includes(COLLAB_GUIDE_REFERENCE_PATH));
  });

  it("skips injection when master switch enabled is false", () => {
    const req = makeOpenRequest();
    const res = evaluateAgentOpenBefore(req, { enabled: false, allowAutoReadOnlyTriggers: true });
    assert.equal(res, undefined);
  });

  it("skips injection for background or history sessions", () => {
    assert.equal(evaluateAgentOpenBefore(makeOpenRequest({ background: true }), COLLAB_GUIDE_DEFAULTS), undefined);
    assert.equal(evaluateAgentOpenBefore(makeOpenRequest({ purpose: "history" }), COLLAB_GUIDE_DEFAULTS), undefined);
  });

  it("skips injection for read-only advisor and committee child agents to prevent recursion", () => {
    const advisorReq = makeOpenRequest({ labels: { [COLLAB_ROLE_LABEL_KEY]: "advisor" } });
    const committeeReq = makeOpenRequest({ labels: { [COLLAB_ROLE_LABEL_KEY]: "COMMITTEE" } });
    assert.equal(evaluateAgentOpenBefore(advisorReq, COLLAB_GUIDE_DEFAULTS), undefined);
    assert.equal(evaluateAgentOpenBefore(committeeReq, COLLAB_GUIDE_DEFAULTS), undefined);
  });

  it("does not suppress normal implementation subagents without advisor/committee role label", () => {
    const implReq = makeOpenRequest({ labels: { owner_pm: "PM-AIC", task: "T-01" } });
    const res = evaluateAgentOpenBefore(implReq, COLLAB_GUIDE_DEFAULTS);
    assert.ok(res);
    assert.equal(res.appendSystemPrompt?.length, 1);
  });

  it("deduplicates when marker already exists", () => {
    const req = makeOpenRequest({ appendSystemPrompt: [COLLAB_GUIDE_AUTO_PROMPT] });
    assert.equal(evaluateAgentOpenBefore(req, COLLAB_GUIDE_DEFAULTS), undefined);
  });

  it("preserves existing appendSystemPrompt and tools in both chaining orders with paseo-session-policy", () => {
    const fakeMarkReadTool = {
      name: "mark_agent_read",
      description: "stub",
    } as unknown as AgentToolDefinition;

    // Order A: session-policy first, then collab-guide
    const afterPolicy = makeOpenRequest({
      appendSystemPrompt: ["[paseo-session-policy] base policy"],
      tools: [fakeMarkReadTool],
    });
    const orderA = evaluateAgentOpenBefore(afterPolicy, COLLAB_GUIDE_DEFAULTS);
    assert.ok(orderA);
    assert.equal(orderA.appendSystemPrompt?.length, 2);
    assert.ok(orderA.appendSystemPrompt?.[0].includes("[paseo-session-policy]"));
    assert.ok(orderA.appendSystemPrompt?.[1].includes(COLLAB_GUIDE_MARKER));
    assert.equal(orderA.tools.length, 1);
    assert.equal(orderA.tools[0].name, "mark_agent_read");

    // Order B: collab-guide first, then simulated session-policy preserving existing prompt/tools
    const afterGuide = evaluateAgentOpenBefore(makeOpenRequest(), COLLAB_GUIDE_DEFAULTS);
    assert.ok(afterGuide);
    const orderB: PluginSessionOpenRequest = {
      ...afterGuide,
      appendSystemPrompt: [...(afterGuide.appendSystemPrompt ?? []), "[paseo-session-policy] base policy"],
      tools: [...afterGuide.tools, fakeMarkReadTool],
    };
    assert.equal(orderB.appendSystemPrompt?.length, 2);
    assert.ok(orderB.appendSystemPrompt?.[0].includes(COLLAB_GUIDE_MARKER));
    assert.ok(orderB.appendSystemPrompt?.[1].includes("[paseo-session-policy]"));
    assert.equal(orderB.tools.length, 1);
    assert.equal(orderB.tools[0].name, "mark_agent_read");
  });
});
