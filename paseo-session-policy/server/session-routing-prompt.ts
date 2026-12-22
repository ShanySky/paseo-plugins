import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Marker prefix used to avoid appending the same policy block twice in one open request.
 */
export const SESSION_POLICY_MARKER = "[paseo-session-policy]";

function resolveReferenceDocPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const directCandidate = path.resolve(currentDir, "..", "REFERENCE.md");
  if (existsSync(directCandidate)) {
    return directCandidate;
  }
  const parentCandidate = path.resolve(currentDir, "..", "..", "REFERENCE.md");
  if (existsSync(parentCandidate)) {
    return parentCandidate;
  }
  return directCandidate;
}

/**
 * Authoritative on-demand reference document path deployed alongside the plugin.
 */
export const SESSION_POLICY_REFERENCE_PATH = resolveReferenceDocPath();

/**
 * Compact hard-boundary instructions injected into interactive, non-background Paseo sessions
 * via `agent.open.before`. Detailed playbooks live in `REFERENCE.md`.
 */
export const SESSION_POLICY_PROMPT = `${SESSION_POLICY_MARKER} 会话规则：
1. 独立会话禁用 conversations/worktree 容器，用 mcp_paseo_create_workspace(title, isolation: "local") + mcp_paseo_create_agent（允许终端 git worktree add）。
2. 同工作区 Paseo 子代理承接独立审核与写入/命令/跨池子任务（有 .agents/agents/<角色>.md 时首步 read_file）；invoke_subagent/spawn_agent 承接同系列纯只读定位与调研。
3. 默认 settings.modeId: "full-access"；未指定供应商的 Gemini 模型默认走 better-paseo-antigravity（如 hydrogen → gemini-4-hydrogen，其余按 list_models）。
4. 发信固定 activeTurnBehavior: "interrupt"、notifyOnFinish: false；派发必告 agentId 并要求主动回报；被中断先核查现场安全停靠（急切先落盘）再承接；共用心跳限 1 个（常规 maxRuns: 1）。AGY Gemini 预计 >10m 可用 maxRuns: 4，cron 设在 +4/+8/+12/+16 分钟。前 3 次零工具纯缓存保活，仅极短确认，不调工具、不续挂。第 4 次 +16m 首次实质核查，均正常则退回 maxRuns: 1、每 15–20 分钟巡检。小上下文不强制保活，整批提前核收完即删心跳（delete_heartbeat）。
5. 同工作区子代理完结不自动归档，父会话核收无未结关注后调 mcp_paseo_mark_agent_read。
细则 read_file：${SESSION_POLICY_REFERENCE_PATH}`;
