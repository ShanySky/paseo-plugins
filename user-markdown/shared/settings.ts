import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const USER_BUBBLE_STYLES = ["card", "rail", "minimal"] as const;
export type UserBubbleStyle = (typeof USER_BUBBLE_STYLES)[number];

export const userMarkdownSettingsSchema = z.object({
  enabled: z.boolean().catch(true),
  styleVariant: z.enum(USER_BUBBLE_STYLES).catch("card"),
  showActions: z.boolean().catch(true),
  detachImages: z.boolean().catch(true),
  composerPreview: z.boolean().catch(true),
});

export type UserMarkdownPreferences = z.output<typeof userMarkdownSettingsSchema>;

export const USER_MARKDOWN_DEFAULTS: Readonly<UserMarkdownPreferences> = {
  enabled: true,
  styleVariant: "card",
  showActions: true,
  detachImages: true,
  composerPreview: true,
};

export const USER_MARKDOWN_SETTINGS = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: userMarkdownSettingsSchema,
});
