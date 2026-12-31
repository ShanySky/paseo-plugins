import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import {
  SESSION_POLICY_DEFAULTS,
  SESSION_POLICY_SETTINGS,
  type SessionPolicyPreferences,
} from "../shared/settings";

export function SessionPolicySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(SESSION_POLICY_SETTINGS);
  const values = settings.status === "ready" ? settings.values : SESSION_POLICY_DEFAULTS;
  const ready = settings.status === "ready";

  const savePatch = (patch: Partial<SessionPolicyPreferences>) => {
    if (!ready) return;
    void settings.save({ ...values, ...patch }, settings.revision);
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 16 : 24,
        gap: 20,
      }}
    >
      <SettingsSection
        title="Paseo 会话默认策略"
        info="控制跨工作区独立会话自动脱离、worktree 工作区拦截、交互式路由与子代理分流提醒注入，以及核收后显式标记已读工具。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="仅自动脱离跨工作区新建独立会话（autoDetachSubagents）"
            hint="在新建独立工作区（如左侧边栏新开卡片）创建非后台 Paseo 会话后自动执行 detach，避免父归档连带归档；同工作区直接拉起的临时审者或子任务保留父子关系。"
            value={values.autoDetachSubagents}
            disabled={!ready || settings.saving}
            onValueChange={(autoDetachSubagents) => savePatch({ autoDetachSubagents })}
          />
          <SettingsSwitch
            label="禁止 Paseo 工作区绑定 worktree（blockWorktreeWorkspace）"
            hint="默认拒绝 isolation 为 worktree 的 Paseo 工作区创建，引导改用 local 根目录；不禁止在终端使用 git worktree add 创建 Git 原生工作树分支。"
            value={values.blockWorktreeWorkspace}
            disabled={!ready || settings.saving}
            onValueChange={(blockWorktreeWorkspace) => savePatch({ blockWorktreeWorkspace })}
          />
          <SettingsSwitch
            label="注入会话路由、子代理分流与中断停靠提醒（injectRoutingGuidance）"
            hint={'仅向非后台交互式会话注入 Paseo 子代理分层分流、固定 activeTurnBehavior: "interrupt" 安全停靠（含 agy manage_subagents revive）、共用心跳（常规 maxRuns: 1）与 mark_agent_read 使用指引。AGY Gemini 派发 Paseo 子会话预计 >4m 时默认用 maxRuns: 4（含小上下文），cron 设在 +4/+8/+12/+16 分钟。前 3 次零工具纯缓存保活，仅极短确认，不调工具、不续挂。第 4 次 +16m 首次实质核查，之后正常推进时退回 maxRuns: 1、每 15–20 分钟巡检。预计 ≤4m 可单查，整批提前核收完即删心跳。'}
            value={values.injectRoutingGuidance}
            disabled={!ready || settings.saving}
            onValueChange={(injectRoutingGuidance) => savePatch({ injectRoutingGuidance })}
          />
          <SettingsSwitch
            label="允许父会话核收后显式标记子代理已读（enableMarkAgentRead）"
            hint="开启后，父会话核收完同工作区子代理且确认无需人工介入时，可调用 mark_agent_read(agentId) 清除 finished 等常规待看红点；自动保护 error 与 permission 状态红点不被误消。"
            value={values.enableMarkAgentRead}
            disabled={!ready || settings.saving}
            onValueChange={(enableMarkAgentRead) => savePatch({ enableMarkAgentRead })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="说明与重置">
        <SettingsCard>
          <SettingsRow
            label="与 Git 原生工作树的区别"
            hint="拦截开关仅限制 Paseo 工作区容器绑到 worktree，终端命令 git worktree add 不受影响。"
          />
          <SettingsAction
            label="恢复默认策略（全部开启）"
            actionLabel="重置"
            disabled={!ready || settings.saving}
            onPress={() => {
              if (ready) void settings.reset();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
