import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { ChatTimestampsSettingsScreen } from "./client/settings-screen";
import { installChatTimestamps } from "./client/web";
import {
  CHAT_TIMESTAMPS_DEFAULTS,
  CHAT_TIMESTAMPS_SETTINGS,
  chatTimestampsSettingsSchema,
  type ChatTimestampsPreferences,
} from "./shared/settings";

const PLUGIN_ID = "chat-timestamps";

export default function contribute(client: PluginClientContext) {
  // 移动端原生端无 DOM 钩子，静默跳过避免空挂与无效设置项
  if (Platform.OS !== "web") {
    return () => {};
  }

  let currentPrefs: ChatTimestampsPreferences = { ...CHAT_TIMESTAMPS_DEFAULTS };
  let disposed = false;

  const webEnhancer = installChatTimestamps(currentPrefs);

  const removeSettingsScreen = client.addSettingsScreen({
    id: "chat-timestamps-settings",
    title: "聊天消息时间",
    icon: "Clock",
    Component: ChatTimestampsSettingsScreen,
  });

  const applyPrefs = (next: ChatTimestampsPreferences) => {
    currentPrefs = next;
    webEnhancer.updatePreferences(next);
  };

  const rpc = settingsRpc(CHAT_TIMESTAMPS_SETTINGS.id);
  const loadPrefs = async () => {
    try {
      const res = await client.rpc(rpc.read, {});
      if (disposed || res.status !== "ready") return;
      applyPrefs(chatTimestampsSettingsSchema.parse(res.values));
    } catch {
      // 读取失败时保留默认值
    }
  };

  void loadPrefs();

  const statusStream = client.paseo.observeEvents(["status.plugin_settings_changed"]);
  const unsubStatus = statusStream.subscribe({
    snapshot() {},
    update(event) {
      if (
        event.type === "status" &&
        event.payload.status === "plugin_settings_changed" &&
        event.payload.pluginId === PLUGIN_ID &&
        event.payload.settingsId === CHAT_TIMESTAMPS_SETTINGS.id
      ) {
        void loadPrefs();
      }
    },
  });

  return () => {
    disposed = true;
    unsubStatus();
    removeSettingsScreen();
    webEnhancer.dispose();
  };
}
