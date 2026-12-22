import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  Icon,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  type AccentPreset,
  type ButtonTone,
  CHAT_IMAGE_VIEWER_DEFAULTS,
  CHAT_IMAGE_VIEWER_SETTINGS,
  type ChatImageViewerPreferences,
  type DefaultClickAction,
  type HeaderButtonMode,
  type LightboxBackdrop,
  type NativeBadgeMode,
  type SplitScope,
  type StripThumbSize,
  type UiStyleVariant,
  normalizeHexColor,
  resolveConfiguredAccent,
} from "../shared/settings";
import { setCurrentPreferences } from "./store";

const UI_STYLE_OPTIONS: readonly { label: string; value: UiStyleVariant }[] = [
  { label: "跟随主题 (Default)", value: "default" },
  { label: "柔和磨砂 (Glass)", value: "glass" },
  { label: "极简轮廓 (Minimal)", value: "minimal" },
  { label: "高对比胶囊 (Pill)", value: "pill" },
];

const BACKDROP_OPTIONS: readonly { label: string; value: LightboxBackdrop }[] = [
  { label: "深邃暗室（默认）", value: "dark" },
  { label: "柔和半透明", value: "soft" },
  { label: "纯黑沉浸", value: "black" },
];

const ACCENT_PRESET_OPTIONS: readonly { label: string; value: AccentPreset }[] = [
  { label: "跟随 Paseo 主题强调色", value: "theme" },
  { label: "天蓝 (#3b82f6)", value: "blue" },
  { label: "翡翠绿 (#10b981)", value: "emerald" },
  { label: "紫罗兰 (#8b5cf6)", value: "violet" },
  { label: "琥珀橙 (#f59e0b)", value: "amber" },
  { label: "中性灰 (#64748b)", value: "slate" },
];

const BUTTON_TONE_OPTIONS: readonly { label: string; value: ButtonTone }[] = [
  { label: "主题次级实底（默认）", value: "solid" },
  { label: "半透明幽灵按钮", value: "ghost" },
];

const HEADER_BTN_OPTIONS: readonly { label: string; value: HeaderButtonMode }[] = [
  { label: "图标 + 文字（宽屏自动展开）", value: "icon-label" },
  { label: "仅图标（极简紧凑）", value: "icon-only" },
  { label: "隐藏顶栏按钮（保留点图打开）", value: "hidden" },
];

const NATIVE_BADGE_OPTIONS: readonly { label: string; value: NativeBadgeMode }[] = [
  { label: "始终显示（默认）", value: "always" },
  { label: "仅鼠标悬停图片时显示", value: "hover" },
  { label: "隐藏角标（保留点图打开）", value: "hidden" },
];

const CLICK_ACTION_OPTIONS: readonly { label: string; value: DefaultClickAction }[] = [
  { label: "打开居中灯箱（默认）", value: "lightbox" },
  { label: "直接送到右侧分屏", value: "split" },
];

const SPLIT_SCOPE_OPTIONS: readonly { label: string; value: SplitScope }[] = [
  { label: "当前会话（默认）", value: "agent" },
  { label: "全工作区", value: "workspace" },
];

const THUMB_SIZE_OPTIONS: readonly { label: string; value: StripThumbSize }[] = [
  { label: "标准 (56px)", value: "standard" },
  { label: "紧凑 (42px)", value: "compact" },
];

export function ChatImageViewerSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const toast = useToast();
  const settings = useSettings(CHAT_IMAGE_VIEWER_SETTINGS);
  const ready = settings.status === "ready";
  const values = ready ? settings.values : CHAT_IMAGE_VIEWER_DEFAULTS;

  const hexInputRef = useRef<SettingsInputHandle>(null);
  const [hexDraft, setHexDraft] = useState(values.customAccentHex);
  const [hexError, setHexError] = useState<string | null>(null);

  const valuesRef = useRef(values);
  valuesRef.current = values;
  const revisionRef = useRef(ready ? settings.revision : "");
  revisionRef.current = ready ? settings.revision : "";
  const savingLockRef = useRef(false);
  const queuedPatchRef = useRef<Partial<ChatImageViewerPreferences> | null>(null);
  const hexDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (hexDebounceRef.current) {
        clearTimeout(hexDebounceRef.current);
        hexDebounceRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    setCurrentPreferences(values);
    const currentText = hexInputRef.current?.getText() ?? hexDraft;
    const normalizedCurrent = normalizeHexColor(currentText) ?? currentText.trim();
    if (normalizedCurrent !== values.customAccentHex) {
      setHexDraft(values.customAccentHex);
      hexInputRef.current?.replaceText(values.customAccentHex);
      setHexError(null);
    }
  }, [ready, values]);

  const flushSaveQueue = async () => {
    if (savingLockRef.current || !ready || settings.saving) return;
    const patch = queuedPatchRef.current;
    if (!patch) return;
    queuedPatchRef.current = null;
    savingLockRef.current = true;
    try {
      const next = { ...valuesRef.current, ...patch };
      setCurrentPreferences(next);
      const ok = await settings.save(next, revisionRef.current);
      if (!ok) {
        queuedPatchRef.current = null;
        await settings.reload();
        setCurrentPreferences(valuesRef.current);
        toast.error(settings.saveError ?? "设置保存失败，已恢复已保存配置");
      }
    } finally {
      savingLockRef.current = false;
    }
  };

  useEffect(() => {
    if (ready && !settings.saving && queuedPatchRef.current && !savingLockRef.current) {
      void flushSaveQueue();
    }
  });

  const savePatch = (patch: Partial<ChatImageViewerPreferences>) => {
    if (!ready) return;
    queuedPatchRef.current = { ...(queuedPatchRef.current ?? {}), ...patch };
    const optimistic = { ...valuesRef.current, ...queuedPatchRef.current };
    setCurrentPreferences(optimistic);
    void flushSaveQueue();
  };

  const handleHexChange = (text: string) => {
    setHexDraft(text);
    if (hexDebounceRef.current) {
      clearTimeout(hexDebounceRef.current);
      hexDebounceRef.current = null;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      setHexError(null);
      if (valuesRef.current.customAccentHex !== "") {
        savePatch({ customAccentHex: "" });
      }
      return;
    }
    const normalized = normalizeHexColor(trimmed);
    if (!normalized) {
      setHexError("请输入有效十六进制色值，如 #3b82f6 或 #f59e0b");
      return;
    }
    setHexError(null);
    const apply = () => {
      if (normalized !== valuesRef.current.customAccentHex) {
        savePatch({ customAccentHex: normalized });
      }
    };
    // 3-digit shorthand (#RGB) may be a prefix while the user is typing #RRGGBB; wait briefly before committing.
    const rawBody = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
    if (rawBody.length === 3) {
      hexDebounceRef.current = setTimeout(() => {
        hexDebounceRef.current = null;
        apply();
      }, 450);
    } else {
      apply();
    }
  };

  const previewAccent = useMemo(
    () => resolveConfiguredAccent(values, theme.colors.accent, theme.colors.accentForeground),
    [theme.colors.accent, theme.colors.accentForeground, values],
  );

  const previewBorderRadius =
    values.uiStyle === "pill" ? 999 : values.uiStyle === "minimal" ? 4 : values.uiStyle === "glass" ? 8 : 6;
  const previewBorderColor =
    values.uiStyle === "minimal" ? "rgba(128,136,156,0.22)" : theme.colors.border;
  const previewSecondaryBg =
    values.buttonTone === "ghost"
      ? "transparent"
      : values.uiStyle === "glass"
        ? "rgba(128,136,156,0.16)"
        : theme.colors.surface2;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 16 : 24,
        gap: 20,
      }}
    >
      <SettingsSection
        title="外观风格"
        info="统一调整图片卡片顶栏按钮、右上角浮层胶囊、全屏灯箱及右侧分屏按钮的视觉质感。"
      >
        <SettingsCard>
          <SettingsSelect
            label="按钮与浮层风格"
            hint="控制按钮圆角、边框与背景通透度。"
            value={values.uiStyle}
            options={UI_STYLE_OPTIONS}
            disabled={!ready || settings.saving}
            onValueChange={(uiStyle) => savePatch({ uiStyle })}
          />
          <SettingsSelect
            label="灯箱背景遮罩"
            hint="控制全屏查看图片时的背景深浅与遮罩程度。"
            value={values.lightboxBackdrop}
            options={BACKDROP_OPTIONS}
            disabled={!ready || settings.saving}
            onValueChange={(lightboxBackdrop) => savePatch({ lightboxBackdrop })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="按钮配色">
        <SettingsCard>
          <SettingsSelect
            label="强调色方案"
            hint="控制「右侧分屏」高亮按钮、分屏当前选中缩略图边框及新图提示条颜色。"
            value={values.accentPreset}
            options={ACCENT_PRESET_OPTIONS}
            disabled={!ready || settings.saving}
            onValueChange={(accentPreset) => savePatch({ accentPreset })}
          />
          <SettingsInput
            ref={hexInputRef}
            label="自定义强调色（HEX）"
            hint="输入 #RGB 或 #RRGGBB 可覆盖上方预设；留空则恢复使用上方强调色方案。"
            initialValue={hexDraft}
            placeholder="例如 #3b82f6"
            error={hexError}
            disabled={!ready}
            onChangeText={handleHexChange}
          />
          <SettingsSelect
            label="普通按钮底色"
            hint="调整「放大」「Fit」「100%」「保存」等非高亮按钮的填充方式。"
            value={values.buttonTone}
            options={BUTTON_TONE_OPTIONS}
            disabled={!ready || settings.saving}
            onValueChange={(buttonTone) => savePatch({ buttonTone })}
          />
          <SettingsRow label="实时按钮效果预览" hint="下方展示当前配色与风格组合在卡片顶栏中的样式。">
            {values.headerButtonMode === "hidden" ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                已隐藏顶栏按钮（仍可点击图片打开）
              </Text>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: values.headerButtonMode === "icon-only" ? 6 : 9,
                    paddingVertical: 5,
                    borderRadius: previewBorderRadius,
                    borderWidth: 1,
                    borderColor: previewBorderColor,
                    backgroundColor: previewSecondaryBg,
                  }}
                >
                  <Icon name="Maximize2" size={12} color={theme.colors.foreground} />
                  {values.headerButtonMode !== "icon-only" ? (
                    <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
                      放大
                    </Text>
                  ) : null}
                </View>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: values.headerButtonMode === "icon-only" ? 6 : 9,
                    paddingVertical: 5,
                    borderRadius: previewBorderRadius,
                    borderWidth: 1,
                    borderColor: previewAccent.accent,
                    backgroundColor: previewAccent.accent,
                  }}
                >
                  <Icon name="PanelRight" size={12} color={previewAccent.accentForeground} />
                  {values.headerButtonMode !== "icon-only" ? (
                    <Text style={{ color: previewAccent.accentForeground, fontSize: 11, fontWeight: "600" }}>
                      右侧分屏
                    </Text>
                  ) : null}
                </View>
              </View>
            )}
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="对话内入口与角标">
        <SettingsCard>
          <SettingsSelect
            label="Beautiful Chat 卡片顶栏按钮"
            hint="控制嵌入到 AI 图片卡片顶栏的「放大」与「右侧分屏」按钮显示形态。"
            value={values.headerButtonMode}
            options={HEADER_BTN_OPTIONS}
            disabled={!ready || settings.saving}
            onValueChange={(headerButtonMode) => savePatch({ headerButtonMode })}
          />
          <SettingsSelect
            label="原生 AI 大图右上角角标"
            hint="未启用 Beautiful Chat 时，控制原生 Markdown 大图右上角快捷图标胶囊的显示方式。"
            value={values.nativeBadgeMode}
            options={NATIVE_BADGE_OPTIONS}
            disabled={!ready || settings.saving}
            onValueChange={(nativeBadgeMode) => savePatch({ nativeBadgeMode })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="看图与翻页交互">
        <SettingsCard>
          <SettingsSelect
            label="点击对话图片默认动作"
            hint="按住 Alt 再点击图片仍可临时切换为另一种打开方式。"
            value={values.defaultClickAction}
            options={CLICK_ACTION_OPTIONS}
            disabled={!ready || settings.saving}
            onValueChange={(defaultClickAction) => savePatch({ defaultClickAction })}
          />
          <SettingsSwitch
            label="灯箱显示左右悬浮翻页箭头"
            hint="在图片舞台两侧显示半透明 ‹ › 大箭头；关闭后仍可使用顶栏按钮和键盘 ← / → 键。"
            value={values.lightboxShowSideArrows}
            disabled={!ready || settings.saving}
            onValueChange={(lightboxShowSideArrows) => savePatch({ lightboxShowSideArrows })}
          />
          <SettingsSwitch
            label="灯箱首尾循环翻页"
            hint="浏览到第一张或最后一张时，继续按 ← / → 可从另一端循环接续。"
            value={values.lightboxWrapAround}
            disabled={!ready || settings.saving}
            onValueChange={(lightboxWrapAround) => savePatch({ lightboxWrapAround })}
          />
          <SettingsSelect
            label="右侧分屏默认范围"
            hint="新打开看图分屏面板时默认仅显示当前会话图片或全工作区图片。"
            value={values.defaultSplitScope}
            options={SPLIT_SCOPE_OPTIONS}
            disabled={!ready || settings.saving}
            onValueChange={(defaultSplitScope) => savePatch({ defaultSplitScope })}
          />
          <SettingsSelect
            label="分屏底部缩略图尺寸"
            hint="调整右侧分屏下方缩略图条的高度与缩略图大小。"
            value={values.stripThumbSize}
            options={THUMB_SIZE_OPTIONS}
            disabled={!ready || settings.saving}
            onValueChange={(stripThumbSize) => savePatch({ stripThumbSize })}
          />
          <SettingsSwitch
            label="发现新图片时自动切换到最新"
            hint="开启后，在对话收到或发出新图片时自动把右侧分屏主画面切到新图；关闭则保留当前浏览位置并在顶部提示。"
            value={values.autoJumpOnNewImage}
            disabled={!ready || settings.saving}
            onValueChange={(autoJumpOnNewImage) => savePatch({ autoJumpOnNewImage })}
          />
          <SettingsAction
            label="恢复默认设置"
            hint="将所有外观、配色和看图交互选项重置为初始默认值。"
            actionLabel="恢复默认"
            disabled={!ready || settings.saving}
            onPress={() => {
              if (!ready) return;
              if (hexDebounceRef.current) {
                clearTimeout(hexDebounceRef.current);
                hexDebounceRef.current = null;
              }
              queuedPatchRef.current = null;
              void settings.reset().then((ok) => {
                if (ok) {
                  setCurrentPreferences(CHAT_IMAGE_VIEWER_DEFAULTS);
                  setHexDraft("");
                  hexInputRef.current?.replaceText("");
                  setHexError(null);
                  toast.show("已恢复默认设置", { variant: "success" });
                }
              });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
