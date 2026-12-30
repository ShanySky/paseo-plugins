import { createElement, useEffect, type ComponentType } from "react";
import * as pluginClient from "@getpaseo/plugin/client";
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
import {
  readAgentQuoteAttachments,
  readComposerQuoteAttachments,
  setPendingMobileQuote,
  type HostComposerLike,
} from "./client/mobile-quote-logic";
import {
  clearAllMobileSentState,
  lookupTransformCandidate,
  mobileSentCandidatePayloadSchema,
  retainVisibleAgentFeed,
  subscribeTopologyChanges,
  type MobilePaseoLike,
} from "./client/mobile-sent-feed";
import { createMobileSentUserMessageRenderer } from "./client/mobile-sent-user-message";
import { MOBILE_QUOTE_SOURCE_ID, quoteAttachmentSearchRpc } from "./shared/mobile-rpc";

const TRANSFORMER_REREGISTER_THROTTLE_MS = 160;
const MOBILE_SENT_RENDERER_KIND = "quote-notes-mobile-user";
const MOBILE_SENT_TRANSFORMER_ID = "quote-notes-mobile-user";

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

type UseComposersHook = (selector: { agentId: string }) => readonly HostComposerLike[];

type ExtendedMobileClient = PluginClientContext & {
  addComposerPillItem?: (contribution: {
    id: string;
    title: string;
    Component: ComponentType<ComposerPillItemProps>;
  }) => () => void;
  addAgentPanel?: (contribution: {
    id: string;
    title: string;
    icon: string;
    locations?: readonly ("workspace" | "explorer")[];
    Component: ComponentType<MobileQuotePanelProps>;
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

  if (isWeb) {
    const removeSideChatHeader = installSideChatHeaderButtons(
      client,
      readActiveWebAgentId,
    );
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

  const cleanups: Array<() => void> = [];
  const runCleanups = () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        cleanups[i]!();
      } catch {
        // Ensure every remaining cleanup still executes.
      }
    }
    cleanups.length = 0;
  };

  let disposed = false;
  let attachmentSourceRegistered = false;
  let transformerTimer: ReturnType<typeof setTimeout> | null = null;
  let removeTransformer: (() => void) | null = null;

  try {
    const extendedClient = client as ExtendedMobileClient;

    // 1. Register mobile attachment source with full host contract.
    if (typeof client.addAttachmentSource === "function") {
      try {
        const removeSource = client.addAttachmentSource({
          id: MOBILE_QUOTE_SOURCE_ID,
          title: "引用",
          icon: "MessageSquareQuote",
          pickerTitle: "引用注释",
          searchPlaceholder: "请点击输入框上方「引用」按钮添加注释",
          search: quoteAttachmentSearchRpc,
        });
        attachmentSourceRegistered = true;
        cleanups.push(() => {
          attachmentSourceRegistered = false;
          removeSource();
        });
      } catch {
        attachmentSourceRegistered = false;
        // Older host may reject attachment source registration; degrade gracefully to text insertion.
      }
    }

    // 2. Register mobile sent renderer BEFORE transformer; throttled re-register on topology changes.
    if (
      typeof client.addTimelineRenderer === "function" &&
      typeof client.addTimelineTransformer === "function"
    ) {
      const MobileSentUserMessageRenderer = createMobileSentUserMessageRenderer(client);
      const removeRenderer = client.addTimelineRenderer({
        kind: MOBILE_SENT_RENDERER_KIND,
        version: 1,
        schema: mobileSentCandidatePayloadSchema,
        Component: MobileSentUserMessageRenderer,
      });
      cleanups.push(removeRenderer);

      const registerTransformer = () =>
        client.addTimelineTransformer({
          id: MOBILE_SENT_TRANSFORMER_ID,
          query: { itemType: "user_message" },
          transform({ item }) {
            if (item.type !== "user_message") return undefined;
            const raw = item as unknown as {
              text: string;
              messageId?: string;
              clientMessageId?: string;
              images?: readonly unknown[];
            };
            const candidate = lookupTransformCandidate({
              messageId: raw.messageId,
              clientMessageId: raw.clientMessageId,
              text: raw.text,
              images: raw.images,
            });
            if (!candidate) return undefined;
            return {
              items: [
                {
                  type: "plugin" as const,
                  kind: MOBILE_SENT_RENDERER_KIND,
                  version: 1,
                  data: {
                    candidateKey: candidate.candidateKey,
                    ...(candidate.messageId ? { messageId: candidate.messageId } : {}),
                    ...(candidate.clientMessageId ? { clientMessageId: candidate.clientMessageId } : {}),
                    text: candidate.text,
                    expectedImageCount: candidate.expectedImageCount,
                  },
                },
              ],
            };
          },
        });

      removeTransformer = registerTransformer();
      cleanups.push(() => {
        if (transformerTimer !== null) {
          clearTimeout(transformerTimer);
          transformerTimer = null;
        }
        removeTransformer?.();
        removeTransformer = null;
      });

      const unsubTopology = subscribeTopologyChanges(() => {
        if (disposed) return;
        if (transformerTimer !== null) clearTimeout(transformerTimer);
        transformerTimer = setTimeout(() => {
          transformerTimer = null;
          if (disposed) return;
          removeTransformer?.();
          removeTransformer = null;
          try {
            removeTransformer = registerTransformer();
          } catch {
            removeTransformer = null;
          }
        }, TRANSFORMER_REREGISTER_THROTTLE_MS);
      });
      cleanups.push(unsubTopology);
    }

    // 3. Register mobile quote panel (prefer addAgentPanel, fallback to addWorkspacePanel).
    const MobileQuotePanel = createMobileQuotePanel(client, preferences, {
      isAttachmentSourceRegistered: () => attachmentSourceRegistered,
    });
    const removeMobilePanel =
      typeof extendedClient.addAgentPanel === "function"
        ? extendedClient.addAgentPanel({
            id: "mobile-quote",
            title: "引用与追问",
            icon: "MessageSquareQuote",
            locations: ["workspace", "explorer"],
            Component: MobileQuotePanel,
          })
        : client.addWorkspacePanel({
            id: "mobile-quote",
            title: "引用与追问",
            icon: "MessageSquareQuote",
            context: "agent",
            locations: ["workspace", "explorer"],
            Component: MobileQuotePanel,
          });
    cleanups.push(removeMobilePanel);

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
    cleanups.push(removeMobileCommand);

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
    cleanups.push(removeMobileSlash);

    const ComposerPill =
      "ComposerPill" in ui
        ? (ui as typeof ui & { ComposerPill?: HostComposerPill }).ComposerPill
        : undefined;
    const addComposerPillItem = extendedClient.addComposerPillItem;
    if (typeof addComposerPillItem === "function" && ComposerPill) {
      const hostUseComposers = (pluginClient as unknown as { useComposers?: UseComposersHook })
        .useComposers;

      function MobileQuotePill({ workspaceId, agentId, openPopover }: ComposerPillItemProps) {
        const liveList =
          typeof hostUseComposers === "function" && agentId
            ? hostUseComposers({ agentId })
            : undefined;
        const count = !attachmentSourceRegistered
          ? 0
          : liveList && liveList.length > 0
            ? readComposerQuoteAttachments(liveList[0]).length
            : agentId
              ? readAgentQuoteAttachments(client, agentId).length
              : 0;

        useEffect(() => {
          if (!agentId) return;
          return retainVisibleAgentFeed(client.paseo as unknown as MobilePaseoLike, agentId);
        }, [agentId]);

        const label = count > 0 ? `引用 (${count})` : "引用";
        return createElement(ComposerPill!, {
          title: count > 0 ? `引用注释（已挂 ${count} 条）` : "引用注释",
          label,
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
      }

      const removeMobilePill = addComposerPillItem.call(client, {
        id: "mobile-quote-pill",
        title: "引用注释",
        Component: MobileQuotePill,
      });
      cleanups.push(removeMobilePill);
    }
  } catch (cause) {
    disposed = true;
    runCleanups();
    clearAllMobileSentState();
    removePanel();
    removeSettings();
    language.dispose();
    preferences.dispose();
    throw cause;
  }

  return () => {
    disposed = true;
    runCleanups();
    clearAllMobileSentState();
    removePanel();
    removeSettings();
    language.dispose();
    preferences.dispose();
  };
}
