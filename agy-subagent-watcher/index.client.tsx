import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SubagentPanel } from "./client/subagent-panel";
import { SubagentPill } from "./client/subagent-pill";

export default function contribute(client: PluginClientContext) {
  const stopPanel = client.addAgentPanel({
    id: "agy-subagents",
    title: "AGY 子代理",
    icon: "GitBranch",
    locations: ["explorer", "workspace"],
    Component: SubagentPanel,
  });

  const stopPill = client.addComposerPillItem({
    id: "agy-subagents-pill",
    title: "AGY 子代理",
    Component: SubagentPill,
  });

  const stopCommand = client.addCommandCenterItem({
    id: "open-agy-subagents",
    title: "查看 AGY 子代理",
    icon: "GitBranch",
    keywords: ["agy", "antigravity", "subagent", "子代理"],
    context: "agent",
    onSelect({ workspaceLayout, agent }) {
      workspaceLayout.open(
        { panelId: "agy-subagents", params: { agentId: agent.id } },
        { placement: { type: "explorer" } },
      );
    },
  });

  return () => {
    stopCommand();
    stopPill();
    stopPanel();
  };
}
