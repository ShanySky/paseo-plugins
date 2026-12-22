import type {
  AgentToolDefinition,
  PluginHookAgent,
  PluginHookRequests,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import type { SessionPolicyPreferences } from "../shared/settings";
import { SESSION_POLICY_MARKER, SESSION_POLICY_PROMPT } from "./session-routing-prompt";

export const WORKTREE_BLOCKED_ERROR_MESSAGE = [
  "[paseo-session-policy] 已拒绝将 Paseo 工作区绑定到 worktree：",
  "1. 请改用 isolation: \"local\"（项目本地根目录）创建 Paseo 工作区；",
  "2. 本策略禁止的是将 Paseo 工作区容器绑定到 worktree，不禁止在终端正常使用 Git 原生工作树分支（例如 git worktree add）；",
  "3. 如确需临时允许创建 Paseo worktree 工作区，请在 Paseo「设置 → 插件 → Paseo 会话策略」中关闭「禁止 Paseo 工作区绑定 worktree（blockWorktreeWorkspace）」开关。",
].join("\n");

export interface AgentPolicyHandle {
  readonly workspaceId?: string | null;
  refresh(): Promise<{ agent: { workspaceId?: string | null } } | null>;
  detach(): Promise<void>;
}

export interface AgentPolicyClient {
  agents: {
    ref(agentId: string): AgentPolicyHandle;
  };
}

/** @deprecated Use `AgentPolicyClient`. */
export type AgentDetachClient = AgentPolicyClient;

/**
 * Rejects Paseo `worktree` workspace creation requests when `blockWorktreeWorkspace` is enabled.
 */
export function evaluateWorkspaceCreateBefore(
  request: PluginHookRequests["workspace.create.before"],
  prefs: SessionPolicyPreferences,
): void {
  if (!prefs.blockWorktreeWorkspace) {
    return;
  }

  if (request.source.kind === "worktree") {
    throw new Error(WORKTREE_BLOCKED_ERROR_MESSAGE);
  }
}

/**
 * Rejects Paseo-managed worktree creation requests (for example MCP `create_workspace(isolation: "worktree")`
 * which invokes `createPaseoWorktree` directly without `workspace.create.before`) when
 * `blockWorktreeWorkspace` is enabled. Does not affect terminal `git worktree add`.
 */
export function evaluateWorktreeCreateBefore(
  _request: PluginHookRequests["worktree.create.before"],
  prefs: SessionPolicyPreferences,
): void {
  if (!prefs.blockWorktreeWorkspace) {
    return;
  }

  throw new Error(WORKTREE_BLOCKED_ERROR_MESSAGE);
}

/**
 * Automatically detaches newly created non-background child agents ONLY when the child resides in
 * a different workspace from its parent agent (`Boolean(childWs) && Boolean(parentWs) && childWs !== parentWs`).
 * Same-workspace child agents retain parent ownership so native completion callbacks and cleanup remain intact.
 * Returns `true` if `detach()` was invoked, `false` otherwise.
 */
export async function handleAgentCreateAfter(
  agent: Pick<PluginHookAgent, "id" | "background" | "parentAgentId" | "workspaceId">,
  prefs: SessionPolicyPreferences,
  paseo: AgentPolicyClient,
): Promise<boolean> {
  if (!prefs.autoDetachSubagents) {
    return false;
  }
  if (agent.background || agent.parentAgentId === null) {
    return false;
  }

  const childWs = agent.workspaceId;
  if (!childWs) {
    return false;
  }

  let parentWs: string | null = null;
  try {
    const refreshed = await paseo.agents.ref(agent.parentAgentId).refresh();
    parentWs = refreshed?.agent.workspaceId ?? null;
  } catch (err) {
    console.error(
      `[paseo-session-policy] Failed to inspect parent agent ${agent.parentAgentId} before auto-detach for ${agent.id}:`,
      err,
    );
    return false;
  }

  if (!parentWs || childWs === parentWs) {
    return false;
  }

  await paseo.agents.ref(agent.id).detach();
  return true;
}

/**
 * Appends session policy guidance and the `mark_agent_read` tool on `agent.open.before`
 * for interactive, non-background agents while avoiding duplicate entries.
 */
export function evaluateAgentOpenBefore(
  request: PluginSessionOpenRequest,
  prefs: SessionPolicyPreferences,
  markAgentReadTool?: AgentToolDefinition,
): PluginSessionOpenRequest | undefined {
  if (request.background || request.purpose !== "interactive") {
    return undefined;
  }

  const existingPrompts = request.appendSystemPrompt ?? [];
  const shouldAppendPrompt =
    prefs.injectRoutingGuidance &&
    !existingPrompts.some((entry) => entry.includes(SESSION_POLICY_MARKER));

  const existingTools = request.tools ?? [];
  const shouldAppendTool =
    Boolean(markAgentReadTool) &&
    !existingTools.some((tool) => tool.name === markAgentReadTool?.name);

  if (!shouldAppendPrompt && !shouldAppendTool) {
    return undefined;
  }

  return {
    ...request,
    ...(shouldAppendPrompt ? { appendSystemPrompt: [...existingPrompts, SESSION_POLICY_PROMPT] } : {}),
    ...(shouldAppendTool && markAgentReadTool ? { tools: [...existingTools, markAgentReadTool] } : {}),
  };
}
