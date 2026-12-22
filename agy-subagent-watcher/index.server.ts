import type { PluginServerContext } from "@getpaseo/plugin/server";
import { SubagentWatchHub } from "./server/watch-hub.js";
import { watchSubagentsSub } from "./shared/contracts.js";

export default function contribute(server: PluginServerContext) {
  const hub = new SubagentWatchHub();

  server.handle(watchSubagentsSub, (input, context) => {
    return hub.subscribe(input.agentId, context);
  });

  return () => {
    hub.disposeAll();
  };
}
