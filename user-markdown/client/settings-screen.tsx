import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  Markdown,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  ScrollView,
} from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import {
  USER_MARKDOWN_DEFAULTS,
  USER_MARKDOWN_SETTINGS,
  type UserBubbleStyle,
} from "../shared/settings";

const STYLE_OPTIONS: readonly { label: string; value: UserBubbleStyle }[] = [
  { label: "精致卡片 (Card)", value: "card" },
  { label: "左侧竖线强调 (Rail)", value: "rail" },
  { label: "极简融合 (Minimal)", value: "minimal" },
];

const SAMPLE_MARKDOWN = [
  "### 用户消息示例",
  "",
  "支持**加粗**、`行内代码`、==重点标记== 与列表：",
  "- [x] 保留 Codex Style Annotations 引用与评论",
  "- [ ] 渲染代码块与表格",
  "",
  "> 原生消息组件保持完整，可随时划词继续引用。",
].join("\n");

export function UserMarkdownSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(USER_MARKDOWN_SETTINGS);
  const values = settings.status === "ready" ? settings.values : USER_MARKDOWN_DEFAULTS;
  const ready = settings.status === "ready";

  const savePatch = (patch: Partial<typeof USER_MARKDOWN_DEFAULTS>) => {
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
        title="用户消息 Markdown 美化"
        info="仅增强原生用户消息气泡的外观与 Markdown 排版，不替换原生 React 组件，可与 Codex Style Annotations（quote-notes）及 Beautiful Chat 同时工作。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="美化发出的消息并渲染 Markdown"
            hint="在网页和桌面端为发出的用户消息应用卡片样式与 Markdown 渲染。"
            value={values.enabled}
            disabled={!ready || settings.saving}
            onValueChange={(enabled) => savePatch({ enabled })}
          />
          <SettingsSelect
            label="气泡外观风格"
            hint="控制用户气泡的背景、边框与强调线风格。"
            value={values.styleVariant}
            options={STYLE_OPTIONS}
            disabled={!ready || settings.saving || !values.enabled}
            onValueChange={(styleVariant) => savePatch({ styleVariant })}
          />
          <SettingsSwitch
            label="悬停显示「原文 / 渲染」切换按钮"
            hint="鼠标悬停到发出的气泡上时，在气泡下方时间与复制操作栏旁提供切换纯文本原文的按钮。"
            value={values.showActions}
            disabled={!ready || settings.saving || !values.enabled}
            onValueChange={(showActions) => savePatch({ showActions })}
          />
          <SettingsSwitch
            label="将图片放到气泡外上方独立显示"
            hint="像 Codex 一样把附带的图片放在文字气泡外上方右对齐展示，点击仍可打开大图预览。"
            value={values.detachImages}
            disabled={!ready || settings.saving || !values.enabled}
            onValueChange={(detachImages) => savePatch({ detachImages })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="输入框辅助">
        <SettingsCard>
          <SettingsSwitch
            label="在输入框上方显示「预览 MD」胶囊"
            hint="点击后弹出实时渲染的 Markdown 预览窗，方便在发送前核对复杂排版。"
            value={values.composerPreview}
            disabled={!ready || settings.saving}
            onValueChange={(composerPreview) => savePatch({ composerPreview })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Markdown 渲染效果参考">
        <SettingsCard>
          <View style={{ paddingHorizontal: 14, paddingVertical: 12 }}>
            <Markdown>{SAMPLE_MARKDOWN}</Markdown>
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="重置">
        <SettingsCard>
          <SettingsRow
            label="说明"
            hint="如需彻底恢复 Paseo 原生气泡样式，直接关闭上方总开关即可。"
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
