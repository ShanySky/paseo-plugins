Paseo Session Policy enforces default workspace, agent-lifecycle, tiered subagent routing, and post-review read-marking policies on the Paseo daemon.

## What it does

- **Cross-workspace auto-detach**: Uses `agent.create.after` to compare the new non-background agent's `workspaceId` with its parent agent's `workspaceId`. Only cross-workspace child sessions are automatically detached (preventing parent archival from cascading to independent sidebar sessions), while same-workspace temporary reviewers or helpers keep parent ownership.
- **Reject Paseo worktree workspaces**: Uses `workspace.create.before` and `worktree.create.before` to reject Paseo-managed `worktree` workspace/worktree creation requests with a clear error message directing callers to `local` workspaces (while explicitly noting that terminal `git worktree add` remains allowed for branch isolation).
- **Interactive routing, tiered subagents, and `interrupt` collaboration guidance**: Uses `agent.open.before` to append `[paseo-session-policy]` guidance for interactive, non-background agents, covering Paseo session defaults (`local` workspace, `full-access` mode, `better-paseo-antigravity` as the default provider for unspecified Gemini models, with model IDs resolved via `list_profiles` or `list_models` as `better-paseo-antigravity/<model>`), tiered subagent routing (same-workspace Paseo agents for reviews, long-running deep research/analysis, and write/command/cross-pool tasks with `.agents/agents/<role>.md` reuse and no auto-archival vs. built-in subagents strictly for quick, read-only lookup/search across both AGY and Codex), `activeTurnBehavior: "interrupt"` with safe-stop resumption (including `agy` `manage_subagents(Action="list")` + `send_message` revive), shared heartbeat checks, and `mark_agent_read` usage.

  共用心跳常规使用 `maxRuns: 1`。AGY Gemini 派发 Paseo 子会话预计 >4m 时默认用 maxRuns: 4（含小上下文），cron 设在 +4/+8/+12/+16 分钟。前 3 次零工具纯缓存保活，仅极短确认，不调工具、不续挂。第 4 次 +16m 首次实质核查，之后正常推进时退回 maxRuns: 1、每 15–20 分钟巡检。预计 ≤4m 可单查，整批提前核收完即删心跳。
- **Explicit `mark_agent_read` agent tool**: Injects `mark_agent_read(agentId)` (exposed as `mcp_paseo_mark_agent_read` in AGY) into interactive, non-background sessions so parent sessions can explicitly clear normal `finished` attention indicators via the local daemon `clear_agent_attention` wire protocol after reviewing child deliverables. Automatically protects `error` and `permission` states from accidental clearing and verifies post-clear state.

## Settings

All four policies are enabled by default and can be toggled individually in **Settings > Plugins > Paseo Session Policy** (`host` scope):

- `autoDetachSubagents` (default: `true`)
- `blockWorktreeWorkspace` (default: `true`)
- `injectRoutingGuidance` (default: `true`)
- `enableMarkAgentRead` (default: `true`)

## Requirements and limits

- Requires Paseo `>=0.19.2` with plugins enabled on the host daemon.
- `mark_agent_read` connects briefly to the local daemon via its owner IPC endpoint (`ownerEndpoint` in `PASEO_HOME/paseo.pid` or `worker-owner-endpoint.json`, falling back to the local `listen` target with legacy `local-credential` on older daemons) solely to send `clear_agent_attention` for non-error, non-permission attention indicators.
- Reads and persists only the plugin's own host-scoped settings via the Paseo plugin settings API; sends no external network requests and touches no files outside Paseo daemon hooks and local daemon connection metadata.
