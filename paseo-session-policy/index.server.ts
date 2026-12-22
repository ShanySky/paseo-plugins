import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { createMarkAgentReadTool } from "./server/mark-agent-read";
import {
  evaluateAgentOpenBefore,
  evaluateWorkspaceCreateBefore,
  evaluateWorktreeCreateBefore,
  handleAgentCreateAfter,
} from "./server/policy";
import {
  SESSION_POLICY_DEFAULTS,
  SESSION_POLICY_SETTINGS,
  parseSessionPolicySettings,
  sessionPolicySettingsSchema,
  type SessionPolicyPreferences,
} from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  const settingsStore = server.registerSettings(SESSION_POLICY_SETTINGS);
  let currentPrefs: SessionPolicyPreferences = { ...SESSION_POLICY_DEFAULTS };

  const applyState = (state: PluginSettingsState<typeof sessionPolicySettingsSchema>) => {
    if (state.status === "ready") {
      currentPrefs = parseSessionPolicySettings(state.values);
    } else {
      console.error(`[paseo-session-policy] Invalid settings state: ${state.error}`);
      currentPrefs = { ...SESSION_POLICY_DEFAULTS };
    }
  };

  const initialLoad = settingsStore
    .read()
    .then(applyState)
    .catch((err) => {
      console.error("[paseo-session-policy] Failed to read initial settings:", err);
      currentPrefs = { ...SESSION_POLICY_DEFAULTS };
    });

  const unsubscribeSettings = settingsStore.subscribe((state) => {
    applyState(state);
  });

  const getPrefs = async (): Promise<SessionPolicyPreferences> => {
    await initialLoad;
    return currentPrefs;
  };

  const removeWorkspaceCreateHook = server.addHook("workspace.create.before", async ({ request }) => {
    const prefs = await getPrefs();
    evaluateWorkspaceCreateBefore(request, prefs);
  });

  const removeWorktreeCreateHook = server.addHook("worktree.create.before", async ({ request }) => {
    const prefs = await getPrefs();
    evaluateWorktreeCreateBefore(request, prefs);
  });

  const removeAgentCreateHook = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    const prefs = await getPrefs();
    try {
      await handleAgentCreateAfter(agent, prefs, paseo);
    } catch (err) {
      console.error(`[paseo-session-policy] Failed to auto-detach agent ${agent.id}:`, err);
    }
  });

  const markAgentReadTool = createMarkAgentReadTool(getPrefs);

  const removeAgentOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    const prefs = await getPrefs();
    return evaluateAgentOpenBefore(request, prefs, markAgentReadTool);
  });

  return () => {
    unsubscribeSettings();
    removeWorkspaceCreateHook();
    removeWorktreeCreateHook();
    removeAgentCreateHook();
    removeAgentOpenHook();
  };
}
