import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { openOrCreateSideChat } from "./actions";

type WorkspaceLayoutHandle = {
  explorer?: {
    show?: () => void;
  };
};

type HeaderButtonHost = Pick<PluginClientContext, "paseo" | "addHeaderButton" | "openPanel"> & {
  workspaceLayout?: (workspaceId: string) => WorkspaceLayoutHandle | undefined;
};

/**
 * Adds a workspace header button that opens the active conversation's existing side chat
 * or creates a fresh blank side chat carrying the main conversation's context.
 */
export function installSideChatHeaderButtons(
  client: HeaderButtonHost,
  getActiveAgentId?: () => string | null,
): () => void {
  if (typeof client.addHeaderButton !== "function") return () => {};
  const registrations = new Map<string, PluginButtonRegistration>();
  let stopped = false;
  let stopSubscription = () => {};

  const revealExplorer = (workspaceId: string) => {
    try {
      client.workspaceLayout?.(workspaceId)?.explorer?.show?.();
    } catch {
      // Older hosts or unavailable layout states fall back to openPanel alone.
    }
  };

  const handlePress = async (workspaceId: string) => {
    const registration = registrations.get(workspaceId);
    registration?.update({ disabled: true });
    try {
      const side = await openOrCreateSideChat(client.paseo, {
        workspaceId,
        activeAgentId: getActiveAgentId?.() ?? null,
      });
      if (stopped) return;
      client.openPanel("side-chat", {
        workspaceId: side.workspaceId,
        agentId: side.agentId,
        location: "explorer",
      });
      revealExplorer(side.workspaceId);
    } catch (cause) {
      if (!stopped) console.warn("quote-notes: failed to open side chat from header button", cause);
    } finally {
      if (!stopped) registration?.update({ disabled: false });
    }
  };

  const register = (workspaceId: string) => {
    if (stopped || registrations.has(workspaceId)) return;
    const registration = client.addHeaderButton({
      id: "side-chat",
      workspaceId,
      button: {
        title: "侧边聊天",
        icon: "MessagesSquare",
        label: "侧边聊天",
        behavior: {
          kind: "action",
          onPress: () => void handlePress(workspaceId),
        },
      },
    });
    registrations.set(workspaceId, registration);
  };

  const unregister = (workspaceId: string) => {
    registrations.get(workspaceId)?.remove();
    registrations.delete(workspaceId);
  };

  client.paseo.workspaces
    .list({ subscribe: {} })
    .then(({ entries, subscription }) => {
      if (stopped) {
        void subscription.release();
        return;
      }
      for (const workspace of entries) register(workspace.id);
      const unsubscribe = subscription.subscribe({
        snapshot: ({ entries: nextEntries }) => {
          const ids = new Set(nextEntries.map((workspace) => workspace.id));
          for (const id of [...registrations.keys()]) if (!ids.has(id)) unregister(id);
          for (const id of ids) register(id);
        },
        update: (message) => {
          if (message.type !== "workspace_update") return;
          const update = message.payload;
          if (update.kind === "upsert") register(update.workspace.id);
          else unregister(update.id);
        },
      });
      stopSubscription = () => {
        unsubscribe();
        void subscription.release();
      };
    })
    .catch((cause: unknown) => {
      if (!stopped) console.warn("quote-notes: workspace subscription unavailable for side chat header button", cause);
    });

  return () => {
    stopped = true;
    stopSubscription();
    for (const id of [...registrations.keys()]) unregister(id);
  };
}
