import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { CollabGuidePreferences } from "../shared/settings";
import {
  COLLAB_GUIDE_AUTO_PROMPT,
  COLLAB_GUIDE_MANUAL_ONLY_PROMPT,
  COLLAB_GUIDE_MARKER,
  COLLAB_ROLE_LABEL_KEY,
} from "./collab-guide-prompt";

const SUPPRESSED_COLLAB_ROLES = new Set(["advisor", "committee"]);

/**
 * Appends cross-model collaboration guidance on `agent.open.before` for interactive,
 * non-background sessions while skipping read-only advisor/committee child agents
 * (identified via `labels.paseo_collab_role`) to prevent recursive spawning.
 * Preserves any existing `appendSystemPrompt` entries and `tools` registered by other plugins.
 */
export function evaluateAgentOpenBefore(
  request: PluginSessionOpenRequest,
  prefs: CollabGuidePreferences,
): PluginSessionOpenRequest | undefined {
  if (!prefs.enabled) {
    return undefined;
  }

  if (request.background || request.purpose !== "interactive") {
    return undefined;
  }

  const collabRole = request.labels?.[COLLAB_ROLE_LABEL_KEY]?.trim().toLowerCase();
  if (collabRole && SUPPRESSED_COLLAB_ROLES.has(collabRole)) {
    return undefined;
  }

  const existingPrompts = request.appendSystemPrompt ?? [];
  if (existingPrompts.some((entry) => entry.includes(COLLAB_GUIDE_MARKER))) {
    return undefined;
  }

  const promptToAppend = prefs.allowAutoReadOnlyTriggers
    ? COLLAB_GUIDE_AUTO_PROMPT
    : COLLAB_GUIDE_MANUAL_ONLY_PROMPT;

  return {
    ...request,
    appendSystemPrompt: [...existingPrompts, promptToAppend],
  };
}
