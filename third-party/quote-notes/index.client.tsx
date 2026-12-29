import { createElement, type ComponentType } from "react";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
import { Platform } from "react-native";
import { SideChatPanel } from "./client/side-chat-panel";
import { installSelectionBar, readActiveWebAgentId } from "./client/web";
import { installSideChatHeaderButtons } from "./client/side-chat-header";
import { createAnnotationPreferences } from "./client/annotation-preferences";
import { installAnnotationSettings } from "./client/annotation-settings";
import { createSettingsLanguage } from "./client/settings-language";
import { clearHostBundleCache } from "./client/host-bundle-cache";
import { installPluginCardName } from "./client/plugin-card-name";
import { createMobileQuotePanel, type MobileQuotePanelProps } from "./client/mobile-quote-panel";
import { setPendingMobileQuote } from "./client/mobile-quote-logic";

type HostComposerPill = ComponentType<{
  title: string;
  label: string;
  icon: string;
  onPress(): void;
}>;

type ComposerPillItemProps = {
  workspaceId: string;
  agentId: string;
  openPopover?: (Content: ComponentType<MobileQuotePanelProps>) => void;
};

type ClientWithComposerPillItem = PluginClientContext & {
  addComposerPillItem?: (contribution: {
    id: string;
    title: string;
    Component: ComponentType<ComposerPillItemProps>;
  }) => () => void;
};

export default function contribute(client: PluginClientContext) {
  const isWeb = Platform.OS === "web";
  const preferences = createAnnotationPreferences(client);
  const language = createSettingsLanguage();
  const removeSettings = installAnnotationSettings(client, preferences, language);
  const removePanel = client.addWorkspacePanel({
    id: "side-chat",
    title: "侧边聊天",
    icon: "MessagesSquare",
    context: "agent",
    locations: ["explorer", "workspace"],
    Component: SideChatPanel,
  });
  const removeSideChatHeader = installSideChatHeaderButtons(
    client,
    isWeb ? readActiveWebAgentId : undefined,
  );

  if (isWeb) {
    const removeBar = installSelectionBar(client, preferences, language);
    const removeCardName = installPluginCardName();
    return () => {
      removeCardName();
      removeBar();
      removeSideChatHeader();
      removePanel();
      removeSettings();
      language.dispose();
      preferences.dispose();
      clearHostBundleCache();
    };
  }

  const MobileQuotePanel = createMobileQuotePanel(client, preferences);
  const removeMobilePanel = client.addWorkspacePanel({
    id: "mobile-quote",
    title: "引用与追问",
    icon: "MessageSquareQuote",
    context: "agent",
    locations: ["workspace", "explorer"],
    Component: MobileQuotePanel,
  });
  const removeMobileCommand = client.addCommandCenterItem({
    id: "open-mobile-quote",
    title: "引用注释与侧边栏追问",
    icon: "MessageSquareQuote",
    keywords: ["quote", "note", "side", "引用", "注释", "追问"],
    context: "agent",
    onSelect({ openPanel }) {
      openPanel("mobile-quote", { location: "workspace" });
    },
  });
  const removeMobileSlash = client.addSlashCommand({
    name: "quote",
    description: "打开引用注释与侧边栏追问面板",
    argumentHint: "[可选引文]",
    context: "agent",
    onSubmit({ agent, args, openPanel }) {
      if (args.trim()) {
        setPendingMobileQuote(agent.id, args);
      }
      openPanel("mobile-quote", { location: "workspace" });
    },
  });

  const ComposerPill =
    "ComposerPill" in ui
      ? (ui as typeof ui & { ComposerPill?: HostComposerPill }).ComposerPill
      : undefined;
  const addComposerPillItem = (client as ClientWithComposerPillItem).addComposerPillItem;
  const removeMobilePill =
    typeof addComposerPillItem === "function" && ComposerPill
      ? addComposerPillItem.call(client, {
          id: "mobile-quote-pill",
          title: "引用注释",
          Component({ workspaceId, agentId, openPopover }: ComposerPillItemProps) {
            return createElement(ComposerPill, {
              title: "引用注释",
              label: "引用",
              icon: "MessageSquareQuote",
              onPress: () => {
                if (!workspaceId || !agentId) return;
                if (typeof openPopover === "function") {
                  openPopover(MobileQuotePanel);
                  return;
                }
                client.openPanel("mobile-quote", {
                  workspaceId,
                  agentId,
                  location: "workspace",
                });
              },
            });
          },
        })
      : () => {};

  return () => {
    removeMobilePill();
    removeMobileSlash();
    removeMobileCommand();
    removeMobilePanel();
    removeSideChatHeader();
    removePanel();
    removeSettings();
    language.dispose();
    preferences.dispose();
  };
}
