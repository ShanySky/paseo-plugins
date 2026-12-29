import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DATE_FORMAT_STYLES = ["natural", "compact"] as const;
export type DateFormatStyle = (typeof DATE_FORMAT_STYLES)[number];

export const chatTimestampsSettingsSchema = z.object({
  enabled: z.boolean().catch(true),
  showAssistantTimestamp: z.boolean().catch(true),
  showUserTimestamp: z.boolean().catch(true),
  dateFormat: z.enum(DATE_FORMAT_STYLES).catch("natural"),
});

export type ChatTimestampsPreferences = z.output<typeof chatTimestampsSettingsSchema>;

export const CHAT_TIMESTAMPS_DEFAULTS: Readonly<ChatTimestampsPreferences> = {
  enabled: true,
  showAssistantTimestamp: true,
  showUserTimestamp: true,
  dateFormat: "natural",
};

export const CHAT_TIMESTAMPS_SETTINGS = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: chatTimestampsSettingsSchema,
});
