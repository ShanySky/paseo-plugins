import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SessionPolicySettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const removeSettingsScreen = client.addSettingsScreen({
    id: "paseo-session-policy-settings",
    title: "Paseo 会话策略",
    icon: "ShieldCheck",
    Component: SessionPolicySettingsScreen,
  });

  return () => {
    removeSettingsScreen();
  };
}
