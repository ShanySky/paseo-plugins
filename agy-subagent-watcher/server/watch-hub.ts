import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { SubagentState, WatchSnapshotEvent, WatchStatus } from "../shared/contracts.js";
import {
  extractAgyConversationId,
  type AgentSnapshotLike,
} from "./conversation-id.js";
import { JsonlTailer } from "./jsonl-tailer.js";
import {
  getDefaultBrainRoot,
  openSafeTranscriptFile,
  resolveSafeConversationLogDir,
  toConversationKey,
  validateLogAbsoluteUri,
} from "./path-safety.js";
import {
  SubagentTranscriptParser,
  type DiscoveredSubagent,
} from "./subagent-parser.js";

const DEFAULT_REPROBE_INTERVAL_MS = 2000;
const DEFAULT_THROTTLE_MS = 50;
const DEFAULT_TAILER_POLL_INTERVAL_MS = 1000;
const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_MAX_SUBAGENTS = 64;
const DEFAULT_MAX_SNAPSHOT_BYTES = 512 * 1024;
const OMITTED_DETAIL_NOTICE = "[快照体积超限，详情已省略]";
const OMITTED_STEPS_NOTICE = "[较早步骤因快照体积上限已省略]";

export interface WatchHubOptions {
  brainRoot?: string;
  reprobeIntervalMs?: number;
  throttleMs?: number;
  tailerPollIntervalMs?: number;
  maxDepth?: number;
  maxSubagents?: number;
  maxSnapshotBytes?: number;
  caseInsensitiveIds?: boolean;
  validateUri?: typeof validateLogAbsoluteUri;
  openTranscriptFile?: typeof openSafeTranscriptFile;
}

export type WatchSubscriptionContext = Pick<
  PluginSubscriptionContext<WatchSnapshotEvent>,
  "paseo" | "push" | "signal"
>;

interface SubscriberEntry {
  token: symbol;
  push: (event: WatchSnapshotEvent) => Promise<void>;
  signal: AbortSignal;
  inFlight: boolean;
  dirty: boolean;
  closed: boolean;
  release: () => void;
}

interface WatchedNode {
  key: string;
  conversationId: string;
  parentId: string | null;
  depth: number;
  parser: SubagentTranscriptParser;
  tailer: JsonlTailer;
  childIds: Set<string>;
  pendingChildTokens: Map<string, symbol>;
  generation: number;
  discoveredOrder: number;
  disposed: boolean;
}

interface AgentWatchSession {
  agentId: string;
  paseo: WatchSubscriptionContext["paseo"];
  subscribers: Map<symbol, SubscriberEntry>;
  status: WatchStatus;
  rootNodeKey: string | null;
  nodes: Map<string, WatchedNode>;
  visited: Map<string, symbol>;
  nextOrder: number;
  probing: boolean;
  reprobeTimer: ReturnType<typeof setInterval> | null;
  throttleTimer: ReturnType<typeof setTimeout> | null;
  hasEmittedSnapshot: boolean;
  disposed: boolean;
}

function asAgentSnapshotLike(raw: unknown): AgentSnapshotLike | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.id !== "string" || typeof candidate.provider !== "string") {
    return null;
  }
  const persistenceRaw = candidate.persistence;
  let persistence: AgentSnapshotLike["persistence"] = null;
  if (typeof persistenceRaw === "object" && persistenceRaw !== null && !Array.isArray(persistenceRaw)) {
    const p = persistenceRaw as Record<string, unknown>;
    if (typeof p.provider === "string") {
      persistence = {
        provider: p.provider,
        sessionId: typeof p.sessionId === "string" ? p.sessionId : "",
        metadata:
          typeof p.metadata === "object" && p.metadata !== null && !Array.isArray(p.metadata)
            ? (p.metadata as Record<string, unknown>)
            : null,
      };
    }
  }
  return {
    id: candidate.id,
    provider: candidate.provider,
    persistence,
  };
}

function serializedByteLength(snapshot: WatchSnapshotEvent): number {
  return Buffer.byteLength(JSON.stringify(snapshot), "utf8");
}

function enforceSnapshotBudget(
  snapshot: WatchSnapshotEvent,
  maxBytes: number,
): WatchSnapshotEvent {
  if (maxBytes <= 0 || serializedByteLength(snapshot) <= maxBytes) {
    return snapshot;
  }

  const subagents: SubagentState[] = snapshot.subagents.map((item) => ({
    ...item,
    steps: item.steps.map((step) => ({ ...step })),
  }));
  const bounded: WatchSnapshotEvent = { status: snapshot.status, subagents };

  // Prefer keeping running or most recently discovered subagents detailed.
  const trimOrder = subagents
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const aRunning = a.item.status === "running" ? 1 : 0;
      const bRunning = b.item.status === "running" ? 1 : 0;
      if (aRunning !== bRunning) return aRunning - bRunning;
      return a.index - b.index;
    });

  // Pass 1: drop long details from non-running/older subagents first, oldest steps first.
  for (const { item } of trimOrder) {
    if (serializedByteLength(bounded) <= maxBytes) return bounded;
    for (const step of item.steps) {
      if (step.detail && step.detail !== OMITTED_DETAIL_NOTICE) {
        step.detail = OMITTED_DETAIL_NOTICE;
        if (serializedByteLength(bounded) <= maxBytes) return bounded;
      }
    }
  }

  // Pass 2: trim earlier steps into a single notice step while keeping the latest steps.
  for (const { item } of trimOrder) {
    while (item.steps.length > 1 && serializedByteLength(bounded) > maxBytes) {
      if (item.steps[0]?.summary === OMITTED_STEPS_NOTICE) {
        if (item.steps.length <= 2) break;
        item.steps.splice(1, 1);
      } else {
        item.steps.shift();
        item.steps.unshift({
          id: `${item.id}:budget-omitted`,
          type: "text",
          summary: OMITTED_STEPS_NOTICE,
        });
      }
    }
    if (serializedByteLength(bounded) <= maxBytes) return bounded;
  }

  // Pass 3: keep only the omitted-steps notice on older subagents until within budget.
  for (const { item } of trimOrder) {
    if (serializedByteLength(bounded) <= maxBytes) return bounded;
    if (item.steps.length > 0) {
      item.steps = [
        {
          id: `${item.id}:budget-omitted`,
          type: "text",
          summary: OMITTED_STEPS_NOTICE,
        },
      ];
    }
  }

  // Pass 4: drop steps completely from oldest subagents if still over budget.
  for (const { item } of trimOrder) {
    if (serializedByteLength(bounded) <= maxBytes) return bounded;
    item.steps = [];
  }

  // Pass 5: drop oldest subagents as a hard last resort so byte budget is guaranteed.
  while (bounded.subagents.length > 0 && serializedByteLength(bounded) > maxBytes) {
    bounded.subagents.shift();
  }

  return bounded;
}

export class SubagentWatchHub {
  private readonly brainRoot: string;
  private readonly reprobeIntervalMs: number;
  private readonly throttleMs: number;
  private readonly tailerPollIntervalMs: number;
  private readonly maxDepth: number;
  private readonly maxSubagents: number;
  private readonly maxSnapshotBytes: number;
  private readonly caseInsensitiveIds: boolean;
  private readonly validateUri: typeof validateLogAbsoluteUri;
  private readonly openTranscriptFile: typeof openSafeTranscriptFile;
  private readonly sessions = new Map<string, AgentWatchSession>();

  constructor(options: WatchHubOptions = {}) {
    this.brainRoot = options.brainRoot ?? getDefaultBrainRoot();
    this.reprobeIntervalMs = options.reprobeIntervalMs ?? DEFAULT_REPROBE_INTERVAL_MS;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.tailerPollIntervalMs = options.tailerPollIntervalMs ?? DEFAULT_TAILER_POLL_INTERVAL_MS;
    this.maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
    this.maxSubagents = options.maxSubagents ?? DEFAULT_MAX_SUBAGENTS;
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
    this.caseInsensitiveIds = options.caseInsensitiveIds ?? process.platform === "win32";
    this.validateUri = options.validateUri ?? validateLogAbsoluteUri;
    this.openTranscriptFile = options.openTranscriptFile ?? openSafeTranscriptFile;
  }

  subscribe(agentId: string, context: WatchSubscriptionContext): () => void {
    if (context.signal.aborted) {
      return () => {};
    }

    let session = this.sessions.get(agentId);
    const isNewSession = !session;
    if (!session) {
      session = {
        agentId,
        paseo: context.paseo,
        subscribers: new Map(),
        status: "waiting_log",
        rootNodeKey: null,
        nodes: new Map(),
        visited: new Map(),
        nextOrder: 0,
        probing: false,
        reprobeTimer: null,
        throttleTimer: null,
        hasEmittedSnapshot: false,
        disposed: false,
      };
      this.sessions.set(agentId, session);
    }

    const token = Symbol(agentId);
    let released = false;
    const targetSession = session;

    const release = () => {
      if (released) return;
      released = true;
      entry.closed = true;
      entry.dirty = false;
      targetSession.subscribers.delete(token);
      context.signal.removeEventListener("abort", release);
      if (targetSession.subscribers.size === 0) {
        this.disposeSession(targetSession);
      }
    };

    const entry: SubscriberEntry = {
      token,
      push: context.push,
      signal: context.signal,
      inFlight: false,
      dirty: false,
      closed: false,
      release,
    };

    session.subscribers.set(token, entry);
    context.signal.addEventListener("abort", release, { once: true });

    if (isNewSession) {
      void this.probeSession(session);
    } else if (session.hasEmittedSnapshot) {
      if (entry.inFlight) {
        entry.dirty = true;
      } else {
        this.pushToSubscriber(session, entry, this.buildSnapshot(session));
      }
    }

    return release;
  }

  disposeAll(): void {
    for (const session of [...this.sessions.values()]) {
      this.disposeSession(session);
    }
  }

  getActiveSessionCount(): number {
    return this.sessions.size;
  }

  private keyOf(conversationId: string): string {
    return toConversationKey(conversationId, this.caseInsensitiveIds);
  }

  private countAllocatedSubagents(session: AgentWatchSession): number {
    let mountedSubagents = 0;
    let pendingCount = 0;
    for (const node of session.nodes.values()) {
      if (node.parentId !== null && !node.disposed) {
        mountedSubagents += 1;
      }
      pendingCount += node.pendingChildTokens.size;
    }
    return mountedSubagents + pendingCount;
  }

  private disposeSession(session: AgentWatchSession): void {
    if (session.disposed) return;
    session.disposed = true;
    this.sessions.delete(session.agentId);

    this.stopReprobe(session);
    if (session.throttleTimer) {
      clearTimeout(session.throttleTimer);
      session.throttleTimer = null;
    }

    for (const node of [...session.nodes.values()]) {
      node.disposed = true;
      node.pendingChildTokens.clear();
      node.tailer.dispose();
    }
    session.nodes.clear();
    session.visited.clear();

    for (const sub of [...session.subscribers.values()]) {
      sub.closed = true;
      sub.dirty = false;
      sub.signal.removeEventListener("abort", sub.release);
    }
    session.subscribers.clear();
  }

  private stopReprobe(session: AgentWatchSession): void {
    if (session.reprobeTimer) {
      clearInterval(session.reprobeTimer);
      session.reprobeTimer = null;
    }
  }

  private startReprobe(session: AgentWatchSession): void {
    if (session.disposed || session.subscribers.size === 0 || session.reprobeTimer) return;
    session.reprobeTimer = setInterval(() => {
      if (session.disposed || session.subscribers.size === 0) {
        this.stopReprobe(session);
        return;
      }
      void this.probeSession(session);
    }, this.reprobeIntervalMs);
    session.reprobeTimer.unref?.();
  }

  private async probeSession(session: AgentWatchSession): Promise<void> {
    if (session.disposed || session.subscribers.size === 0 || session.probing) return;
    if (session.status === "active" && session.rootNodeKey) return;

    session.probing = true;
    try {
      let agentRaw: unknown = null;
      try {
        const refreshed = await session.paseo.agents.ref(session.agentId).refresh();
        agentRaw = refreshed?.agent ?? null;
      } catch {
        if (this.isSessionStale(session)) return;
        this.setStatusAndFlush(session, "waiting_log", true);
        this.startReprobe(session);
        return;
      }

      if (this.isSessionStale(session)) return;

      const resolved = extractAgyConversationId(asAgentSnapshotLike(agentRaw), session.agentId);
      if (resolved.kind === "not_agy" || resolved.kind === "conflict") {
        this.stopReprobe(session);
        this.setStatusAndFlush(session, "no_local_log", true);
        return;
      }

      if (resolved.kind === "waiting_persistence") {
        this.setStatusAndFlush(session, "waiting_log", true);
        this.startReprobe(session);
        return;
      }

      const conversationId = resolved.conversationId;
      const rootKey = this.keyOf(conversationId);
      const logDirs = await resolveSafeConversationLogDir(this.brainRoot, conversationId);
      if (this.isSessionStale(session)) return;

      if (!logDirs) {
        this.setStatusAndFlush(session, "waiting_log", true);
        this.startReprobe(session);
        return;
      }

      this.stopReprobe(session);
      if (session.rootNodeKey && session.nodes.has(session.rootNodeKey)) {
        return;
      }

      session.rootNodeKey = rootKey;
      session.status = "active";
      // Reserve normalized root key before starting tailer to prevent self-cycles (including case variants).
      session.visited.set(rootKey, Symbol(`root:${rootKey}`));
      this.mountNode(session, {
        key: rootKey,
        conversationId,
        parentId: null,
        parentKey: null,
        depth: 0,
        label: "主会话",
      });
      this.scheduleFlush(session, true);
    } finally {
      session.probing = false;
    }
  }

  private isSessionStale(session: AgentWatchSession): boolean {
    return session.disposed || session.subscribers.size === 0;
  }

  private mountNode(
    session: AgentWatchSession,
    params: {
      key: string;
      conversationId: string;
      parentId: string | null;
      parentKey: string | null;
      depth: number;
      label: string;
      startedAt?: string;
    },
  ): WatchedNode {
    const isRoot = params.parentKey === null;
    const nodeRef: { current?: WatchedNode } = {};

    const parser = new SubagentTranscriptParser({
      id: params.conversationId,
      parentId: params.parentId ?? "",
      label: params.label,
      startedAt: params.startedAt,
      trackState: !isRoot,
      onSubagentDiscovered: (info) => {
        const current = nodeRef.current;
        if (!current || current.disposed || this.isSessionStale(session)) return;
        this.handleSubagentDiscovered(session, current, info);
      },
    });

    const tailer = new JsonlTailer({
      brainRoot: this.brainRoot,
      conversationId: params.conversationId,
      pollIntervalMs: this.tailerPollIntervalMs,
      openTranscriptFile: this.openTranscriptFile,
      onReset: ({ generation }) => {
        const current = nodeRef.current;
        if (!current || current.disposed || this.isSessionStale(session)) return;
        current.generation = generation;
        this.disposeSubtree(session, current);
        parser.reset();
        this.scheduleFlush(session);
      },
      onLine: ({ record, fileKind }) => {
        const current = nodeRef.current;
        if (!current || current.disposed || this.isSessionStale(session)) return;
        parser.processRecord(record, fileKind);
      },
      onTruncatedLine: ({ droppedBytes }) => {
        const current = nodeRef.current;
        if (!current || current.disposed || this.isSessionStale(session)) return;
        parser.recordTruncatedLine(droppedBytes);
      },
      onMalformedLine: () => {
        const current = nodeRef.current;
        if (!current || current.disposed || this.isSessionStale(session)) return;
        parser.recordMalformedLine();
      },
      onBatchEnd: () => {
        if (this.isSessionStale(session)) return;
        this.scheduleFlush(session);
      },
    });

    const node: WatchedNode = {
      key: params.key,
      conversationId: params.conversationId,
      parentId: params.parentId,
      depth: params.depth,
      parser,
      tailer,
      childIds: new Set(),
      pendingChildTokens: new Map(),
      generation: tailer.getGeneration(),
      discoveredOrder: session.nextOrder++,
      disposed: false,
    };
    nodeRef.current = node;

    session.nodes.set(params.key, node);
    if (params.parentKey) {
      session.nodes.get(params.parentKey)?.childIds.add(params.key);
    }

    tailer.start();
    return node;
  }

  private handleSubagentDiscovered(
    session: AgentWatchSession,
    parentNode: WatchedNode,
    info: DiscoveredSubagent,
  ): void {
    const childId = info.conversationId;
    const childKey = this.keyOf(childId);
    const childDepth = parentNode.depth + 1;
    if (childDepth > this.maxDepth) return;
    if (session.visited.has(childKey)) return;
    if (this.countAllocatedSubagents(session) >= this.maxSubagents) return;

    // Synchronously reserve normalized childKey with a generation-bound token to prevent duplicates
    // (including case variants on Windows) and reset/replay races.
    const reservationToken = Symbol(`child:${childKey}`);
    session.visited.set(childKey, reservationToken);
    parentNode.pendingChildTokens.set(childKey, reservationToken);
    const capturedParentGen = parentNode.generation;

    void (async () => {
      let validUri = false;
      try {
        validUri = await this.validateUri(info.logAbsoluteUri, this.brainRoot, childId);
      } catch {
        validUri = false;
      }

      const stillOwnsReservation =
        !this.isSessionStale(session) &&
        !parentNode.disposed &&
        parentNode.generation === capturedParentGen &&
        session.visited.get(childKey) === reservationToken;

      if (parentNode.pendingChildTokens.get(childKey) === reservationToken) {
        parentNode.pendingChildTokens.delete(childKey);
      }

      if (!stillOwnsReservation) {
        if (session.visited.get(childKey) === reservationToken && !session.nodes.has(childKey)) {
          session.visited.delete(childKey);
        }
        return;
      }

      if (!validUri) {
        session.visited.delete(childKey);
        return;
      }

      if (session.nodes.has(childKey)) return;

      this.mountNode(session, {
        key: childKey,
        conversationId: childId,
        parentId: parentNode.conversationId,
        parentKey: parentNode.key,
        depth: childDepth,
        label: info.label,
        startedAt: info.timestamp,
      });
      this.scheduleFlush(session);
    })();
  }

  private disposeSubtree(session: AgentWatchSession, parentNode: WatchedNode): void {
    for (const [pendingKey, token] of parentNode.pendingChildTokens.entries()) {
      if (session.visited.get(pendingKey) === token && !session.nodes.has(pendingKey)) {
        session.visited.delete(pendingKey);
      }
    }
    parentNode.pendingChildTokens.clear();

    const stack = [...parentNode.childIds];
    parentNode.childIds.clear();
    while (stack.length > 0) {
      const childKey = stack.pop()!;
      const child = session.nodes.get(childKey);
      if (!child) continue;
      for (const [pendingKey, token] of child.pendingChildTokens.entries()) {
        if (session.visited.get(pendingKey) === token && !session.nodes.has(pendingKey)) {
          session.visited.delete(pendingKey);
        }
      }
      child.pendingChildTokens.clear();
      for (const grandChildKey of child.childIds) {
        stack.push(grandChildKey);
      }
      child.childIds.clear();
      child.disposed = true;
      child.tailer.dispose();
      session.nodes.delete(childKey);
      session.visited.delete(childKey);
    }
  }

  private setStatusAndFlush(
    session: AgentWatchSession,
    status: WatchStatus,
    immediate: boolean,
  ): void {
    const changed = session.status !== status || !session.hasEmittedSnapshot;
    session.status = status;
    if (changed) {
      this.scheduleFlush(session, immediate);
    }
  }

  private scheduleFlush(session: AgentWatchSession, immediate = false): void {
    if (this.isSessionStale(session)) return;
    if (immediate) {
      if (session.throttleTimer) {
        clearTimeout(session.throttleTimer);
        session.throttleTimer = null;
      }
      this.flushNow(session);
      return;
    }
    if (session.throttleTimer) return;
    session.throttleTimer = setTimeout(() => {
      session.throttleTimer = null;
      this.flushNow(session);
    }, this.throttleMs);
    session.throttleTimer.unref?.();
  }

  private flushNow(session: AgentWatchSession): void {
    if (this.isSessionStale(session)) return;
    session.hasEmittedSnapshot = true;

    const readySubs: SubscriberEntry[] = [];
    for (const sub of [...session.subscribers.values()]) {
      if (sub.closed || sub.signal.aborted) continue;
      if (sub.inFlight) {
        sub.dirty = true;
      } else {
        readySubs.push(sub);
      }
    }

    if (readySubs.length === 0) {
      return;
    }

    const snapshot = this.buildSnapshot(session);
    for (const sub of readySubs) {
      this.pushToSubscriber(session, sub, snapshot);
    }
  }

  private pushToSubscriber(
    session: AgentWatchSession,
    sub: SubscriberEntry,
    snapshot: WatchSnapshotEvent,
  ): void {
    if (sub.closed || sub.signal.aborted) return;
    if (sub.inFlight) {
      sub.dirty = true;
      return;
    }

    sub.inFlight = true;
    sub.dirty = false;

    void Promise.resolve()
      .then(() => sub.push(snapshot))
      .catch(() => {
        sub.release();
      })
      .finally(() => {
        sub.inFlight = false;
        if (!sub.closed && !sub.signal.aborted && sub.dirty && !session.disposed) {
          sub.dirty = false;
          this.pushToSubscriber(session, sub, this.buildSnapshot(session));
        }
      });
  }

  private buildSnapshot(session: AgentWatchSession): WatchSnapshotEvent {
    const subagents = [...session.nodes.values()]
      .filter((node) => node.parentId !== null && !node.disposed)
      .sort((a, b) => a.discoveredOrder - b.discoveredOrder)
      .map((node) => node.parser.getState());
    return enforceSnapshotBudget(
      {
        status: session.status,
        subagents,
      },
      this.maxSnapshotBytes,
    );
  }
}
