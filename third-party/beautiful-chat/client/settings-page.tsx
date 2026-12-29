import React, { useEffect, useMemo, useRef, useState } from "react";
import { Animated, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { FONT_FAMILY_MAX_LENGTH } from "../shared/settings";
import { hostFontEscape } from "./components/host-font-escape";
import {
  radius,
  fontCodeStack,
  fontMonoStack,
  resolveCodeFonts,
  resolveUiFont,
  useThemeTokens,
  type ExtendedThemeTokens,
} from "./components/theme-tokens";
import { SettingsPreview } from "./settings-preview";
import { getSettingsCopy, type SettingsCopy } from "./settings-i18n";
import {
  ACCENT_PRESETS,
  TEXT_SIZE_OPTIONS,
  COLLAPSIBLE_TOOL_GROUPS,
  resetEnhancerPreferences,
  updateEnhancerPreferences,
  useEnhancerPreferences,
  useEnhancerPreferencesError,
  BOLD_COLOR_PRESETS,
  MARK_COLOR_PRESETS,
  type AccentPreset,
  type BoldColorPreset,
  type MarkColorPreset,
  type CodeFoldLimit,
  type CodeFontPreference,
  type CollapseLineLimit,
  type CollapsibleToolGroup,
  type LineSpacingPreference,
  type MarkdownVariantPreference,
  type PromptFoldLimit,
  type SettingsLanguagePreference,
  type UserBubbleVariantPreference,
  type UiFontPreference,
} from "./preferences";

const LANGUAGE_ORDER: ReadonlyArray<SettingsLanguagePreference> = ["auto", "zh-CN", "en"];
const ACCENT_ORDER: ReadonlyArray<Exclude<AccentPreset, "custom">> = ["host", "jade", "violet", "amber", "rose"];
const MARK_COLOUR_ORDER: ReadonlyArray<{ value: Exclude<MarkColorPreset, "custom">; color: string | null }> = [
  { value: "default", color: null },
  { value: "yellow", color: MARK_COLOR_PRESETS.yellow },
  { value: "green", color: MARK_COLOR_PRESETS.green },
  { value: "blue", color: MARK_COLOR_PRESETS.blue },
  { value: "pink", color: MARK_COLOR_PRESETS.pink },
  { value: "orange", color: MARK_COLOR_PRESETS.orange },
];

/** The accent swatch resolves against the live theme, so it is built per render. */
function boldColourOptions(
  accent: string,
  copy: SettingsCopy,
): ReadonlyArray<{ value: BoldColorPreset; label: string; color: string | null }> {
  return [
    { value: "inherit", label: copy.boldColor.options.inherit, color: null },
    { value: "accent", label: copy.boldColor.options.accent, color: accent },
    { value: "rose", label: copy.boldColor.options.rose, color: BOLD_COLOR_PRESETS.rose },
    { value: "orange", label: copy.boldColor.options.orange, color: BOLD_COLOR_PRESETS.orange },
    { value: "green", label: copy.boldColor.options.green, color: BOLD_COLOR_PRESETS.green },
    { value: "blue", label: copy.boldColor.options.blue, color: BOLD_COLOR_PRESETS.blue },
    { value: "violet", label: copy.boldColor.options.violet, color: BOLD_COLOR_PRESETS.violet },
  ];
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const HUE_STEPS = 24;

/** Converts one hue at the picker's fixed saturation and lightness to hex. */
function hueToHex(hue: number): string {
  const saturation = 0.72;
  const lightness = 0.55;
  const a = saturation * Math.min(lightness, 1 - lightness);
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    const v = lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * v)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

const LINE_LIMIT_ORDER: ReadonlyArray<`${CollapseLineLimit}`> = ["0", "10", "20", "50"];
const CODE_FOLD_ORDER: ReadonlyArray<`${CodeFoldLimit}`> = ["0", "30", "60"];
const PROMPT_FOLD_ORDER: ReadonlyArray<`${PromptFoldLimit}`> = ["0", "15", "30"];
const LINE_SPACING = { compact: 1, balanced: 1.15, spacious: 1.3 } as const;
const TWO_COLUMN_WIDTH = 860;
const PREVIEW_WIDTH = 380;
const TRACK_WIDTH = 40;
const TRACK_HEIGHT = 24;
const KNOB = 16;

function Chip({ text, tokens }: { text: string; tokens: ExtendedThemeTokens }) {
  return (
    <Text
      style={[
        styles.chip,
        { color: tokens.foregroundMuted, backgroundColor: tokens.surface2, fontFamily: tokens.fontUi },
      ]}
    >
      {text}
    </Text>
  );
}

/**
 * A colour picker built from the runtime's own primitives: a strip of hue
 * steps for quick picks and a hex field for an exact colour. A stepped strip
 * stands in for a gradient, since the plugin sandbox admits no SVG to draw
 * one, and twenty-four steps read as continuous at chip width.
 */
function ColourPicker({
  hex,
  onChange,
  label,
  copy,
  tokens,
}: {
  hex: string;
  onChange(hex: string): void;
  label: string;
  copy: SettingsCopy;
  tokens: ExtendedThemeTokens;
}) {
  const [draft, setDraft] = useState(hex);
  useEffect(() => setDraft(hex), [hex]);
  const valid = HEX_RE.test(draft);
  const commit = (): void => {
    if (valid) onChange(draft.toLowerCase());
    else setDraft(hex);
  };
  return (
    <View style={styles.picker}>
      <View style={styles.hueStrip}>
        {Array.from({ length: HUE_STEPS }, (_, index) => {
          const hue = Math.round((360 / HUE_STEPS) * index);
          return (
            <Pressable
              key={hue}
              accessibilityRole="button"
              accessibilityLabel={copy.colourPicker.hueAccessibilityLabel(label, hue)}
              onPress={() => onChange(hueToHex(hue))}
              style={[styles.hueChip, { backgroundColor: hueToHex(hue) }]}
            />
          );
        })}
      </View>
      <View style={styles.hexRow}>
        <View style={[styles.swatch, { backgroundColor: valid ? draft : tokens.border }]} />
        <TextInput
          accessibilityLabel={copy.colourPicker.hexAccessibilityLabel(label)}
          value={draft}
          onChangeText={setDraft}
          onBlur={commit}
          onSubmitEditing={commit}
          maxLength={7}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          placeholder="#f5d90a"
          placeholderTextColor={tokens.foregroundSubtle}
          style={[styles.hexInput, { color: tokens.foreground, backgroundColor: tokens.surface2, borderColor: valid ? tokens.borderSubtle : tokens.dangerBorder, fontFamily: tokens.fontMono }]}
        />
      </View>
    </View>
  );
}

/** Colour swatches, with an optional Custom swatch that reveals the picker. */
function SwatchRow<T extends string>({
  title,
  description,
  value,
  options,
  onChange,
  customColor,
  copy,
  tokens,
}: {
  title: string;
  description: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; color: string | null }>;
  onChange(value: T): void;
  customColor?: { hex: string; onChange(hex: string): void };
  copy: SettingsCopy;
  tokens: ExtendedThemeTokens;
}) {
  const allOptions = customColor
    ? [...options, { value: "custom" as T, label: copy.colourPicker.customLabel, color: customColor.hex }]
    : options;
  return (
    <View style={[styles.row, { borderTopColor: tokens.borderSubtle }]}>
      <SettingText title={title} description={description} tokens={tokens} />
      <View style={styles.swatches}>
        {allOptions.map((option) => {
          const selected = value === option.value;
          return (
            <Pressable
              key={option.value}
              accessibilityRole="button"
              accessibilityLabel={`${title}: ${option.label}`}
              accessibilityState={{ selected }}
              aria-pressed={selected}
              onPress={() => onChange(option.value)}
              style={({ pressed }) => [styles.accentOption, {
                borderColor: selected ? tokens.accent : tokens.border,
                backgroundColor: selected ? tokens.accentBg : pressed ? tokens.surface2 : tokens.surface1,
              }]}
            >
              <View style={[styles.swatch, { backgroundColor: option.color ?? tokens.border }]} />
              <Text style={[styles.optionLabel, { color: selected ? tokens.accent : tokens.foreground, fontFamily: tokens.fontUi }]}>
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {customColor && value === "custom" ? (
        <ColourPicker hex={customColor.hex} onChange={customColor.onChange} label={title} copy={copy} tokens={tokens} />
      ) : null}
    </View>
  );
}

function SettingText({
  title,
  description,
  chip,
  tokens,
}: {
  title: string;
  description: string;
  chip?: string;
  tokens: ExtendedThemeTokens;
}) {
  return (
    <View style={styles.settingText}>
      <View style={styles.titleRow}>
        <Text style={[styles.rowTitle, { color: tokens.foreground, fontFamily: tokens.fontUi }]}>
          {title}
        </Text>
        {chip ? <Chip text={chip} tokens={tokens} /> : null}
      </View>
      <Text style={[styles.description, { color: tokens.foregroundMuted, fontFamily: tokens.fontUi }]}>
        {description}
      </Text>
    </View>
  );
}

function Toggle({
  value,
  onChange,
  label,
  disabled,
  tokens,
}: {
  value: boolean;
  onChange(next: boolean): void;
  label: string;
  disabled?: boolean;
  tokens: ExtendedThemeTokens;
}) {
  const position = useRef(new Animated.Value(value ? 1 : 0)).current;
  useEffect(() => {
    const animation = Animated.timing(position, {
      toValue: value ? 1 : 0,
      duration: 140,
      useNativeDriver: Platform.OS !== "web",
    });
    animation.start();
    return () => animation.stop();
  }, [value, position]);

  return (
    <Pressable
      accessibilityRole="switch"
      // React Native Web needs the ARIA attribute as well as accessibilityState.
      aria-checked={value}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      accessibilityLabel={label}
      onPress={() => onChange(!value)}
      style={styles.toggleTarget}
    >
      <View
        style={[
          styles.track,
          {
            backgroundColor: value ? tokens.accent : tokens.surface2,
            borderColor: value ? tokens.accent : tokens.border,
          },
        ]}
      >
        <Animated.View
          style={[
            styles.knob,
            {
              backgroundColor: value ? tokens.accentForeground : tokens.foregroundMuted,
              transform: [{ translateX: position.interpolate({ inputRange: [0, 1], outputRange: [0, TRACK_WIDTH - KNOB - 8] }) }],
            },
          ]}
        />
      </View>
    </Pressable>
  );
}

function ToggleRow({
  title,
  description,
  chip,
  disabledLabel,
  value,
  onChange,
  disabled,
  tokens,
}: {
  title: string;
  description: string;
  chip?: string;
  disabledLabel: string;
  value: boolean;
  onChange(next: boolean): void;
  disabled?: boolean;
  tokens: ExtendedThemeTokens;
}) {
  return (
    <View style={[styles.row, styles.toggleRow, { borderTopColor: tokens.borderSubtle }, disabled && styles.disabled]}>
      <SettingText title={title} description={description} chip={disabled ? disabledLabel : chip} tokens={tokens} />
      <Toggle value={value} onChange={onChange} label={title} disabled={disabled} tokens={tokens} />
    </View>
  );
}

function OptionButton({
  label,
  selected,
  onPress,
  tokens,
}: {
  label: string;
  selected: boolean;
  onPress(): void;
  tokens: ExtendedThemeTokens;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      aria-pressed={selected}
      onPress={onPress}
      style={({ pressed }) => [
        styles.simpleOption,
        {
          backgroundColor: selected ? tokens.accentBg : pressed ? tokens.surface2 : tokens.surface1,
          borderColor: selected ? tokens.accent : tokens.border,
        },
      ]}
    >
      <Text style={[styles.optionLabel, { color: selected ? tokens.accent : tokens.foreground, fontFamily: tokens.fontUi }]}>
        {label}
      </Text>
    </Pressable>
  );
}

function ChoiceRow<T extends string>({
  title,
  description,
  value,
  options,
  onChange,
  renderPreview,
  disabled = false,
  disabledLabel,
  hint,
  tokens,
}: {
  title: string;
  description: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange(value: T): void;
  renderPreview?(value: T): React.ReactNode;
  disabled?: boolean;
  disabledLabel?: string;
  hint?: string;
  tokens: ExtendedThemeTokens;
}) {
  return (
    <View style={[styles.row, { borderTopColor: tokens.borderSubtle }, disabled && styles.disabled]}>
      <SettingText title={title} description={description} chip={disabled ? disabledLabel : undefined} tokens={tokens} />
      <View style={styles.options}>
        {options.map((option) => {
          const selected = value === option.value;
          return (
            <Pressable
              key={option.value}
              accessibilityRole="button"
              accessibilityLabel={`${title}: ${option.label}`}
              accessibilityState={{ selected, disabled }}
              aria-pressed={selected}
              disabled={disabled}
              onPress={() => onChange(option.value)}
              style={({ pressed }) => [
                renderPreview ? styles.option : styles.simpleOption,
                {
                  backgroundColor: selected ? tokens.accentBg : pressed ? tokens.surface2 : tokens.surface1,
                  borderColor: selected ? tokens.accent : tokens.border,
                },
              ]}
            >
              {renderPreview ? (
                <View pointerEvents="none" aria-hidden style={styles.optionPreview}>
                  {renderPreview(option.value)}
                </View>
              ) : null}
              <Text style={[styles.optionLabel, { color: selected ? tokens.accent : tokens.foreground, fontFamily: tokens.fontUi }]}>
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {hint ? (
        <Text style={[styles.hint, { color: tokens.foregroundMuted, fontFamily: tokens.fontUi }]}>{hint}</Text>
      ) : null}
    </View>
  );
}

/** Each option changes independently. Keep selected values in the displayed order. */
function MultiChoiceRow<T extends string>({
  title,
  description,
  values,
  options,
  onChange,
  tokens,
}: {
  title: string;
  description: string;
  values: readonly T[];
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange(values: T[]): void;
  tokens: ExtendedThemeTokens;
}) {
  return (
    <View style={[styles.row, { borderTopColor: tokens.borderSubtle }]}>
      <SettingText title={title} description={description} tokens={tokens} />
      <View style={styles.options}>
        {options.map((option) => {
          const selected = values.includes(option.value);
          return (
            <OptionButton
              key={option.value}
              label={option.label}
              selected={selected}
              onPress={() =>
                onChange(
                  options
                    .map((candidate) => candidate.value)
                    .filter((value) =>
                      value === option.value ? !selected : values.includes(value),
                    ),
                )
              }
              tokens={tokens}
            />
          );
        })}
      </View>
    </View>
  );
}

function Section({ title, tokens, children }: { title: string; tokens: ExtendedThemeTokens; children: React.ReactNode }) {
  return (
    <View style={[styles.card, { borderColor: tokens.borderSubtle, backgroundColor: tokens.surface0 }]}>
      <View style={[styles.sectionHeader, { backgroundColor: tokens.surface1 }]}>
        <Text accessibilityRole="header" style={[styles.sectionTitle, { color: tokens.foreground, fontFamily: tokens.fontUi }]}>
          {title}
        </Text>
      </View>
      {children}
    </View>
  );
}

/** The listed size nearest a saved scale, so an out-of-list value still selects one. */
function textSizeValue(scale: number): (typeof TEXT_SIZE_OPTIONS)[number]["value"] {
  let nearest: (typeof TEXT_SIZE_OPTIONS)[number] = TEXT_SIZE_OPTIONS[1];
  for (const option of TEXT_SIZE_OPTIONS) {
    if (Math.abs(Number(option.value) - scale) < Math.abs(Number(nearest.value) - scale)) nearest = option;
  }
  return nearest.value;
}

/** Paseo mounts this page under the host's Plugin settings. */
export function BeautifulChatSettingsPage({ theme }: PluginSurfaceProps) {
  const preferences = useEnhancerPreferences();
  const storageError = useEnhancerPreferencesError();
  const tokens = useThemeTokens(theme, preferences);
  const { locale, copy } = useMemo(() => getSettingsCopy(preferences.language), [preferences.language]);
  const [wide, setWide] = useState(false);
  const preview = (
    <View style={wide ? styles.previewColumn : styles.stackedPreview}>
      <SettingsPreview preferences={preferences} tokens={tokens} copy={copy} />
    </View>
  );

  return (
    <View
      {...hostFontEscape}
      onLayout={(event) => setWide(event.nativeEvent.layout.width >= TWO_COLUMN_WIDTH)}
      style={[styles.container, { backgroundColor: tokens.surface0 }]}
    >
      <View style={styles.intro}>
        <Text accessibilityRole="header" style={[styles.title, { color: tokens.foreground, fontFamily: tokens.fontUi }]}>
          Beautiful Chat
        </Text>
        <Text style={[styles.description, { color: tokens.foregroundMuted, fontFamily: tokens.fontUi }]}>
          {copy.introDescription}
        </Text>
        {storageError ? (
          <Text accessibilityRole="alert" style={[styles.description, { color: tokens.danger, fontFamily: tokens.fontUi }]}>
            {copy.storageError(storageError)}
          </Text>
        ) : null}
      </View>
      <View style={[styles.columns, wide && styles.wideColumns]}>
        {!wide ? preview : null}
        <View style={[styles.settingsColumn, wide && styles.flexColumn]}>
          <Section title={copy.sections.general} tokens={tokens}>
            <ChoiceRow<SettingsLanguagePreference>
              title={copy.language.title}
              description={copy.language.description}
              value={preferences.language}
              options={LANGUAGE_ORDER.map((value) => ({
                value,
                label: copy.language.options[value],
              }))}
              hint={preferences.language === "auto" ? copy.language.followingHint(locale) : undefined}
              onChange={(language) => updateEnhancerPreferences({ language })}
              tokens={tokens}
            />
          </Section>

          <Section title={copy.sections.appearance} tokens={tokens}>
            <SwatchRow<AccentPreset>
              title={copy.accent.title}
              description={copy.accent.description}
              value={preferences.accent}
              options={ACCENT_ORDER.map((id) => ({
                value: id,
                label: copy.accent.options[id],
                color: ACCENT_PRESETS[id] ?? theme.colors.accent,
              }))}
              customColor={{
                hex: preferences.accentCustomColor,
                onChange: (accentCustomColor) => updateEnhancerPreferences({ accentCustomColor }),
              }}
              onChange={(accent) => updateEnhancerPreferences({ accent })}
              copy={copy}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.hostFonts.title}
              description={copy.hostFonts.description}
              chip={copy.chips.desktopAndWeb}
              disabledLabel={copy.chips.disabled}
              value={preferences.hostFonts}
              onChange={(hostFonts) => updateEnhancerPreferences({ hostFonts })}
              tokens={tokens}
            />
            <ChoiceRow<UiFontPreference>
              title={copy.uiFont.title}
              description={copy.uiFont.description}
              value={preferences.uiFont}
              options={[
                { value: "inter", label: copy.uiFont.options.inter },
                { value: "system", label: copy.uiFont.options.system },
                { value: "custom", label: copy.uiFont.options.custom },
              ]}
              renderPreview={(value) => (
                <Text
                  style={[
                    styles.fontSample,
                    { color: tokens.foreground, fontFamily: resolveUiFont({ ...preferences, uiFont: value, hostFonts: false }) },
                  ]}
                >
                  Aa Яя
                </Text>
              )}
              hint={
                preferences.hostFonts && preferences.uiFont !== "custom"
                  ? copy.uiFont.hostPriorityHint
                  : undefined
              }
              onChange={(uiFont) => updateEnhancerPreferences({ uiFont })}
              tokens={tokens}
            />
            {preferences.uiFont === "custom" ? (
              <TextInput
                accessibilityLabel={copy.uiFont.customAccessibilityLabel}
                value={preferences.customUiFont}
                maxLength={FONT_FAMILY_MAX_LENGTH}
                onChangeText={(customUiFont) => updateEnhancerPreferences({ customUiFont })}
                placeholder="IBM Plex Sans"
                placeholderTextColor={tokens.foregroundSubtle}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                style={[
                  styles.fontInput,
                  {
                    color: tokens.foreground,
                    backgroundColor: tokens.surface2,
                    borderColor: tokens.borderSubtle,
                    fontFamily: tokens.fontUi,
                  },
                ]}
              />
            ) : null}
            <ChoiceRow<CodeFontPreference>
              title={copy.codeFont.title}
              description={copy.codeFont.description}
              value={preferences.codeFont}
              options={[
                { value: "code", label: copy.codeFont.options.code },
                { value: "plain", label: copy.codeFont.options.plain },
                { value: "custom", label: copy.codeFont.options.custom },
              ]}
              renderPreview={(value) => (
                <Text
                  style={[
                    styles.codeSample,
                    {
                      color: tokens.foreground,
                      fontFamily:
                        value === "custom"
                          ? resolveCodeFonts({ ...preferences, codeFont: "custom", hostFonts: false }).code
                          : value === "code"
                            ? fontCodeStack
                            : fontMonoStack,
                    },
                  ]}
                >
                  {"=> !== <="}
                </Text>
              )}
              hint={
                preferences.hostFonts && preferences.codeFont !== "custom"
                  ? copy.codeFont.hostPriorityHint
                  : undefined
              }
              onChange={(codeFont) => updateEnhancerPreferences({ codeFont })}
              tokens={tokens}
            />
            {preferences.codeFont === "custom" ? (
              <TextInput
                accessibilityLabel={copy.codeFont.customAccessibilityLabel}
                value={preferences.customCodeFont}
                maxLength={FONT_FAMILY_MAX_LENGTH}
                onChangeText={(customCodeFont) => updateEnhancerPreferences({ customCodeFont })}
                placeholder="JetBrains Mono"
                placeholderTextColor={tokens.foregroundSubtle}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                style={[
                  styles.fontInput,
                  {
                    color: tokens.foreground,
                    backgroundColor: tokens.surface2,
                    borderColor: tokens.borderSubtle,
                    fontFamily: tokens.fontCode,
                  },
                ]}
              />
            ) : null}
            <ToggleRow
              title={copy.customTextSize.title}
              description={copy.customTextSize.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.customTextSize}
              onChange={(customTextSize) => updateEnhancerPreferences({ customTextSize })}
              tokens={tokens}
            />
            {preferences.customTextSize ? (
              <ChoiceRow<(typeof TEXT_SIZE_OPTIONS)[number]["value"]>
                title={copy.textSize.title}
                description={copy.textSize.description}
                value={textSizeValue(preferences.textScale)}
                options={TEXT_SIZE_OPTIONS.map((option) => ({
                  value: option.value,
                  label: copy.textSize.options[option.value],
                }))}
                onChange={(textScale) => updateEnhancerPreferences({ textScale: Number(textScale) })}
                tokens={tokens}
              />
            ) : null}
            <ChoiceRow<LineSpacingPreference>
              title={copy.lineSpacing.title}
              description={copy.lineSpacing.description}
              value={preferences.lineSpacing}
              options={[
                { value: "compact", label: copy.lineSpacing.options.compact },
                { value: "balanced", label: copy.lineSpacing.options.balanced },
                { value: "spacious", label: copy.lineSpacing.options.spacious },
              ]}
              renderPreview={(value) => (
                <View style={styles.spacingSample}>
                  {[0, 1, 2].map((line) => (
                    <View
                      key={line}
                      style={[
                        styles.sampleLine,
                        { backgroundColor: tokens.foregroundMuted, marginVertical: (18 * LINE_SPACING[value] - 4) / 2 },
                        line === 2 && styles.shortLine,
                      ]}
                    />
                  ))}
                </View>
              )}
              onChange={(lineSpacing) => updateEnhancerPreferences({ lineSpacing })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.frostedGlass.title}
              description={copy.frostedGlass.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.frostedGlass}
              onChange={(frostedGlass) => updateEnhancerPreferences({ frostedGlass })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.pointerGlow.title}
              description={copy.pointerGlow.description}
              chip={copy.chips.desktopAndWeb}
              disabledLabel={copy.chips.disabled}
              value={preferences.pointerGlow}
              onChange={(pointerGlow) => updateEnhancerPreferences({ pointerGlow })}
              tokens={tokens}
            />
          </Section>

          <Section title={copy.sections.replies} tokens={tokens}>
            <ToggleRow
              title={copy.assistantMarkdown.title}
              description={copy.assistantMarkdown.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.assistantMarkdown}
              onChange={(assistantMarkdown) => updateEnhancerPreferences({ assistantMarkdown })}
              tokens={tokens}
            />
            <ChoiceRow<MarkdownVariantPreference>
              title={copy.markdownVariant.title}
              description={copy.markdownVariant.description}
              value={preferences.markdownVariant}
              disabled={!preferences.assistantMarkdown}
              disabledLabel={copy.chips.disabled}
              hint={!preferences.assistantMarkdown ? copy.markdownVariant.disabledHint : undefined}
              options={[
                { value: "document", label: copy.markdownVariant.options.document },
                { value: "compact", label: copy.markdownVariant.options.compact },
                { value: "terminal", label: copy.markdownVariant.options.terminal },
              ]}
              renderPreview={(value) => (
                <View style={[styles.markdownSample, { gap: value === "document" ? 8 : 4 }]}>
                  <Text style={[styles.sampleHeading, { color: tokens.foreground, fontFamily: value === "terminal" ? tokens.fontMono : tokens.fontUi, fontSize: value === "document" ? 16 : 12 }]}>
                    {value === "terminal" ? copy.markdownVariant.sampleTerminalHeading : copy.markdownVariant.sampleHeading}
                  </Text>
                  <Text style={[styles.sampleBody, { color: tokens.foregroundMuted, fontFamily: value === "terminal" ? tokens.fontMono : tokens.fontUi, lineHeight: value === "document" ? 20 : 16 }]}>
                    {copy.markdownVariant.sampleBody}
                  </Text>
                </View>
              )}
              onChange={(markdownVariant) => updateEnhancerPreferences({ markdownVariant })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.markSyntax.title}
              description={copy.markSyntax.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.markSyntax}
              onChange={(markSyntax) => updateEnhancerPreferences({ markSyntax })}
              tokens={tokens}
            />
            {preferences.markSyntax ? (
              <SwatchRow<MarkColorPreset>
                title={copy.markColor.title}
                description={copy.markColor.description}
                value={preferences.markColor}
                options={MARK_COLOUR_ORDER.map((option) => ({
                  value: option.value,
                  label: copy.markColor.options[option.value],
                  color: option.color,
                }))}
                customColor={{
                  hex: preferences.markCustomColor,
                  onChange: (markCustomColor) => updateEnhancerPreferences({ markCustomColor }),
                }}
                onChange={(markColor) => updateEnhancerPreferences({ markColor })}
                copy={copy}
                tokens={tokens}
              />
            ) : null}
            <SwatchRow<BoldColorPreset>
              title={copy.boldColor.title}
              description={copy.boldColor.description}
              value={preferences.boldColor}
              options={boldColourOptions(tokens.accent, copy)}
              customColor={{
                hex: preferences.boldCustomColor,
                onChange: (boldCustomColor) => updateEnhancerPreferences({ boldCustomColor }),
              }}
              onChange={(boldColor) => updateEnhancerPreferences({ boldColor })}
              copy={copy}
              tokens={tokens}
            />
            <ChoiceRow<`${CodeFoldLimit}`>
              title={copy.codeFoldLimit.title}
              description={copy.codeFoldLimit.description}
              value={`${preferences.codeFoldLimit}`}
              options={CODE_FOLD_ORDER.map((value) => ({
                value,
                label: copy.codeFoldLimit.options[value],
              }))}
              onChange={(value) => updateEnhancerPreferences({ codeFoldLimit: Number(value) as CodeFoldLimit })}
              tokens={tokens}
            />
          </Section>

          <Section title={copy.sections.prompts} tokens={tokens}>
            <ToggleRow
              title={copy.enhancedUserBubble.title}
              description={copy.enhancedUserBubble.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.enhancedUserBubble}
              onChange={(enhancedUserBubble) => updateEnhancerPreferences({ enhancedUserBubble })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.userMarkdown.title}
              description={copy.userMarkdown.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.userMarkdown}
              disabled={!preferences.enhancedUserBubble}
              onChange={(userMarkdown) => updateEnhancerPreferences({ userMarkdown })}
              tokens={tokens}
            />
            <ChoiceRow<UserBubbleVariantPreference>
              title={copy.userBubbleVariant.title}
              description={copy.userBubbleVariant.description}
              value={preferences.userBubbleVariant}
              disabled={!preferences.enhancedUserBubble}
              disabledLabel={copy.chips.disabled}
              hint={!preferences.enhancedUserBubble ? copy.userBubbleVariant.disabledHint : undefined}
              options={[
                { value: "glass", label: copy.userBubbleVariant.options.glass },
                { value: "panel", label: copy.userBubbleVariant.options.panel },
                { value: "accent", label: copy.userBubbleVariant.options.accent },
                { value: "rail", label: copy.userBubbleVariant.options.rail },
              ]}
              renderPreview={(value) => (
                <View style={styles.bubbleSampleWrap}>
                  <View
                    style={[
                      styles.bubbleSampleCard,
                      {
                        alignSelf: value === "rail" ? "stretch" : "flex-end",
                        width: value === "rail" ? "100%" : "82%",
                        borderColor:
                          value === "accent"
                            ? tokens.accent
                            : value === "glass"
                              ? tokens.border
                              : tokens.borderSubtle,
                        backgroundColor:
                          value === "accent"
                            ? tokens.accentBg
                            : value === "glass"
                              ? tokens.surface2
                              : tokens.surface1,
                        borderLeftWidth: value === "rail" ? 3 : 1,
                        borderLeftColor: value === "rail" ? tokens.accent : undefined,
                      },
                    ]}
                  >
                    {value === "panel" ? (
                      <View
                        style={[
                          styles.bubbleSampleHeader,
                          { borderBottomColor: tokens.borderSubtle, backgroundColor: tokens.surface2 },
                        ]}
                      />
                    ) : null}
                    <View style={styles.bubbleSampleBody}>
                      <View style={[styles.sampleLine, { backgroundColor: tokens.foregroundMuted }]} />
                      <View style={[styles.sampleLine, styles.shortLine, { backgroundColor: tokens.foregroundSubtle }]} />
                    </View>
                  </View>
                </View>
              )}
              onChange={(userBubbleVariant) => updateEnhancerPreferences({ userBubbleVariant })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.promptPopIn.title}
              description={copy.promptPopIn.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.promptPopIn}
              onChange={(promptPopIn) => updateEnhancerPreferences({ promptPopIn })}
              tokens={tokens}
            />
            <ChoiceRow<`${PromptFoldLimit}`>
              title={copy.promptFoldLimit.title}
              description={copy.promptFoldLimit.description}
              value={`${preferences.promptFoldLimit}`}
              options={PROMPT_FOLD_ORDER.map((value) => ({
                value,
                label: copy.promptFoldLimit.options[value],
              }))}
              onChange={(value) => updateEnhancerPreferences({ promptFoldLimit: Number(value) as PromptFoldLimit })}
              tokens={tokens}
            />
          </Section>

          <Section title={copy.sections.timeline} tokens={tokens}>
            <MultiChoiceRow<CollapsibleToolGroup>
              title={copy.collapseTools.title}
              description={copy.collapseTools.description}
              values={preferences.collapseTools}
              options={COLLAPSIBLE_TOOL_GROUPS.map((value) => ({
                value,
                label: copy.collapseTools.options[value],
              }))}
              onChange={(values) => updateEnhancerPreferences({ collapseTools: COLLAPSIBLE_TOOL_GROUPS.filter((group) => values.includes(group)) })}
              tokens={tokens}
            />
            <ChoiceRow<`${CollapseLineLimit}`>
              title={copy.collapseLineLimit.title}
              description={copy.collapseLineLimit.description}
              value={`${preferences.collapseLineLimit}`}
              options={LINE_LIMIT_ORDER.map((value) => ({
                value,
                label: copy.collapseLineLimit.options[value],
              }))}
              onChange={(value) => updateEnhancerPreferences({ collapseLineLimit: Number(value) as CollapseLineLimit })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.expandWhileRunning.title}
              description={copy.expandWhileRunning.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.expandWhileRunning}
              onChange={(expandWhileRunning) => updateEnhancerPreferences({ expandWhileRunning })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.expandFailedTools.title}
              description={copy.expandFailedTools.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.expandFailedTools}
              onChange={(expandFailedTools) => updateEnhancerPreferences({ expandFailedTools })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.paseoToolFolding.title}
              description={copy.paseoToolFolding.description}
              chip={copy.chips.desktopAndWeb}
              disabledLabel={copy.chips.disabled}
              value={preferences.paseoToolFolding}
              onChange={(paseoToolFolding) => updateEnhancerPreferences({ paseoToolFolding })}
              tokens={tokens}
            />
            {preferences.paseoToolFolding && (
              <ToggleRow
                title={copy.overviewReasoning.title}
                description={copy.overviewReasoning.description}
                disabledLabel={copy.chips.disabled}
                value={preferences.overviewReasoning}
                onChange={(overviewReasoning) => updateEnhancerPreferences({ overviewReasoning })}
                tokens={tokens}
              />
            )}
            <ToggleRow
              title={copy.collapseReasoning.title}
              description={copy.collapseReasoning.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.collapseReasoning}
              onChange={(collapseReasoning) => updateEnhancerPreferences({ collapseReasoning })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.latestReasoningOnly.title}
              description={copy.latestReasoningOnly.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.latestReasoningOnly}
              onChange={(latestReasoningOnly) => updateEnhancerPreferences({ latestReasoningOnly })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.liveChecklist.title}
              description={copy.liveChecklist.description}
              disabledLabel={copy.chips.disabled}
              value={preferences.liveChecklist}
              onChange={(liveChecklist) => updateEnhancerPreferences({ liveChecklist })}
              tokens={tokens}
            />
          </Section>

          <Section title={copy.sections.interaction} tokens={tokens}>
            <ToggleRow
              title={copy.selectionActions.title}
              description={copy.selectionActions.description}
              chip={copy.chips.desktopAndWeb}
              disabledLabel={copy.chips.disabled}
              value={preferences.selectionActions}
              onChange={(selectionActions) => updateEnhancerPreferences({ selectionActions })}
              tokens={tokens}
            />
            <ToggleRow
              title={copy.confirmOpenPath.title}
              description={copy.confirmOpenPath.description}
              chip={copy.chips.desktopAndWeb}
              disabledLabel={copy.chips.disabled}
              value={preferences.confirmOpenPath}
              onChange={(confirmOpenPath) => updateEnhancerPreferences({ confirmOpenPath })}
              tokens={tokens}
            />
          </Section>
          <Pressable
            accessibilityRole="button"
            onPress={resetEnhancerPreferences}
            style={({ pressed }) => [styles.reset, { borderColor: tokens.border, backgroundColor: pressed ? tokens.surface2 : tokens.surface1 }]}
          >
            <Text style={[styles.optionLabel, { color: tokens.foreground, fontFamily: tokens.fontUi }]}>
              {copy.resetDefaults}
            </Text>
          </Pressable>
        </View>
        {wide ? preview : null}
      </View>

    </View>
  );
}

const styles = StyleSheet.create({
  // The host uses a content-sized column. A zero flex basis collapses this page.
  container: { alignSelf: "stretch", padding: 16, gap: 24 },
  intro: { gap: 8 },
  title: { fontSize: 20, lineHeight: 28, fontWeight: "700" },
  description: { fontSize: 12, lineHeight: 20 },
  columns: { gap: 24, alignItems: "stretch" },
  wideColumns: { flexDirection: "row", alignItems: "flex-start" },
  settingsColumn: { minWidth: 0, gap: 16 },
  flexColumn: { flex: 1 },
  previewColumn: {
    width: PREVIEW_WIDTH,
    flexShrink: 0,
    // Keep the preview in view while the settings scroll.
    ...(Platform.OS === "web" ? ({ position: "sticky", top: 16 } as unknown as object) : null),
  },
  stackedPreview: { alignSelf: "stretch", minWidth: 0 },
  card: { borderWidth: 1, borderRadius: radius.card, overflow: "hidden" },
  sectionHeader: { padding: 16 },
  sectionTitle: { fontSize: 16, lineHeight: 24, fontWeight: "700" },
  row: { padding: 16, gap: 12, borderTopWidth: 1 },
  toggleRow: { flexDirection: "row", alignItems: "center", gap: 16 },
  settingText: { flex: 1, minWidth: 0, gap: 4 },
  titleRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  rowTitle: { fontSize: 14, lineHeight: 20, fontWeight: "600" },
  chip: { fontSize: 10, lineHeight: 16, paddingHorizontal: 8, paddingVertical: 4, borderRadius: radius.chip },
  toggleTarget: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  track: { width: TRACK_WIDTH, height: TRACK_HEIGHT, borderRadius: TRACK_HEIGHT / 2, borderWidth: 1, padding: 3, justifyContent: "center" },
  knob: { width: KNOB, height: KNOB, borderRadius: KNOB / 2 },
  options: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  option: { flex: 1, minWidth: 88, borderWidth: 1, borderRadius: radius.block, padding: 12, gap: 8 },
  simpleOption: { minHeight: 44, justifyContent: "center", borderWidth: 1, borderRadius: radius.block, paddingHorizontal: 12, paddingVertical: 8 },
  optionPreview: { height: 72, justifyContent: "center" },
  optionLabel: { fontSize: 12, lineHeight: 16, fontWeight: "600" },
  fontSample: { fontSize: 28, lineHeight: 36 },
  codeSample: { fontSize: 16, lineHeight: 24 },
  fontInput: { minHeight: 44, borderWidth: 1, borderRadius: radius.block, paddingHorizontal: 12, paddingVertical: 8, fontSize: 13 },
  spacingSample: { width: "100%", maxWidth: 72 },
  sampleLine: { width: "100%", height: 4, borderRadius: radius.chip },
  shortLine: { width: "64%" },
  bubbleSampleWrap: { alignSelf: "stretch", justifyContent: "center" },
  bubbleSampleCard: { borderWidth: 1, borderRadius: radius.chip, overflow: "hidden" },
  bubbleSampleHeader: { height: 10, borderBottomWidth: 1 },
  bubbleSampleBody: { padding: 6, gap: 4 },
  markdownSample: { alignSelf: "stretch" },
  sampleHeading: { fontWeight: "700" },
  sampleBody: { fontSize: 10 },
  hint: { fontSize: 12, lineHeight: 20 },
  disabled: { opacity: 0.5 },
  swatches: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  accentOption: { flexDirection: "row", alignItems: "center", minHeight: 44, gap: 8, borderWidth: 1, borderRadius: radius.block, paddingHorizontal: 12, paddingVertical: 8 },
  swatch: { width: 16, height: 16, borderRadius: radius.chip },
  picker: { gap: 8 },
  hueStrip: { flexDirection: "row", gap: 1 },
  hueChip: { flex: 1, height: 24, borderRadius: 2 },
  hexRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  hexInput: { minHeight: 44, width: 120, borderWidth: 1, borderRadius: radius.block, paddingHorizontal: 12, paddingVertical: 8, fontSize: 13 },
  reset: { alignSelf: "flex-start", minHeight: 44, justifyContent: "center", borderWidth: 1, borderRadius: radius.block, paddingHorizontal: 16, paddingVertical: 12 },
});
