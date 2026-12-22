import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { evaluateAgentOpenBefore } from "./server/guide";
import {
  COLLAB_GUIDE_DEFAULTS,
  COLLAB_GUIDE_SETTINGS,
  collabGuideSettingsSchema,
  parseCollabGuideSettings,
  type CollabGuidePreferences,
} from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  const settingsStore = server.registerSettings(COLLAB_GUIDE_SETTINGS);
  let currentPrefs: CollabGuidePreferences = { ...COLLAB_GUIDE_DEFAULTS };

  const applyState = (state: PluginSettingsState<typeof collabGuideSettingsSchema>) => {
    if (state.status === "ready") {
      currentPrefs = parseCollabGuideSettings(state.values);
    } else {
      console.error(`[paseo-collab-guide] Invalid settings state: ${state.error}`);
      currentPrefs = { ...COLLAB_GUIDE_DEFAULTS };
    }
  };

  const initialLoad = settingsStore
    .read()
    .then(applyState)
    .catch((err) => {
      console.error("[paseo-collab-guide] Failed to read initial settings:", err);
      currentPrefs = { ...COLLAB_GUIDE_DEFAULTS };
    });

  const unsubscribeSettings = settingsStore.subscribe((state) => {
    applyState(state);
  });

  const getPrefs = async (): Promise<CollabGuidePreferences> => {
    await initialLoad;
    return currentPrefs;
  };

  const removeAgentOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    const prefs = await getPrefs();
    return evaluateAgentOpenBefore(request, prefs);
  });

  return () => {
    unsubscribeSettings();
    removeAgentOpenHook();
  };
}
