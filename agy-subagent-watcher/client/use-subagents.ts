import {
  useAgent,
  useSubscription,
} from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  isAgyProvider,
  watchSubagentsSub,
  type SubagentState,
  type WatchStatus,
} from "../shared/contracts";

export interface UseAgySubagentsResult {
  status: WatchStatus | "connecting";
  subagents: SubagentState[];
  isConnecting: boolean;
  connectionError: string | null;
}

export function useIsAgyAgent(agentId: string): boolean {
  const provider = useAgent(agentId, (agent) => agent.provider);
  return isAgyProvider(provider);
}

/**
 * Only mount inside a component keyed by `agentId` after `useIsAgyAgent(agentId)` is true.
 * Never reads `persistence` on the client; only passes `{ agentId }` to the server.
 */
export function useAgySubagentsSubscription(agentId: string): UseAgySubagentsResult {
  const [snapshotState, setSnapshotState] = useState<{
    agentId: string;
    status: WatchStatus;
    subagents: SubagentState[];
  } | null>(null);

  useEffect(() => {
    setSnapshotState((prev) => (prev?.agentId === agentId ? prev : null));
  }, [agentId]);

  const input = useMemo(() => ({ agentId }), [agentId]);
  const handleEvent = useCallback(
    (event: { status: WatchStatus; subagents: SubagentState[] }) => {
      setSnapshotState({
        agentId,
        status: event.status,
        subagents: event.subagents,
      });
    },
    [agentId],
  );

  const subState = useSubscription(watchSubagentsSub, input, handleEvent);
  const current = snapshotState?.agentId === agentId ? snapshotState : null;

  const connectionError =
    subState.status === "error"
      ? subState.error.message || "订阅连接失败"
      : subState.status === "closed"
        ? "订阅连接已断开"
        : null;

  return {
    status: current?.status ?? "connecting",
    subagents: current?.subagents ?? [],
    isConnecting: connectionError === null && current === null,
    connectionError,
  };
}
