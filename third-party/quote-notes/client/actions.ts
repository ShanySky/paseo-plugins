import type { PluginClientContext } from "@getpaseo/plugin/client";
import { buildSideChatSystemPrompt, sideChatTitle, type ChatTurn } from "./format";

type PaseoApi = PluginClientContext["paseo"];
type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;

export const SIDE_CHAT_ROLE_LABEL = "quote-notes.role";
export const SIDE_CHAT_ROLE_VALUE = "side-chat";
export const SIDE_CHAT_PARENT_LABEL = "quote-notes.parent";

export interface SideChat {
  agentId: string;
  workspaceId: string;
  reused?: boolean;
}

const recentSideChatByParent = new Map<string, string>();
const inFlightSideChat = new Map<string, Promise<SideChat>>();

export function isSideChatAgent(agent: {
  labels?: Readonly<Record<string, string>> | null;
  title?: string | null;
}): boolean {
  if (agent.labels?.[SIDE_CHAT_ROLE_LABEL] === SIDE_CHAT_ROLE_VALUE) return true;
  const title = agent.title?.trim() ?? "";
  return title.startsWith("Side chat:") || title === "侧边聊天" || title.startsWith("侧边聊天：");
}

function parentAgentIdOf(agent: {
  labels?: Readonly<Record<string, string>> | null;
  parentAgentId?: string | null;
}): string | null {
  return agent.labels?.[SIDE_CHAT_PARENT_LABEL] ?? agent.parentAgentId ?? null;
}

/**
 * Starts a child agent next to `agentId` with the same provider, model, mode,
 * and thinking level. Its first message is the quote and the question; the
 * recent main-chat turns travel as instructions so the question has context.
 */
export async function startSideChat(
  paseo: PaseoApi,
  input: { agentId: string; quote: string; question: string },
): Promise<SideChat> {
  const parent = paseo.agents.ref(input.agentId);
  const [refetched, turns] = await Promise.all([parent.refresh(), readTurns(parent, 120)]);
  const snapshot = refetched?.agent ?? parent.current();
  if (!snapshot) throw new Error("The main chat is not available.");
  const workspaceId = snapshot.workspaceId;
  if (!workspaceId) throw new Error("The main chat has no workspace.");

  const model = snapshot.model ?? snapshot.runtimeInfo?.model ?? null;
  const child = await paseo.workspaces.ref(workspaceId).agents.create({
    config: {
      provider: model ? `${snapshot.provider}/${model}` : snapshot.provider,
      modeId: snapshot.currentModeId ?? undefined,
      thinkingOptionId: snapshot.thinkingOptionId ?? undefined,
      systemPrompt: buildSideChatSystemPrompt(turns, input.quote),
    },
    parent: input.agentId,
    title: sideChatTitle(input.question),
    prompt: `${input.quote}\n\n${input.question.trim()}`,
    labels: {
      [SIDE_CHAT_ROLE_LABEL]: SIDE_CHAT_ROLE_VALUE,
      [SIDE_CHAT_PARENT_LABEL]: input.agentId,
    },
  });
  recentSideChatByParent.set(input.agentId, child.id);
  return { agentId: child.id, workspaceId, reused: false };
}

/**
 * Opens an existing side chat for the current main conversation in `workspaceId`,
 * or creates a fresh blank side chat seeded with the main conversation's context.
 */
export async function openOrCreateSideChat(
  paseo: PaseoApi,
  input: { workspaceId: string; activeAgentId?: string | null },
): Promise<SideChat> {
  const lockKey = `${input.workspaceId}:${input.activeAgentId ?? ""}`;
  const pending = inFlightSideChat.get(lockKey);
  if (pending) return pending;

  const task = (async (): Promise<SideChat> => {
    const workspaceRef = paseo.workspaces.ref(input.workspaceId);
    const workspaceDir = workspaceRef.directory ?? workspaceRef.current()?.workspaceDirectory ?? null;
    const listed = await paseo.agents.list({
      filter: { includeArchived: false },
      sort: [{ key: "updated_at", direction: "desc" }],
    });
    const activeEntries = listed.entries
      .map((entry) => entry.agent as (typeof entry.agent & { parentAgentId?: string | null }))
      .filter((agent) => !agent.archivedAt)
      .filter((agent) =>
        agent.workspaceId
          ? agent.workspaceId === input.workspaceId
          : Boolean(workspaceDir && agent.cwd === workspaceDir),
      );

    let mainAgentId = input.activeAgentId ?? null;
    if (mainAgentId) {
      const matched = activeEntries.find((agent) => agent.id === mainAgentId);
      if (matched && isSideChatAgent(matched)) {
        return { agentId: matched.id, workspaceId: input.workspaceId, reused: true };
      }
      if (!matched) {
        const refetched = await paseo.agents.ref(mainAgentId).refresh().catch(() => null);
        const snap = refetched?.agent ?? paseo.agents.ref(mainAgentId).current();
        if (snap && snap.workspaceId && snap.workspaceId !== input.workspaceId) {
          mainAgentId = null;
        } else if (snap && isSideChatAgent(snap)) {
          return { agentId: snap.id, workspaceId: input.workspaceId, reused: true };
        }
      }
    }

    if (!mainAgentId) {
      const latestMain = activeEntries.find((agent) => !isSideChatAgent(agent));
      if (latestMain) {
        mainAgentId = latestMain.id;
      } else {
        const latestSide = activeEntries.find((agent) => isSideChatAgent(agent));
        if (latestSide) {
          return { agentId: latestSide.id, workspaceId: input.workspaceId, reused: true };
        }
        throw new Error("当前工作区暂无可用对话，无法打开侧边聊天。");
      }
    }

    const rememberedId = recentSideChatByParent.get(mainAgentId);
    if (rememberedId) {
      const remembered = activeEntries.find((agent) => agent.id === rememberedId);
      if (remembered) {
        return { agentId: remembered.id, workspaceId: input.workspaceId, reused: true };
      }
      recentSideChatByParent.delete(mainAgentId);
    }

    // Query specifically by side-chat labels first so pagination on the unfiltered list
    // never misses an existing side chat in workspaces with many agents.
    const labeledMatch = await paseo.agents
      .list({
        filter: {
          includeArchived: false,
          labels: {
            [SIDE_CHAT_ROLE_LABEL]: SIDE_CHAT_ROLE_VALUE,
            [SIDE_CHAT_PARENT_LABEL]: mainAgentId,
          },
        },
        sort: [{ key: "updated_at", direction: "desc" }],
      })
      .then((result) =>
        result.entries
          .map((entry) => entry.agent as (typeof entry.agent & { parentAgentId?: string | null }))
          .find(
            (agent) =>
              !agent.archivedAt &&
              isSideChatAgent(agent) &&
              parentAgentIdOf(agent) === mainAgentId &&
              (agent.workspaceId
                ? agent.workspaceId === input.workspaceId
                : Boolean(workspaceDir && agent.cwd === workspaceDir)),
          ) ?? null,
      )
      .catch(() => null);
    if (labeledMatch) {
      recentSideChatByParent.set(mainAgentId, labeledMatch.id);
      return { agentId: labeledMatch.id, workspaceId: input.workspaceId, reused: true };
    }

    const existingSide = activeEntries.find(
      (agent) => isSideChatAgent(agent) && parentAgentIdOf(agent) === mainAgentId,
    );
    if (existingSide) {
      recentSideChatByParent.set(mainAgentId, existingSide.id);
      return { agentId: existingSide.id, workspaceId: input.workspaceId, reused: true };
    }

    const parent = paseo.agents.ref(mainAgentId);
    const [refetched, turns] = await Promise.all([parent.refresh(), readTurns(parent, 120)]);
    const snapshot = refetched?.agent ?? parent.current();
    if (!snapshot) throw new Error("当前主对话不可用，无法创建侧边聊天。");
    const targetWorkspaceId = snapshot.workspaceId ?? input.workspaceId;
    const model = snapshot.model ?? snapshot.runtimeInfo?.model ?? null;

    const child = await paseo.workspaces.ref(targetWorkspaceId).agents.create({
      config: {
        provider: model ? `${snapshot.provider}/${model}` : snapshot.provider,
        modeId: snapshot.currentModeId ?? undefined,
        thinkingOptionId: snapshot.thinkingOptionId ?? undefined,
        systemPrompt: buildSideChatSystemPrompt(turns),
      },
      parent: mainAgentId,
      title: "侧边聊天",
      labels: {
        [SIDE_CHAT_ROLE_LABEL]: SIDE_CHAT_ROLE_VALUE,
        [SIDE_CHAT_PARENT_LABEL]: mainAgentId,
      },
    });
    recentSideChatByParent.set(mainAgentId, child.id);
    return { agentId: child.id, workspaceId: targetWorkspaceId, reused: false };
  })().finally(() => {
    inFlightSideChat.delete(lockKey);
  });

  inFlightSideChat.set(lockKey, task);
  return task;
}

export function resetSideChatCacheForTests(): void {
  recentSideChatByParent.clear();
  inFlightSideChat.clear();
}

/**
 * The conversation as user and assistant turns. The projected timeline merges
 * streamed chunks; text split by tool calls is joined back into one turn.
 */
export async function readTurns(agent: AgentHandle, limit: number): Promise<ChatTurn[]> {
  const page = await agent.timeline.refetch({ direction: "tail", limit, projection: "projected" });
  const turns: ChatTurn[] = [];
  for (const entry of page.entries) {
    const item = entry.item;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const role = item.type === "user_message" ? "user" : "assistant";
    const last = turns[turns.length - 1];
    if (last && last.role === role) {
      last.text = `${last.text}\n\n${item.text}`;
    } else {
      turns.push({ role, text: item.text });
    }
  }
  return turns;
}
