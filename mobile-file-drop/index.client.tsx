import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MobileFileDropSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const removeSettingsScreen = client.addSettingsScreen({
    id: "mobile-file-drop-settings",
    title: "Mobile File Drop",
    icon: "Smartphone",
    Component: MobileFileDropSettingsScreen,
  });

  return () => {
    removeSettingsScreen();
  };
}
