import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import {
  USER_MARKDOWN_DEFAULTS,
  USER_MARKDOWN_SETTINGS,
  userMarkdownSettingsSchema,
  type UserMarkdownPreferences,
} from "./shared/settings";
import { installComposerPreview } from "./client/composer-preview";
import { UserMarkdownSettingsScreen } from "./client/settings-screen";
import { installUserMessageMarkdown } from "./client/web";

export default function contribute(client: PluginClientContext) {
  // 移动端跳过客户端初始化与 DOM/UI 挂载，仅保留桌面/Web 完整功能
  if (Platform.OS !== "web") {
    return () => {};
  }

  let currentPrefs: UserMarkdownPreferences = { ...USER_MARKDOWN_DEFAULTS };
  let disposed = false;

  const webEnhancer = installUserMessageMarkdown(currentPrefs);
  const previewController = installComposerPreview(client, currentPrefs.composerPreview);

  const removeSettingsScreen = client.addSettingsScreen({
    id: "user-markdown-settings",
    title: "用户消息 Markdown",
    icon: "FileText",
    Component: UserMarkdownSettingsScreen,
  });

  const applyPrefs = (next: UserMarkdownPreferences) => {
    currentPrefs = next;
    webEnhancer.updatePreferences(next);
    previewController.setVisible(next.composerPreview);
  };

  const rpc = settingsRpc(USER_MARKDOWN_SETTINGS.id);
  const loadPrefs = async () => {
    try {
      const res = await client.rpc(rpc.read, {});
      if (disposed || res.status !== "ready") return;
      applyPrefs(userMarkdownSettingsSchema.parse(res.values));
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
        event.payload.settingsId === USER_MARKDOWN_SETTINGS.id
      ) {
        void loadPrefs();
      }
    },
  });

  return () => {
    disposed = true;
    unsubStatus();
    removeSettingsScreen();
    previewController.dispose();
    webEnhancer.dispose();
  };
}
