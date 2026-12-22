import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const UI_STYLE_VARIANTS = ["default", "glass", "minimal", "pill"] as const;
export type UiStyleVariant = (typeof UI_STYLE_VARIANTS)[number];

export const LIGHTBOX_BACKDROPS = ["dark", "soft", "black"] as const;
export type LightboxBackdrop = (typeof LIGHTBOX_BACKDROPS)[number];

export const ACCENT_PRESETS = ["theme", "blue", "emerald", "violet", "amber", "slate"] as const;
export type AccentPreset = (typeof ACCENT_PRESETS)[number];

export const BUTTON_TONES = ["solid", "ghost"] as const;
export type ButtonTone = (typeof BUTTON_TONES)[number];

export const HEADER_BUTTON_MODES = ["icon-label", "icon-only", "hidden"] as const;
export type HeaderButtonMode = (typeof HEADER_BUTTON_MODES)[number];

export const NATIVE_BADGE_MODES = ["always", "hover", "hidden"] as const;
export type NativeBadgeMode = (typeof NATIVE_BADGE_MODES)[number];

export const CLICK_ACTIONS = ["lightbox", "split"] as const;
export type DefaultClickAction = (typeof CLICK_ACTIONS)[number];

export const SPLIT_SCOPES = ["agent", "workspace"] as const;
export type SplitScope = (typeof SPLIT_SCOPES)[number];

export const STRIP_THUMB_SIZES = ["compact", "standard"] as const;
export type StripThumbSize = (typeof STRIP_THUMB_SIZES)[number];

export const HEX_COLOR_RE = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/;

export const ACCENT_PRESET_HEX: Record<Exclude<AccentPreset, "theme">, string> = {
  blue: "#3b82f6",
  emerald: "#10b981",
  violet: "#8b5cf6",
  amber: "#f59e0b",
  slate: "#64748b",
};

export const chatImageViewerSettingsSchema = z.object({
  uiStyle: z.enum(UI_STYLE_VARIANTS).catch("default"),
  lightboxBackdrop: z.enum(LIGHTBOX_BACKDROPS).catch("dark"),
  accentPreset: z.enum(ACCENT_PRESETS).catch("theme"),
  customAccentHex: z.string().catch(""),
  buttonTone: z.enum(BUTTON_TONES).catch("solid"),
  headerButtonMode: z.enum(HEADER_BUTTON_MODES).catch("icon-label"),
  nativeBadgeMode: z.enum(NATIVE_BADGE_MODES).catch("always"),
  defaultClickAction: z.enum(CLICK_ACTIONS).catch("lightbox"),
  lightboxShowSideArrows: z.boolean().catch(true),
  lightboxWrapAround: z.boolean().catch(false),
  defaultSplitScope: z.enum(SPLIT_SCOPES).catch("agent"),
  stripThumbSize: z.enum(STRIP_THUMB_SIZES).catch("standard"),
  autoJumpOnNewImage: z.boolean().catch(false),
});

export type ChatImageViewerPreferences = z.output<typeof chatImageViewerSettingsSchema>;

export const CHAT_IMAGE_VIEWER_DEFAULTS: Readonly<ChatImageViewerPreferences> = {
  uiStyle: "default",
  lightboxBackdrop: "dark",
  accentPreset: "theme",
  customAccentHex: "",
  buttonTone: "solid",
  headerButtonMode: "icon-label",
  nativeBadgeMode: "always",
  defaultClickAction: "lightbox",
  lightboxShowSideArrows: true,
  lightboxWrapAround: false,
  defaultSplitScope: "agent",
  stripThumbSize: "standard",
  autoJumpOnNewImage: false,
};

export const CHAT_IMAGE_VIEWER_SETTINGS = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: chatImageViewerSettingsSchema,
});

export function normalizeHexColor(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const prefixed = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  if (!HEX_COLOR_RE.test(prefixed)) return null;
  if (prefixed.length === 4) {
    const r = prefixed[1]!;
    const g = prefixed[2]!;
    const b = prefixed[3]!;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return prefixed.toLowerCase();
}

export function contrastForegroundForHex(hex: string): string {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return "#ffffff";
  const r = Number.parseInt(normalized.slice(1, 3), 16);
  const g = Number.parseInt(normalized.slice(3, 5), 16);
  const b = Number.parseInt(normalized.slice(5, 7), 16);
  // Relative luminance (sRGB approximation) for readable button foreground contrast.
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.62 ? "#111827" : "#ffffff";
}

export function resolveConfiguredAccent(
  prefs: ChatImageViewerPreferences,
  themeAccent: string,
  themeAccentForeground: string,
): { accent: string; accentForeground: string } {
  const custom = normalizeHexColor(prefs.customAccentHex);
  if (custom) {
    return { accent: custom, accentForeground: contrastForegroundForHex(custom) };
  }
  if (prefs.accentPreset !== "theme") {
    const presetHex = ACCENT_PRESET_HEX[prefs.accentPreset];
    return { accent: presetHex, accentForeground: contrastForegroundForHex(presetHex) };
  }
  return { accent: themeAccent, accentForeground: themeAccentForeground };
}
