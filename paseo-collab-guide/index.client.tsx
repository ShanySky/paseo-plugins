import type { PluginClientContext } from "@getpaseo/plugin/client";
import { CollabGuideSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const removeSettingsScreen = client.addSettingsScreen({
    id: "paseo-collab-guide-settings",
    title: "Paseo 协作引导",
    icon: "Users",
    Component: CollabGuideSettingsScreen,
  });

  return () => {
    removeSettingsScreen();
  };
}
