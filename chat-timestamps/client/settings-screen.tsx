import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { formatChatTimestamp, formatFullTimestamp } from "../shared/format-time";
import {
  CHAT_TIMESTAMPS_DEFAULTS,
  CHAT_TIMESTAMPS_SETTINGS,
  type DateFormatStyle,
} from "../shared/settings";

const DATE_FORMAT_OPTIONS: readonly { label: string; value: DateFormatStyle }[] = [
  { label: "中文自然式（12月19日 18:54）", value: "natural" },
  { label: "紧凑数字式（12-19 18:54）", value: "compact" },
];

function buildPreviewRows(style: DateFormatStyle): Array<{ tier: string; formatted: string; full: string }> {
  const now = new Date();
  const makeDate = (daysAgo: number, yearOffset = 0) =>
    new Date(
      now.getFullYear() - yearOffset,
      now.getMonth(),
      now.getDate() - daysAgo,
      18,
      54,
      12,
    );

  const samples: Array<{ tier: string; date: Date }> = [
    { tier: "今天", date: makeDate(0) },
    { tier: "昨天", date: makeDate(1) },
    { tier: "近一周（3 天前）", date: makeDate(3) },
    { tier: "今年更早（10 天前）", date: makeDate(10) },
    { tier: "往年（去年同日）", date: makeDate(0, 1) },
  ];

  return samples.map(({ tier, date }) => ({
    tier,
    formatted: formatChatTimestamp(date, now, style),
    full: formatFullTimestamp(date),
  }));
}

export function ChatTimestampsSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(CHAT_TIMESTAMPS_SETTINGS);
  const values = settings.status === "ready" ? settings.values : CHAT_TIMESTAMPS_DEFAULTS;
  const ready = settings.status === "ready";

  const previewRows = useMemo(() => buildPreviewRows(values.dateFormat), [values.dateFormat]);

  const savePatch = (patch: Partial<typeof CHAT_TIMESTAMPS_DEFAULTS>) => {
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
        title="聊天消息时间常驻"
        info="仅在网页与桌面端无侵入增强 Paseo 原生消息底栏，不替换原生 React 渲染树，升级 Paseo 不受影响。悬浮时间戳可查看精确到秒的完整时间。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用消息时间常驻显示"
            hint="总开关。关闭后立即恢复 Paseo 默认的悬浮显示行为。"
            value={values.enabled}
            disabled={!ready || settings.saving}
            onValueChange={(enabled) => savePatch({ enabled })}
          />
          <SettingsSwitch
            label="AI 回复底栏常驻显示时间"
            hint="与「工作了 Xs」并排展示（如：工作了 18s · 昨天 18:54），不再需要悬浮切换。"
            value={values.showAssistantTimestamp}
            disabled={!ready || settings.saving || !values.enabled}
            onValueChange={(showAssistantTimestamp) => savePatch({ showAssistantTimestamp })}
          />
          <SettingsSwitch
            label="用户消息常驻显示时间"
            hint="在已发出的用户气泡右下角常驻显示时间，撤回与复制按钮仍保持悬浮显示。"
            value={values.showUserTimestamp}
            disabled={!ready || settings.saving || !values.enabled}
            onValueChange={(showUserTimestamp) => savePatch({ showUserTimestamp })}
          />
          <SettingsSelect
            label="超过一周的日期格式"
            hint="今天、昨天、2–6 天前统一显示为时分 / 昨天 / 周几；超过一周可切换自然中文或紧凑数字。"
            value={values.dateFormat}
            options={DATE_FORMAT_OPTIONS}
            disabled={!ready || settings.saving || !values.enabled}
            onValueChange={(dateFormat) => savePatch({ dateFormat })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="五档跨天效果预览">
        <SettingsCard>
          <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 8 }}>
            {previewRows.map((row) => (
              <View
                key={row.tier}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: theme.fontSize?.sm ?? 12,
                  }}
                >
                  {row.tier}
                </Text>
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: theme.fontSize?.base ?? 14,
                  }}
                >
                  {row.formatted}
                </Text>
              </View>
            ))}
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="重置">
        <SettingsCard>
          <SettingsRow
            label="平台说明"
            hint="仅对桌面端与 Web 生效；iOS/Android 原生端会自动跳过。"
          />
          <SettingsAction
            label="恢复默认设置"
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
