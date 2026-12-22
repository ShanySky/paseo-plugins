import {
  type AgentToolDefinition,
  type AgentToolResult,
  defineAgentTool,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import type { SessionPolicyPreferences } from "../shared/settings";
import { clearLocalAgentAttention } from "./daemon-attention-client";

export const MARK_AGENT_READ_TOOL_NAME = "mark_agent_read";

export interface MarkAgentReadSnapshot {
  readonly id: string;
  readonly status: string;
  readonly requiresAttention?: boolean;
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly pendingPermissions?: ReadonlyArray<unknown> | null;
  readonly lastError?: string;
}

export interface MarkAgentReadHandle {
  refresh(): Promise<{ agent: MarkAgentReadSnapshot } | null>;
}

export interface MarkAgentReadClient {
  agents: {
    ref(agentId: string): MarkAgentReadHandle;
  };
}

export type ClearAgentAttentionFn = (
  agentId: string,
  options?: { signal?: AbortSignal },
) => Promise<void>;

export interface MarkAgentReadDeps {
  getPrefs: () => Promise<SessionPolicyPreferences>;
  paseo: MarkAgentReadClient;
  clearAttention: ClearAgentAttentionFn;
  signal?: AbortSignal;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Validates settings and target agent state, protects `error` / `permission` indicators,
 * clears normal attention via `clear_agent_attention`, and verifies post-clear state.
 */
export async function executeMarkAgentRead(
  input: { agentId: string },
  deps: MarkAgentReadDeps,
): Promise<AgentToolResult> {
  const prefs = await deps.getPrefs();
  if (!prefs.enableMarkAgentRead) {
    return {
      text: "已禁用标记已读工具：请在 Paseo「设置 → 插件 → Paseo 会话策略」中开启「允许父会话核收后显式标记子代理已读（enableMarkAgentRead）」开关后再调用。",
      structuredContent: {
        cleared: false,
        reason: "disabled",
        setting: "enableMarkAgentRead",
      },
      isError: true,
    };
  }

  const agentId = typeof input.agentId === "string" ? input.agentId.trim() : "";
  if (!agentId) {
    return {
      text: "参数无效：agentId 不能为空。",
      structuredContent: {
        cleared: false,
        reason: "invalid_input",
      },
      isError: true,
    };
  }

  const handle = deps.paseo.agents.ref(agentId);
  let beforeResult: { agent: MarkAgentReadSnapshot } | null;
  try {
    beforeResult = await handle.refresh();
  } catch (err) {
    return {
      text: `查询目标会话 ${agentId} 状态失败：${errorMessage(err)}`,
      structuredContent: {
        cleared: false,
        reason: "refresh_failed",
        agentId,
      },
      isError: true,
    };
  }

  const before = beforeResult?.agent;
  if (!before) {
    return {
      text: `未找到目标会话 ${agentId}，无法标记已读。`,
      structuredContent: {
        cleared: false,
        reason: "not_found",
        agentId,
      },
      isError: true,
    };
  }

  const pendingPermissionCount = before.pendingPermissions?.length ?? 0;
  if (pendingPermissionCount > 0 || before.attentionReason === "permission") {
    return {
      text: `已拒绝清除会话 ${agentId} 的待处理提示：目标会话存在 ${pendingPermissionCount} 条待审批权限请求（attentionReason=${String(before.attentionReason ?? null)}），请先处理权限审批后再核收。`,
      structuredContent: {
        cleared: false,
        reason: "protected_permission",
        agentId,
        status: before.status,
        attentionReason: before.attentionReason ?? null,
        pendingPermissionCount,
      },
      isError: true,
    };
  }

  if (before.attentionReason === "error" || before.status === "error") {
    return {
      text: `已拒绝清除会话 ${agentId} 的错误红点：目标会话处于错误状态（status=${before.status}, attentionReason=${String(before.attentionReason ?? null)}），为防止误消告警不予清除，请人工排查或介入处理。`,
      structuredContent: {
        cleared: false,
        reason: "protected_error",
        agentId,
        status: before.status,
        attentionReason: before.attentionReason ?? null,
        ...(before.lastError ? { lastError: before.lastError } : {}),
      },
      isError: true,
    };
  }

  if (before.requiresAttention !== true) {
    return {
      text: `会话 ${agentId} 当前无待看红点（requiresAttention=${String(Boolean(before.requiresAttention))}, status=${before.status}），无需重复清除。`,
      structuredContent: {
        cleared: false,
        alreadyRead: true,
        reason: "no_attention",
        agentId,
        status: before.status,
        attentionReason: before.attentionReason ?? null,
      },
      isError: false,
    };
  }

  if (before.attentionReason != null && before.attentionReason !== "finished") {
    return {
      text: `已拒绝清除会话 ${agentId} 的提示：受保护的提醒类型（attentionReason=${String(before.attentionReason)}）。`,
      structuredContent: {
        cleared: false,
        reason: "protected_attention_reason",
        agentId,
        status: before.status,
        attentionReason: before.attentionReason,
      },
      isError: true,
    };
  }

  try {
    await deps.clearAttention(agentId, { signal: deps.signal });
  } catch (err) {
    return {
      text: `调用 clear_agent_attention 清除会话 ${agentId} 红点失败：${errorMessage(err)}`,
      structuredContent: {
        cleared: false,
        reason: "clear_failed",
        agentId,
      },
      isError: true,
    };
  }

  let afterResult: { agent: MarkAgentReadSnapshot } | null;
  try {
    afterResult = await handle.refresh();
  } catch (err) {
    return {
      text: `已发送清除指令，但回查会话 ${agentId} 状态失败：${errorMessage(err)}`,
      structuredContent: {
        cleared: false,
        reason: "verify_failed",
        agentId,
      },
      isError: true,
    };
  }

  const after = afterResult?.agent;
  if (!after) {
    return {
      text: `已发送清除指令，但回查未获取到会话 ${agentId} 最新快照。`,
      structuredContent: {
        cleared: false,
        reason: "verify_failed",
        agentId,
      },
      isError: true,
    };
  }

  if (after.requiresAttention === true) {
    return {
      text: `调用 clear_agent_attention 后回查发现会话 ${agentId} 仍处于待看状态（requiresAttention=true, attentionReason=${String(after.attentionReason ?? null)}），清除未生效。`,
      structuredContent: {
        cleared: false,
        reason: "clear_not_effective",
        agentId,
        status: after.status,
        attentionReason: after.attentionReason ?? null,
      },
      isError: true,
    };
  }

  return {
    text: `已将会话 ${agentId} 标记为已读并确认红点清除（原提醒类型：${String(before.attentionReason ?? null)}，当前状态：${after.status}）。`,
    structuredContent: {
      cleared: true,
      agentId,
      previousAttentionReason: before.attentionReason ?? null,
      status: after.status,
      requiresAttention: after.requiresAttention ?? false,
      attentionReason: after.attentionReason ?? null,
    },
    isError: false,
  };
}

/**
 * Creates the `mark_agent_read` Paseo agent tool injected into interactive non-background sessions.
 */
export function createMarkAgentReadTool(
  getPrefs: () => Promise<SessionPolicyPreferences>,
  clearAttention: ClearAgentAttentionFn = clearLocalAgentAttention,
): AgentToolDefinition {
  return defineAgentTool({
    name: MARK_AGENT_READ_TOOL_NAME,
    title: "标记会话已读",
    description:
      "在父会话核收完子代理交付并确认无需人工介入后，显式清除子代理的 finished 等常规待看红点；自动保护 error 与 permission 状态红点不误消。",
    input: z.object({
      agentId: z
        .string()
        .trim()
        .min(1)
        .describe("已完成核收且确认无需人工介入的目标子代理 agentId"),
    }),
    async execute(input, context) {
      return executeMarkAgentRead(input, {
        getPrefs,
        paseo: context.paseo,
        clearAttention,
        signal: context.signal,
      });
    },
  });
}
