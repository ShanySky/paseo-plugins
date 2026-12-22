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
  COLLAB_GUIDE_DEFAULTS,
  COLLAB_GUIDE_SETTINGS,
  type CollabGuidePreferences,
} from "../shared/settings";

export function CollabGuideSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(COLLAB_GUIDE_SETTINGS);
  const values = settings.status === "ready" ? settings.values : COLLAB_GUIDE_DEFAULTS;
  const ready = settings.status === "ready";

  const savePatch = (patch: Partial<CollabGuidePreferences>) => {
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
        title="Paseo 协作引导"
        info="控制是否向 Paseo 交互式会话注入跨模型协作引导（paseo-committee / paseo-advisor / paseo-handoff），不绑定具体 Profile 名称，也不影响 paseo-session-policy 底层策略。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用协作引导注入（enabled）"
            hint="关闭后将完全停止向新开会话注入 [paseo-collab-guide] 引导词；已打开会话需新开或刷新后生效。"
            value={values.enabled}
            disabled={!ready || settings.saving}
            onValueChange={(enabled) => savePatch({ enabled })}
          />
          <SettingsSwitch
            label="允许只读外脑自主触发（allowAutoReadOnlyTriggers）"
            hint="开启后，AI 在排障连试 2 轮未解、高分歧架构取舍或非门禁边界挑刺时，可在满足授权前提下自主调用只读 paseo-committee / paseo-advisor；关闭后仅保留用户显式调用时的底座顺接。"
            value={values.allowAutoReadOnlyTriggers}
            disabled={!ready || settings.saving || !values.enabled}
            onValueChange={(allowAutoReadOnlyTriggers) => savePatch({ allowAutoReadOnlyTriggers })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="说明与重置">
        <SettingsCard>
          <SettingsRow
            label="防递归保护"
            hint="带有 labels.paseo_collab_role = advisor / committee 的只读外脑子代理会自动跳过注入，避免套娃递归，同时不影响正常实施会话自组织正式审核。"
          />
          <SettingsAction
            label="恢复默认配置（全部开启）"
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
