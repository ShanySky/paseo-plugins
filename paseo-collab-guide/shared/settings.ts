import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const collabGuideSettingsSchema = z.object({
  /** Master switch for injecting Paseo cross-model collaboration guidance into interactive sessions. */
  enabled: z.boolean().catch(true),
  /** When true, allows agents to autonomously invoke read-only paseo-committee / paseo-advisor on clear signals. */
  allowAutoReadOnlyTriggers: z.boolean().catch(true),
});

export type CollabGuidePreferences = z.output<typeof collabGuideSettingsSchema>;

export const COLLAB_GUIDE_DEFAULTS: Readonly<CollabGuidePreferences> = {
  enabled: true,
  allowAutoReadOnlyTriggers: true,
};

export const COLLAB_GUIDE_SETTINGS = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: collabGuideSettingsSchema,
});

export function parseCollabGuideSettings(raw: unknown): CollabGuidePreferences {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return collabGuideSettingsSchema.parse(raw);
  }
  return { ...COLLAB_GUIDE_DEFAULTS };
}
