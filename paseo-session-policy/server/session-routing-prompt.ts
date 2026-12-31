import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Marker prefix used to avoid appending the same policy block twice in one open request.
 */
export const SESSION_POLICY_MARKER = "[paseo-session-policy]";

const PLUGIN_ID = "paseo-session-policy";

export interface ResolveReferenceDocPathOptions {
  readonly paseoHome?: string;
}

function resolveFromPaseoConfig(paseoHome: string): string | null {
  try {
    const configPath = path.join(paseoHome, "config.json");
    if (!existsSync(configPath)) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
      plugins?: Record<string, { path?: unknown } | undefined>;
    };
    const pluginDir = parsed?.plugins?.[PLUGIN_ID]?.path;
    if (typeof pluginDir === "string" && pluginDir.trim().length > 0) {
      const candidate = path.resolve(pluginDir.trim(), "REFERENCE.md");
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // Ignore missing or unreadable Paseo config and fall back safely.
  }
  return null;
}

/**
 * Resolves the deployed `REFERENCE.md` path from `PASEO_HOME/config.json` without hardcoding
 * machine-specific paths and without relying on `import.meta.url`, `__dirname`, or `process.cwd()`
 * (all of which are absent or unreliable when bundled into CommonJS by Paseo's host compiler).
 */
export function resolveReferenceDocPath(options: ResolveReferenceDocPathOptions = {}): string {
  const paseoHome = options.paseoHome ?? (process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo"));
  const fromConfig = resolveFromPaseoConfig(paseoHome);
  if (fromConfig) {
    return fromConfig;
  }

  return "REFERENCE.md";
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
1. 独立会话禁用 conversations/worktree，用 mcp_paseo_create_workspace(title, isolation: "local") + mcp_paseo_create_agent（允许终端 git worktree add）。
2. 同工作区 Paseo 子代理承接独立审核、长耗时深度调研分析、写入/命令/跨池异构（有 .agents/agents/<角色>.md 先 read_file）；invoke_subagent/spawn_agent 仅限短平快纯只读快查（AGY/Codex 统一）。
3. 默认 settings.modeId: "full-access"；未指定供应商的 Gemini 模型默认走 better-paseo-antigravity（查 list_profiles/list_models 传 better-paseo-antigravity/<model>）。
4. 发信固定 activeTurnBehavior: "interrupt"、notifyOnFinish: false；派发必告 agentId 要求主动回报；中断先核查现场安全停靠（急切先落盘）；共用心跳限1个（常规 maxRuns: 1）。AGY Gemini 派发 Paseo 子会话预计 >4m 默认用 maxRuns: 4（含小上下文），cron 设在 +4/+8/+12/+16 分钟。前 3 次零工具纯缓存保活，仅极短确认，不调工具、不续挂。第 4 次 +16m 首次实质核查，正常退回 maxRuns: 1、15–20 分钟巡检。≤4m 可单查，整批提前核收完即删心跳（delete_heartbeat）。
5. 同工作区子代理完结不自动归档，父会话核收无误后调 mcp_paseo_mark_agent_read。
细则 read_file：${SESSION_POLICY_REFERENCE_PATH}`;
