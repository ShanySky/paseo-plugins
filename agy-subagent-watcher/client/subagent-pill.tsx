import {
  useWorkspaceLayout,
  type PluginComposerPillItemProps,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { useAgySubagentsSubscription, useIsAgyAgent } from "./use-subagents";

interface ActiveSubagentPillProps {
  agentId: string;
  onOpenPanel: () => void;
}

function formatPillLabel(subagents: ReadonlyArray<{ status: "running" | "done" | "error" }>): string {
  let runningCount = 0;
  let errorCount = 0;
  for (const item of subagents) {
    if (item.status === "running") runningCount += 1;
    else if (item.status === "error") errorCount += 1;
  }

  if (runningCount > 0) {
    return `AGY 子代理 · ${runningCount} 运行中`;
  }
  if (errorCount > 0) {
    return `AGY 子代理 · ${errorCount} 异常`;
  }
  return `AGY 子代理 · ${subagents.length} 已完成`;
}

function ActiveSubagentPill({ agentId, onOpenPanel }: ActiveSubagentPillProps) {
  const { status, subagents, connectionError } = useAgySubagentsSubscription(agentId);

  if (connectionError || status !== "active" || subagents.length === 0) {
    return null;
  }

  return (
    <ComposerPill
      icon="GitBranch"
      label={formatPillLabel(subagents)}
      title="打开 AGY 子代理追踪面板"
      onPress={onOpenPanel}
    />
  );
}

export function SubagentPill({ workspaceId, agentId }: PluginComposerPillItemProps) {
  const layout = useWorkspaceLayout(workspaceId);
  const isAgy = useIsAgyAgent(agentId);

  if (!isAgy) {
    return null;
  }

  return (
    <ActiveSubagentPill
      key={agentId}
      agentId={agentId}
      onOpenPanel={() => {
        layout.open(
          { panelId: "agy-subagents", params: { agentId } },
          { placement: { type: "explorer" } },
        );
      }}
    />
  );
}
