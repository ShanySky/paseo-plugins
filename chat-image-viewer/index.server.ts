import type { SubscriptionEvent } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readImageFile, scanWorkspaceImages } from "./server/images";
import {
  readImageFileRpc,
  scanWorkspaceImagesRpc,
  viewerEventsSubscription,
} from "./shared/images";
import { CHAT_IMAGE_VIEWER_SETTINGS } from "./shared/settings";

type ViewerEvent = SubscriptionEvent<typeof viewerEventsSubscription>;

export default function contribute(server: PluginServerContext) {
  server.registerSettings(CHAT_IMAGE_VIEWER_SETTINGS);

  const subscribers = new Set<(event: ViewerEvent) => void>();

  const emit = (event: ViewerEvent) => {
    for (const send of subscribers) {
      send(event);
    }
  };

  server.handle(scanWorkspaceImagesRpc, scanWorkspaceImages);
  server.handle(readImageFileRpc, readImageFile);

  server.handle(viewerEventsSubscription, (_input, context) => {
    const send = (event: ViewerEvent) => {
      if (!context.signal.aborted) {
        void context.push(event).catch(() => {});
      }
    };
    subscribers.add(send);
    context.signal.addEventListener("abort", () => {
      subscribers.delete(send);
    });
  });

  const stopTurnBeforeHook = server.addHook("agent.turn.before", async ({ agent }) => {
    emit({
      type: "turn_before",
      workspaceId: agent.workspaceId ?? null,
      agentId: agent.id,
    });
  });

  const stopTurnHook = server.addHook("agent.turn.after", async ({ agent }) => {
    emit({
      type: "turn_after",
      workspaceId: agent.workspaceId ?? null,
      agentId: agent.id,
    });
  });

  const stopWsCreate = server.addHook("workspace.create.after", async ({ workspace }) => {
    emit({
      type: "workspace_created",
      workspaceId: workspace.id,
      agentId: null,
    });
  });

  const stopWsArchive = server.addHook("workspace.archive.after", async ({ workspace }) => {
    emit({
      type: "workspace_archived",
      workspaceId: workspace.id,
      agentId: null,
    });
  });

  return () => {
    stopTurnBeforeHook();
    stopTurnHook();
    stopWsCreate();
    stopWsArchive();
    subscribers.clear();
  };
}
