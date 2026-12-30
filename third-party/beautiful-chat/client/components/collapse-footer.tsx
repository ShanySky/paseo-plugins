import React, { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import * as preferencesModule from "../preferences";
import type { SettingsLanguagePreference } from "../preferences";
import { resolveSettingsLocale } from "../settings-i18n";
import { Glyph } from "./glyph";
import { unselectable } from "./selection";
import type { ExtendedThemeTokens } from "./theme-tokens";

export interface CollapseFooterProps {
  tokens: ExtendedThemeTokens;
  onCollapse: () => void;
  accessibilityLabel: string;
  label?: string;
  compact?: boolean;
}

export function resolveCollapseLabel(preference: SettingsLanguagePreference | undefined): string {
  return resolveSettingsLocale(preference ?? "auto") === "zh-CN" ? "收起" : "Collapse";
}

export function useCollapseLabel(): string {
  const language: SettingsLanguagePreference | undefined =
    typeof preferencesModule.useSettingsLanguage === "function"
      ? preferencesModule.useSettingsLanguage()
      : typeof preferencesModule.useEnhancerPreferences === "function"
        ? preferencesModule.useEnhancerPreferences()?.language
        : "auto";
  return resolveCollapseLabel(language);
}

export function CollapseFooter({
  tokens,
  onCollapse,
  accessibilityLabel,
  label,
  compact = false,
}: CollapseFooterProps) {
  const resolvedLabel = useCollapseLabel();
  const visibleLabel = label ?? resolvedLabel;

  const styles = useMemo(
    () =>
      StyleSheet.create({
        bar: {
          marginTop: compact ? 6 : 8,
          paddingTop: compact ? 6 : 8,
          borderTopWidth: 1,
          borderTopColor: tokens.borderSubtle,
          alignItems: "center",
          justifyContent: "center",
        },
        button: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          minHeight: compact ? 28 : 32,
          paddingHorizontal: compact ? 12 : 14,
          paddingVertical: compact ? 4 : 5,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: tokens.borderSubtle,
          backgroundColor: tokens.surface1,
        },
        buttonPressed: {
          backgroundColor: tokens.surface2,
          borderColor: tokens.border,
        },
        text: {
          fontFamily: tokens.fontUi,
          fontSize: tokens.fs(compact ? 11.5 : 12),
          fontWeight: "500",
          color: tokens.foregroundMuted,
          ...unselectable,
        },
      }),
    [tokens, compact],
  );

  return (
    <View style={styles.bar}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ expanded: true }}
        hitSlop={8}
        onPress={onCollapse}
        style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
      >
        <Glyph name="ChevronUp" size={compact ? 12 : 13} color={tokens.foregroundMuted} />
        <Text style={styles.text}>{visibleLabel}</Text>
      </Pressable>
    </View>
  );
}
