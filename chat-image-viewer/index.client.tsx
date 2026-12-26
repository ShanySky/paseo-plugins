import { settingsRpc } from "@getpaseo/plugin";
import type { PluginButtonIconProps, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { Platform } from "react-native";
import { ChatImageViewerSettingsScreen } from "./client/settings-screen";
import {
  bindPluginClient,
  fetchWorkspaceImages,
  getRecordedAgent,
  getWorkspaceImagesCache,
  markWorkspaceActive,
  openImageInSplitPane,
  resolveTargetWorkspaceId,
  setCurrentPreferences,
  setCurrentTheme,
  syncFocusedAgentFromLayout,
} from "./client/store";
import { ViewerPanel } from "./client/viewer-panel";
import { installWebImageBridge } from "./client/web";
import { viewerEventsSubscription } from "./shared/images";
import { CHAT_IMAGE_VIEWER_SETTINGS, chatImageViewerSettingsSchema } from "./shared/settings";

function HeaderImageIcon({ theme, size, color, ...rest }: PluginButtonIconProps) {
  const workspaceId = rest.workspaceId;
  useEffect(() => {
    setCurrentTheme(theme);
    markWorkspaceActive(workspaceId);
  }, [theme, workspaceId]);
  return <Icon name="Image" size={size} color={color} />;
}

export default function contribute(client: PluginClientContext) {
  const isWeb = Platform.OS === "web";

  bindPluginClient(client);

  const headerButtons = new Map<string, PluginButtonRegistration>();
  const layoutUnsubs = new Map<string, () => void>();

  const openViewerForWorkspace = (workspaceId: string) => {
    markWorkspaceActive(workspaceId);
    syncFocusedAgentFromLayout(client, workspaceId);
    if (isWeb) {
      client.workspaceLayout(workspaceId).open(
        { panelId: "viewer" },
        { placement: { type: "beside" } },
      );
    } else {
      client.openPanel("viewer", { workspaceId, location: "workspace" });
    }
  };

  const trackWorkspace = (workspaceId: string) => {
    if (!headerButtons.has(workspaceId)) {
      const reg = client.addHeaderButton({
        id: "open-image-viewer",
        workspaceId,
        button: {
          title: "打开右侧看图分屏",
          icon: HeaderImageIcon,
          behavior: {
            kind: "action",
            onPress() {
              openViewerForWorkspace(workspaceId);
            },
          },
        },
      });
      headerButtons.set(workspaceId, reg);
    }

    if (!layoutUnsubs.has(workspaceId)) {
      syncFocusedAgentFromLayout(client, workspaceId);
      const unsub = client.workspaceLayout(workspaceId).subscribe(() => {
        syncFocusedAgentFromLayout(client, workspaceId);
      });
      layoutUnsubs.set(workspaceId, unsub);
    }
  };

  const untrackWorkspace = (workspaceId: string) => {
    const reg = headerButtons.get(workspaceId);
    if (reg) {
      reg.remove();
      headerButtons.delete(workspaceId);
    }
    const unsub = layoutUnsubs.get(workspaceId);
    if (unsub) {
      unsub();
      layoutUnsubs.delete(workspaceId);
    }
  };

  const syncWorkspaces = async () => {
    try {
      const { entries } = await client.paseo.workspaces.list({ page: { limit: 200 } });
      const activeIds = new Set<string>();
      for (const entry of entries) {
        activeIds.add(entry.id);
        trackWorkspace(entry.id);
      }
      for (const existingId of [...headerButtons.keys()]) {
        if (!activeIds.has(existingId)) {
          untrackWorkspace(existingId);
        }
      }
    } catch {
      // Ignore transient daemon list errors during startup.
    }
  };

  const removePanel = client.addWorkspacePanel({
    id: "viewer",
    title: "看图分屏",
    icon: "Image",
    locations: ["workspace", "explorer"],
    Component: ViewerPanel,
  });

  const removeSettingsScreen = client.addSettingsScreen({
    id: "chat-image-viewer-settings",
    title: "看图与灯箱",
    icon: "Image",
    Component: ChatImageViewerSettingsScreen,
  });

  let disposed = false;
  const prefsRpc = settingsRpc(CHAT_IMAGE_VIEWER_SETTINGS.id);
  const loadPreferences = async () => {
    try {
      const res = await client.rpc(prefsRpc.read, {});
      if (disposed || res.status !== "ready") return;
      setCurrentPreferences(chatImageViewerSettingsSchema.parse(res.values));
    } catch {
      // Keep default settings if daemon read fails during startup.
    }
  };
  void loadPreferences();

  const statusStream = client.paseo.observeEvents(["status.plugin_settings_changed"]);
  const unsubSettingsEvents = statusStream.subscribe({
    snapshot() {},
    update(event) {
      if (
        event.type === "status" &&
        event.payload.status === "plugin_settings_changed" &&
        event.payload.pluginId === "chat-image-viewer" &&
        event.payload.settingsId === CHAT_IMAGE_VIEWER_SETTINGS.id
      ) {
        void loadPreferences();
      }
    },
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-viewer",
    title: "打开右侧看图分屏",
    icon: "Image",
    keywords: ["image", "viewer", "split", "preview", "图片", "分屏"],
    context: "workspace",
    onSelect({ workspace }) {
      openViewerForWorkspace(workspace.id);
    },
  });

  const removeSlash = client.addSlashCommand({
    name: "viewimg",
    description: "在右侧分屏打开图片对比面板",
    argumentHint: "",
    context: "workspace",
    onSubmit({ workspace }) {
      openViewerForWorkspace(workspace.id);
    },
  });

  if (isWeb) {
    void syncWorkspaces();
  }

  const stopEvents = client.subscribe(viewerEventsSubscription, {}, (event) => {
    if (isWeb && event.type === "workspace_created" && event.workspaceId) {
      trackWorkspace(event.workspaceId);
    } else if (isWeb && event.type === "workspace_archived" && event.workspaceId) {
      untrackWorkspace(event.workspaceId);
    } else if ((event.type === "turn_before" || event.type === "turn_after") && event.workspaceId) {
      if (getWorkspaceImagesCache(event.workspaceId).length > 0) {
        void fetchWorkspaceImages(event.workspaceId).catch(() => {});
      }
    }
  });

  const stopWebBridge = isWeb ? installWebImageBridge({
    getActiveContext(agentIdHint) {
      const workspaceId = resolveTargetWorkspaceId(client, headerButtons.keys(), agentIdHint);
      if (!workspaceId) return { workspaceId: null, agentId: null };
      const agentId = agentIdHint ?? syncFocusedAgentFromLayout(client, workspaceId) ?? getRecordedAgent(workspaceId);
      return { workspaceId, agentId };
    },
    onOpenSplit(input) {
      const workspaceId = input.workspaceId ?? resolveTargetWorkspaceId(client, headerButtons.keys(), input.agentId);
      if (!workspaceId) return;
      const agentId = input.agentId ?? syncFocusedAgentFromLayout(client, workspaceId) ?? getRecordedAgent(workspaceId);
      openImageInSplitPane(client, workspaceId, {
        key: input.rawSrc ?? input.uri,
        uri: input.uri,
        rawSrc: input.rawSrc ?? input.uri,
        filePath: input.filePath ?? null,
        cwd: input.cwd ?? "",
        label: input.label,
        kind: input.kind ?? "remote",
        agentId,
      });
    },
  }) : () => {};

  return () => {
    disposed = true;
    unsubSettingsEvents();
    stopWebBridge();
    stopEvents();
    removeSettingsScreen();
    removeSlash();
    removeCommand();
    removePanel();
    for (const unsub of layoutUnsubs.values()) {
      unsub();
    }
    layoutUnsubs.clear();
    for (const reg of headerButtons.values()) {
      reg.remove();
    }
    headerButtons.clear();
    bindPluginClient(null);
  };
}
