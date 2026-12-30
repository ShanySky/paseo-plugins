import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { mobileImageRpc, type MobileImageMode, type MobileImageOutput } from "../shared/mobile-rpc";
import { quotePluginIdSchema } from "./quote-identity";

export const MOBILE_FEED_PAGE_SIZE = 100;
export const MOBILE_FEED_MAX_PAGES = 5;
export const MOBILE_FEED_PAGE_YIELD_MS = 150;
export const MOBILE_FEED_MAX_ENTRIES = 200;
export const MOBILE_FEED_MAX_BYTES = 512 * 1024;
export const MOBILE_FEED_MAX_OCCUPIED_IDS = 2_000;
export const MOBILE_FEED_MAX_BANNED_KEYS = 64;
export const MOBILE_FEED_MAX_RETRIES = 3;
export const MOBILE_FEED_RESCAN_DEBOUNCE_MS = 80;

export const MOBILE_IMAGE_MAX_CACHE_ENTRIES = 16;
export const MOBILE_IMAGE_MAX_ENCODED_BYTES = 8 * 1024 * 1024;
export const MOBILE_IMAGE_MAX_DECODED_PIXELS = 16_000_000;
export const MOBILE_IMAGE_MAX_CONCURRENT = 2;
export const MOBILE_IMAGE_MAX_NEGATIVE_CACHE = 64;
const KNOWN_MAX_PREVIEWABLE_BYTES = 4 * 1024 * 1024;

const UPLOAD_PATH_TAIL_RE = /(?:^|[\\/])uploads[\\/]upload_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[\\/][^\\/]+$/i;
const ATTACHMENT_PATH_TAIL_RE = /(?:^|[\\/])paseo-attachments[\\/][0-9a-f]{64}\.[a-z0-9]+$/i;
const ALLOWED_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;

const quoteAttachmentSchema = z
  .object({
    type: z.literal("text"),
    mimeType: z.literal("text/plain"),
    text: z.string(),
    externalResource: z.object({
      provider: quotePluginIdSchema,
      resourceType: z.literal("quote"),
      id: z.string().uuid(),
      identifier: z.string(),
      title: z.string(),
      providerLabel: z.string(),
    }),
  })
  .refine((item) => item.externalResource.identifier === `quote-${item.externalResource.id}`);

export interface MobileSentQuote {
  readonly id: string;
  readonly title: string;
  readonly text: string;
}

export interface MobileSentImageRef {
  readonly key: string;
  readonly imageId?: string;
  readonly imageIndex: number;
  readonly fileName: string;
  readonly bytes: number | null;
}

export interface MobileSentRecord {
  readonly agentId: string;
  readonly messageId?: string;
  readonly clientMessageId?: string;
  readonly text: string;
  readonly quotes: readonly MobileSentQuote[];
  readonly images: readonly MobileSentImageRef[];
  readonly estimatedBytes: number;
  readonly fingerprint: string;
}

export interface MobileTransformCandidate {
  readonly candidateKey: string;
  readonly messageId?: string;
  readonly clientMessageId?: string;
  readonly text: string;
  readonly expectedImageCount: number;
}

export const mobileSentCandidatePayloadSchema = z.object({
  candidateKey: z.string().min(1),
  messageId: z.string().min(1).optional(),
  clientMessageId: z.string().min(1).optional(),
  text: z.string(),
  expectedImageCount: z.number().int().min(0),
});

export type MobileSentCandidatePayload = z.infer<typeof mobileSentCandidatePayloadSchema>;

interface TimelineEntryLike {
  item?: unknown;
  seqEnd?: number;
}

interface TimelinePageLike {
  entries: readonly TimelineEntryLike[];
  hasOlder?: boolean;
  startCursor?: string | null;
}

export interface MobileTimelineHandleLike {
  refetch(options: {
    direction: "tail" | "before";
    cursor?: string;
    limit: number;
  }): Promise<TimelinePageLike>;
  subscribe(listener: (event: unknown) => void): () => void;
}

export interface MobilePaseoLike {
  agents: {
    ref(agentId: string): {
      timeline: MobileTimelineHandleLike;
    };
  };
}

interface AgentFeedState {
  agentId: string;
  refCount: number;
  generation: number;
  ready: boolean;
  scanRetryCount: number;
  subRetryCount: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  unsubscribe: (() => void) | null;
  occupiedMsgIds: Set<string>;
  occupiedClientIds: Set<string>;
  byMessageId: Map<string, MobileSentRecord>;
  byClientId: Map<string, MobileSentRecord>;
  records: MobileSentRecord[];
  topologyFingerprint: string;
}

const agentFeeds = new Map<string, AgentFeedState>();
const globalOccupiedMsgIds = new Map<string, Set<string>>();
const globalOccupiedClientIds = new Map<string, Set<string>>();
const bannedCandidateKeys = new Set<string>();
const topologyListeners = new Set<() => void>();
const recordListeners = new Set<() => void>();

let lastPublishedTopology = "";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function isPredictablyReadableImagePath(rawPath: unknown): boolean {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("..")) return false;
  if (UPLOAD_PATH_TAIL_RE.test(trimmed)) {
    const base = trimmed.split(/[\\/]/).pop() ?? "";
    const hasExt = base.includes(".");
    return !hasExt || ALLOWED_IMAGE_EXT_RE.test(base);
  }
  if (ATTACHMENT_PATH_TAIL_RE.test(trimmed)) {
    return ALLOWED_IMAGE_EXT_RE.test(trimmed);
  }
  return false;
}

function estimateRecordBytes(record: {
  text: string;
  quotes: readonly MobileSentQuote[];
  images: readonly MobileSentImageRef[];
}): number {
  let total = record.text.length * 2 + 128;
  for (const quote of record.quotes) {
    total += (quote.id.length + quote.title.length + quote.text.length) * 2 + 64;
  }
  for (const image of record.images) {
    total += (image.key.length + image.fileName.length) * 2 + 48;
  }
  return total;
}

function makeCandidateKey(messageId?: string, clientMessageId?: string): string {
  return `m:${messageId ?? ""}|c:${clientMessageId ?? ""}`;
}

export function inspectCanonicalUserMessage(
  agentId: string,
  rawItem: unknown,
): {
  messageId?: string;
  clientMessageId?: string;
  convertible: MobileSentRecord | null;
} | null {
  const item = asRecord(rawItem);
  if (!item || item.type !== "user_message") return null;

  const messageId =
    typeof item.messageId === "string" && item.messageId.trim() ? item.messageId.trim() : undefined;
  const clientMessageId =
    typeof item.clientMessageId === "string" && item.clientMessageId.trim()
      ? item.clientMessageId.trim()
      : undefined;
  const text = typeof item.text === "string" ? item.text : "";

  if (!messageId && !clientMessageId) {
    return { convertible: null };
  }

  const rawAttachments = Array.isArray(item.attachments) ? item.attachments : [];
  const quotes: MobileSentQuote[] = [];
  let hasOtherAttachments = false;

  for (const attachment of rawAttachments) {
    const parsed = quoteAttachmentSchema.safeParse(attachment);
    if (parsed.success) {
      quotes.push({
        id: parsed.data.externalResource.id,
        title: parsed.data.externalResource.title,
        text: parsed.data.text,
      });
    } else {
      hasOtherAttachments = true;
    }
  }

  // Only convert messages that contain quote-notes annotations AND no unrenderable non-quote attachments.
  if (quotes.length === 0 || hasOtherAttachments) {
    return { messageId, clientMessageId, convertible: null };
  }

  const rawImages = Array.isArray(item.images) ? item.images : [];
  const images: MobileSentImageRef[] = [];
  for (let i = 0; i < rawImages.length; i += 1) {
    const raw = rawImages[i];
    const rec = asRecord(raw);
    const imgPath = typeof raw === "string" ? raw : rec?.path;
    const rawSize = rec ? (typeof rec.size === "number" ? rec.size : typeof rec.byteSize === "number" ? rec.byteSize : null) : null;
    // If an image is predictably unreadable or known to exceed full preview budget, yield to native.
    if (!isPredictablyReadableImagePath(imgPath)) {
      return { messageId, clientMessageId, convertible: null };
    }
    if (rawSize !== null && (!Number.isFinite(rawSize) || rawSize <= 0 || rawSize > KNOWN_MAX_PREVIEWABLE_BYTES)) {
      return { messageId, clientMessageId, convertible: null };
    }
    const imageId = typeof rec?.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
    const fileName =
      typeof rec?.fileName === "string" && rec.fileName.trim()
        ? rec.fileName.trim()
        : `image-${i + 1}`;
    images.push({
      key: imageId ? `id:${imageId}` : `idx:${i}`,
      imageId,
      imageIndex: i,
      fileName,
      bytes: rawSize,
    });
  }

  const estimatedBytes = estimateRecordBytes({ text, quotes, images });
  const fingerprint = `${makeCandidateKey(messageId, clientMessageId)}|q:${quotes.length}|i:${images.length}`;
  return {
    messageId,
    clientMessageId,
    convertible: {
      agentId,
      messageId,
      clientMessageId,
      text,
      quotes,
      images,
      estimatedBytes,
      fingerprint,
    },
  };
}

function addGlobalOccupation(map: Map<string, Set<string>>, id: string, agentId: string): void {
  let set = map.get(id);
  if (!set) {
    if (map.size >= MOBILE_FEED_MAX_OCCUPIED_IDS) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    set = new Set();
    map.set(id, set);
  }
  set.add(agentId);
}

function removeAgentOccupation(feed: AgentFeedState): void {
  for (const id of feed.occupiedMsgIds) {
    const set = globalOccupiedMsgIds.get(id);
    if (set) {
      set.delete(feed.agentId);
      if (set.size === 0) globalOccupiedMsgIds.delete(id);
    }
  }
  for (const id of feed.occupiedClientIds) {
    const set = globalOccupiedClientIds.get(id);
    if (set) {
      set.delete(feed.agentId);
      if (set.size === 0) globalOccupiedClientIds.delete(id);
    }
  }
  feed.occupiedMsgIds.clear();
  feed.occupiedClientIds.clear();
}

function enforceGlobalBudget(): void {
  let totalEntries = 0;
  let totalBytes = 0;
  for (const feed of agentFeeds.values()) {
    totalEntries += feed.records.length;
    for (const rec of feed.records) totalBytes += rec.estimatedBytes;
  }
  if (totalEntries <= MOBILE_FEED_MAX_ENTRIES && totalBytes <= MOBILE_FEED_MAX_BYTES) return;

  for (const feed of agentFeeds.values()) {
    while (
      feed.records.length > 0 &&
      (totalEntries > MOBILE_FEED_MAX_ENTRIES || totalBytes > MOBILE_FEED_MAX_BYTES)
    ) {
      const evicted = feed.records.pop()!;
      totalEntries -= 1;
      totalBytes -= evicted.estimatedBytes;
      if (evicted.messageId && feed.byMessageId.get(evicted.messageId) === evicted) {
        feed.byMessageId.delete(evicted.messageId);
      }
      if (evicted.clientMessageId && feed.byClientId.get(evicted.clientMessageId) === evicted) {
        feed.byClientId.delete(evicted.clientMessageId);
      }
    }
  }
}

function computeGlobalTopologySignature(): string {
  if (agentFeeds.size === 0) return "";
  const parts: string[] = [];
  for (const feed of agentFeeds.values()) {
    if (!feed.ready) return "not-ready";
    parts.push(`${feed.agentId}:${feed.topologyFingerprint}`);
  }
  parts.sort();
  return `${parts.join(";")}|banned:${bannedCandidateKeys.size}`;
}

function emitChanges(topologyChangedOnly = false): void {
  if (!topologyChangedOnly) {
    for (const listener of recordListeners) listener();
  }
  const nextTopology = computeGlobalTopologySignature();
  if (nextTopology !== lastPublishedTopology) {
    lastPublishedTopology = nextTopology;
    for (const listener of topologyListeners) listener();
  }
}

function invalidateFeedNow(feed: AgentFeedState): void {
  feed.generation += 1;
  feed.ready = false;
  removeAgentOccupation(feed);
  feed.byMessageId.clear();
  feed.byClientId.clear();
  feed.records = [];
  feed.topologyFingerprint = "";
  cancelAgentImageRequests(feed.agentId);
  emitChanges();
}

function applyScannedFeed(
  feed: AgentFeedState,
  scannedOccupiedMsgIds: Set<string>,
  scannedOccupiedClientIds: Set<string>,
  scannedRecords: MobileSentRecord[],
): void {
  removeAgentOccupation(feed);
  feed.byMessageId.clear();
  feed.byClientId.clear();
  feed.records = [];

  for (const id of scannedOccupiedMsgIds) {
    feed.occupiedMsgIds.add(id);
    addGlobalOccupation(globalOccupiedMsgIds, id, feed.agentId);
  }
  for (const id of scannedOccupiedClientIds) {
    feed.occupiedClientIds.add(id);
    addGlobalOccupation(globalOccupiedClientIds, id, feed.agentId);
  }

  const seenMsgCounts = new Map<string, number>();
  const seenClientCounts = new Map<string, number>();
  for (const rec of scannedRecords) {
    if (rec.messageId) seenMsgCounts.set(rec.messageId, (seenMsgCounts.get(rec.messageId) ?? 0) + 1);
    if (rec.clientMessageId) {
      seenClientCounts.set(rec.clientMessageId, (seenClientCounts.get(rec.clientMessageId) ?? 0) + 1);
    }
  }

  // Only keep records whose IDs are unique inside this agent.
  for (const rec of scannedRecords) {
    if (rec.messageId && (seenMsgCounts.get(rec.messageId) ?? 0) > 1) continue;
    if (rec.clientMessageId && (seenClientCounts.get(rec.clientMessageId) ?? 0) > 1) continue;
    feed.records.push(rec);
    if (rec.messageId) feed.byMessageId.set(rec.messageId, rec);
    if (rec.clientMessageId) feed.byClientId.set(rec.clientMessageId, rec);
  }

  enforceGlobalBudget();
  feed.ready = true;
  feed.scanRetryCount = 0;
  feed.topologyFingerprint = feed.records.map((r) => r.fingerprint).join(",");
  emitChanges();
}

async function runBoundedScan(
  paseo: MobilePaseoLike,
  feed: AgentFeedState,
  gen: number,
  options?: { pageYieldMs?: number },
): Promise<void> {
  const yieldMs = options?.pageYieldMs ?? MOBILE_FEED_PAGE_YIELD_MS;
  const timeline = paseo.agents.ref(feed.agentId).timeline;
  const occupiedMsg = new Set<string>();
  const occupiedClient = new Set<string>();
  const records: MobileSentRecord[] = [];
  let estimatedBytes = 0;

  let page = await timeline.refetch({ direction: "tail", limit: MOBILE_FEED_PAGE_SIZE });
  if (feed.generation !== gen || feed.refCount <= 0) return;

  for (let pageNo = 1; pageNo <= MOBILE_FEED_MAX_PAGES; pageNo += 1) {
    for (const entry of page.entries) {
      const inspected = inspectCanonicalUserMessage(feed.agentId, entry.item);
      if (!inspected) continue;
      if (inspected.messageId) occupiedMsg.add(inspected.messageId);
      if (inspected.clientMessageId) occupiedClient.add(inspected.clientMessageId);
      if (
        inspected.convertible &&
        records.length < MOBILE_FEED_MAX_ENTRIES &&
        estimatedBytes + inspected.convertible.estimatedBytes <= MOBILE_FEED_MAX_BYTES
      ) {
        records.push(inspected.convertible);
        estimatedBytes += inspected.convertible.estimatedBytes;
      }
    }

    if (!page.hasOlder || !page.startCursor || pageNo >= MOBILE_FEED_MAX_PAGES) break;
    if (yieldMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, yieldMs));
    }
    if (feed.generation !== gen || feed.refCount <= 0) return;

    page = await timeline.refetch({
      direction: "before",
      cursor: page.startCursor,
      limit: MOBILE_FEED_PAGE_SIZE,
    });
    if (feed.generation !== gen || feed.refCount <= 0) return;
  }

  if (feed.generation !== gen || feed.refCount <= 0) return;
  applyScannedFeed(feed, occupiedMsg, occupiedClient, records);
}

function scheduleFeedRescan(
  paseo: MobilePaseoLike,
  feed: AgentFeedState,
  invalidateFirst: boolean,
  options?: { pageYieldMs?: number; debounceMs?: number },
): void {
  if (feed.refCount <= 0) return;
  if (invalidateFirst) {
    invalidateFeedNow(feed);
  }
  if (feed.debounceTimer !== null) {
    clearTimeout(feed.debounceTimer);
    feed.debounceTimer = null;
  }
  const delay = options?.debounceMs ?? MOBILE_FEED_RESCAN_DEBOUNCE_MS;
  const run = () => {
    feed.debounceTimer = null;
    if (feed.refCount <= 0) return;
    const gen = ++feed.generation;
    void runBoundedScan(paseo, feed, gen, options).catch(() => {
      if (feed.generation !== gen || feed.refCount <= 0 || agentFeeds.get(feed.agentId) !== feed) return;
      invalidateFeedNow(feed);
      scheduleBoundedRetry(paseo, feed, feed.unsubscribe === null ? "subscription" : "scan", options);
    });
  };
  if (delay <= 0) {
    run();
  } else {
    feed.debounceTimer = setTimeout(run, delay);
  }
}

function cancelRetryTimer(feed: AgentFeedState): void {
  if (feed.retryTimer !== null) {
    clearTimeout(feed.retryTimer);
    feed.retryTimer = null;
  }
}

function scheduleBoundedRetry(
  paseo: MobilePaseoLike,
  feed: AgentFeedState,
  kind: "subscription" | "scan",
  options?: { pageYieldMs?: number; debounceMs?: number },
): void {
  if (feed.refCount <= 0 || agentFeeds.get(feed.agentId) !== feed) {
    return;
  }
  const currentRetries = kind === "subscription" ? feed.subRetryCount : feed.scanRetryCount;
  if (currentRetries >= MOBILE_FEED_MAX_RETRIES) {
    return;
  }
  cancelRetryTimer(feed);
  const delay = 1_000 * 2 ** currentRetries;
  if (kind === "subscription") {
    feed.subRetryCount += 1;
  } else {
    feed.scanRetryCount += 1;
  }
  feed.retryTimer = setTimeout(() => {
    feed.retryTimer = null;
    if (feed.refCount <= 0 || agentFeeds.get(feed.agentId) !== feed) return;
    if (kind === "subscription" || feed.unsubscribe === null) {
      if (!attachFeedSubscription(paseo, feed, options)) {
        invalidateFeedNow(feed);
        scheduleBoundedRetry(paseo, feed, "subscription", options);
        return;
      }
    }
    scheduleFeedRescan(paseo, feed, true, { ...options, debounceMs: 0 });
  }, delay);
}

function classifyTimelineEvent(
  payload: unknown,
): "ignore" | "rescan" | "invalidate_and_rescan" | "transient_disconnect" | "terminal_error" {
  const record = asRecord(payload);
  if (!record) return "ignore";
  const inner = asRecord(record.event) ?? record;
  const eventType = typeof inner.type === "string" ? inner.type : "";
  if (!eventType) return "ignore";
  if (eventType === "replacement" || eventType === "subscription_restored" || eventType === "ready") {
    return "invalidate_and_rescan";
  }
  if (eventType === "disconnected") {
    return "transient_disconnect";
  }
  if (eventType === "error" || eventType === "closed") {
    return "terminal_error";
  }
  if (eventType === "timeline") {
    const item = asRecord(inner.item);
    return item?.type === "user_message" ? "rescan" : "ignore";
  }
  if (eventType === "turn_completed") {
    return "rescan";
  }
  return "ignore";
}

function detachFeedSubscription(feed: AgentFeedState): void {
  const unsub = feed.unsubscribe;
  feed.unsubscribe = null;
  if (unsub) {
    try {
      unsub();
    } catch {
      // Ignore cleanup errors on already-released host subscriptions.
    }
  }
}

function attachFeedSubscription(
  paseo: MobilePaseoLike,
  feed: AgentFeedState,
  options?: { pageYieldMs?: number; debounceMs?: number },
): boolean {
  detachFeedSubscription(feed);
  try {
    feed.unsubscribe = paseo.agents.ref(feed.agentId).timeline.subscribe((payload) => {
      if (feed.refCount <= 0 || agentFeeds.get(feed.agentId) !== feed) return;
      const action = classifyTimelineEvent(payload);
      if (action === "ignore") return;
      if (action === "terminal_error") {
        detachFeedSubscription(feed);
        invalidateFeedNow(feed);
        scheduleBoundedRetry(paseo, feed, "subscription", options);
        return;
      }
      if (action === "transient_disconnect") {
        invalidateFeedNow(feed);
        scheduleBoundedRetry(paseo, feed, feed.unsubscribe === null ? "subscription" : "scan", options);
        return;
      }
      // Healthy live event confirms the subscription is alive: clear pending retry timer & reset subscription retry budget.
      cancelRetryTimer(feed);
      feed.subRetryCount = 0;
      scheduleFeedRescan(paseo, feed, action === "invalidate_and_rescan", options);
    });
    return true;
  } catch {
    feed.unsubscribe = null;
    return false;
  }
}

/**
 * Retains canonical timeline indexing strictly for a currently visible agent
 * (driven by `MobileQuotePill`). When the last visible handle releases, the
 * feed is immediately invalidated and torn down.
 */
export function retainVisibleAgentFeed(
  paseo: MobilePaseoLike,
  agentId: string,
  options?: { pageYieldMs?: number; debounceMs?: number },
): () => void {
  let feed = agentFeeds.get(agentId);
  if (!feed) {
    feed = {
      agentId,
      refCount: 0,
      generation: 0,
      ready: false,
      scanRetryCount: 0,
      subRetryCount: 0,
      retryTimer: null,
      debounceTimer: null,
      unsubscribe: null,
      occupiedMsgIds: new Set(),
      occupiedClientIds: new Set(),
      byMessageId: new Map(),
      byClientId: new Map(),
      records: [],
      topologyFingerprint: "",
    };
    agentFeeds.set(agentId, feed);
  }
  feed.refCount += 1;

  if (feed.refCount === 1) {
    const currentFeed = feed;
    if (attachFeedSubscription(paseo, currentFeed, options)) {
      scheduleFeedRescan(paseo, currentFeed, true, { ...options, debounceMs: 0 });
    } else {
      invalidateFeedNow(currentFeed);
      scheduleBoundedRetry(paseo, currentFeed, "subscription", options);
    }
  }

  const ownedFeed = feed;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const active = agentFeeds.get(agentId);
    if (!active || active !== ownedFeed) return;
    active.refCount -= 1;
    if (active.refCount <= 0) {
      if (active.retryTimer !== null) clearTimeout(active.retryTimer);
      if (active.debounceTimer !== null) clearTimeout(active.debounceTimer);
      active.retryTimer = null;
      active.debounceTimer = null;
      detachFeedSubscription(active);
      invalidateFeedNow(active);
      agentFeeds.delete(agentId);
      emitChanges();
    }
  };
}

export function subscribeTopologyChanges(listener: () => void): () => void {
  topologyListeners.add(listener);
  return () => {
    topologyListeners.delete(listener);
  };
}

export function subscribeMobileSentRecords(listener: () => void): () => void {
  recordListeners.add(listener);
  return () => {
    recordListeners.delete(listener);
  };
}

export function banCandidateKey(candidateKey: string): void {
  if (!candidateKey || bannedCandidateKeys.has(candidateKey)) return;
  if (bannedCandidateKeys.size >= MOBILE_FEED_MAX_BANNED_KEYS) {
    const oldest = bannedCandidateKeys.values().next().value;
    if (oldest !== undefined) bannedCandidateKeys.delete(oldest);
  }
  bannedCandidateKeys.add(candidateKey);
  emitChanges();
}

/**
 * Synchronous gate executed inside `addTimelineTransformer`.
 *
 * Returns a non-leaking candidate key ONLY when:
 * 1. All active visible agent feeds are ready (prevents cold-start race when switching agents).
 * 2. At least one strong ID (`messageId` or `clientMessageId`) is present.
 * 3. Neither ID is occupied by >1 agent across ALL seen user messages (including plain text/file rows).
 * 4. If both IDs exist, they resolve to the exact same convertible record.
 * 5. The candidate key is not banned.
 *
 * Otherwise returns `null` so this plugin yields (`undefined`) cleanly.
 */
export function lookupTransformCandidate(item: {
  messageId?: string;
  clientMessageId?: string;
  text: string;
  images?: readonly unknown[];
}): MobileTransformCandidate | null {
  if (agentFeeds.size === 0) return null;
  for (const feed of agentFeeds.values()) {
    if (!feed.ready) return null;
  }

  const messageId =
    typeof item.messageId === "string" && item.messageId.trim() ? item.messageId.trim() : undefined;
  const clientMessageId =
    typeof item.clientMessageId === "string" && item.clientMessageId.trim()
      ? item.clientMessageId.trim()
      : undefined;

  if (!messageId && !clientMessageId) return null;

  const candidateKey = makeCandidateKey(messageId, clientMessageId);
  if (bannedCandidateKeys.has(candidateKey)) return null;

  let msgOwner: string | null = null;
  let clientOwner: string | null = null;

  if (messageId) {
    const owners = globalOccupiedMsgIds.get(messageId);
    if (!owners || owners.size !== 1) return null;
    msgOwner = owners.values().next().value ?? null;
  }
  if (clientMessageId) {
    const owners = globalOccupiedClientIds.get(clientMessageId);
    if (!owners || owners.size !== 1) return null;
    clientOwner = owners.values().next().value ?? null;
  }

  if (msgOwner && clientOwner && msgOwner !== clientOwner) return null;
  const targetAgentId = msgOwner ?? clientOwner;
  if (!targetAgentId) return null;

  const feed = agentFeeds.get(targetAgentId);
  if (!feed || !feed.ready) return null;

  const byMsg = messageId ? feed.byMessageId.get(messageId) : undefined;
  const byClient = clientMessageId ? feed.byClientId.get(clientMessageId) : undefined;

  if (messageId && !byMsg) return null;
  if (clientMessageId && !byClient) return null;
  if (byMsg && byClient && byMsg !== byClient) return null;

  const record = byMsg ?? byClient;
  if (!record || record.quotes.length === 0) return null;

  // Verify incoming item's IDs do not contradict the canonical record's dual IDs.
  if (messageId && record.messageId && record.messageId !== messageId) return null;
  if (clientMessageId && record.clientMessageId && record.clientMessageId !== clientMessageId) return null;
  if (record.text !== item.text) return null;

  const expectedImageCount = Array.isArray(item.images) ? item.images.length : record.images.length;
  if (Array.isArray(item.images) && item.images.length !== record.images.length) return null;

  return {
    candidateKey,
    ...(messageId ? { messageId } : {}),
    ...(clientMessageId ? { clientMessageId } : {}),
    text: item.text,
    expectedImageCount,
  };
}

/**
 * Renderer-side strict verification using the host-supplied `agentId` prop.
 * Never trusts cross-session lookup; any mismatch immediately bans the key so
 * the projection yields back to host native.
 */
export function resolveVerifiedSentRecord(
  hostAgentId: string,
  candidate: MobileSentCandidatePayload,
): { status: "ok"; record: MobileSentRecord } | { status: "unready" } | { status: "mismatch" } {
  const feed = agentFeeds.get(hostAgentId);
  if (!feed || !feed.ready) {
    return { status: "unready" };
  }
  const byMsg = candidate.messageId ? feed.byMessageId.get(candidate.messageId) : undefined;
  const byClient = candidate.clientMessageId
    ? feed.byClientId.get(candidate.clientMessageId)
    : undefined;

  if (candidate.messageId && !byMsg) return { status: "mismatch" };
  if (candidate.clientMessageId && !byClient) return { status: "mismatch" };
  if (byMsg && byClient && byMsg !== byClient) return { status: "mismatch" };

  const record = byMsg ?? byClient;
  if (!record || record.agentId !== hostAgentId || record.text !== candidate.text) {
    return { status: "mismatch" };
  }
  if (record.images.length !== candidate.expectedImageCount) {
    return { status: "mismatch" };
  }
  return { status: "ok", record };
}

/* ------------------ Bounded client image preview LRU ------------------ */

interface CachedImageEntry {
  readonly key: string;
  readonly agentId: string;
  readonly dataUri: string;
  readonly width: number;
  readonly height: number;
  readonly encodedBytes: number;
  readonly pixels: number;
}

interface NegativeImageEntry {
  readonly reason: MobileImageOutput["reason"];
  readonly error: string;
  readonly bytes: number | null;
}

const imageLru = new Map<string, CachedImageEntry>();
const negativeCache = new Map<string, NegativeImageEntry>();
const inflightRequests = new Map<string, { generation: number; promise: Promise<MobileImageOutput> }>();
const agentImageGeneration = new Map<string, number>();

let nextGlobalImageGen = 1;
let totalCachedEncodedBytes = 0;
let totalCachedPixels = 0;
let activeClientImageFetches = 0;
const clientImageQueue: Array<() => void> = [];

function getAgentImageGen(agentId: string): number {
  let gen = agentImageGeneration.get(agentId);
  if (gen === undefined) {
    gen = nextGlobalImageGen++;
    agentImageGeneration.set(agentId, gen);
  }
  return gen;
}

export function cancelAgentImageRequests(agentId: string): void {
  agentImageGeneration.set(agentId, nextGlobalImageGen++);
  for (const [key, entry] of [...imageLru.entries()]) {
    if (entry.agentId === agentId) {
      imageLru.delete(key);
      totalCachedEncodedBytes -= entry.encodedBytes;
      totalCachedPixels -= entry.pixels;
    }
  }
  for (const key of [...inflightRequests.keys()]) {
    if (key.startsWith(`${agentId}|`)) {
      inflightRequests.delete(key);
    }
  }
  for (const key of [...negativeCache.keys()]) {
    if (key.startsWith(`${agentId}|`)) {
      negativeCache.delete(key);
    }
  }
}

function makeImageCacheKey(
  agentId: string,
  candidateKey: string,
  image: MobileSentImageRef,
  mode: MobileImageMode,
): string {
  return `${agentId}|${candidateKey}|${image.key}|${mode}`;
}

function evictImageLruToBudget(incomingEncoded: number, incomingPixels: number): void {
  while (
    imageLru.size > 0 &&
    (imageLru.size >= MOBILE_IMAGE_MAX_CACHE_ENTRIES ||
      totalCachedEncodedBytes + incomingEncoded > MOBILE_IMAGE_MAX_ENCODED_BYTES ||
      totalCachedPixels + incomingPixels > MOBILE_IMAGE_MAX_DECODED_PIXELS)
  ) {
    const oldestKey = imageLru.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = imageLru.get(oldestKey)!;
    imageLru.delete(oldestKey);
    totalCachedEncodedBytes -= evicted.encodedBytes;
    totalCachedPixels -= evicted.pixels;
  }
}

function recordNegativeImage(key: string, entry: NegativeImageEntry): void {
  if (negativeCache.has(key)) negativeCache.delete(key);
  if (negativeCache.size >= MOBILE_IMAGE_MAX_NEGATIVE_CACHE) {
    const oldest = negativeCache.keys().next().value;
    if (oldest !== undefined) negativeCache.delete(oldest);
  }
  negativeCache.set(key, entry);
}

export function getCachedMobileImage(
  agentId: string,
  candidateKey: string,
  image: MobileSentImageRef,
  mode: MobileImageMode,
):
  | { status: "hit"; dataUri: string; width: number; height: number }
  | { status: "negative"; reason: MobileImageOutput["reason"]; error: string; bytes: number | null }
  | { status: "miss" } {
  const key = makeImageCacheKey(agentId, candidateKey, image, mode);
  const hit = imageLru.get(key);
  if (hit) {
    imageLru.delete(key);
    imageLru.set(key, hit);
    return { status: "hit", dataUri: hit.dataUri, width: hit.width, height: hit.height };
  }
  const neg = negativeCache.get(key);
  if (neg) {
    return { status: "negative", reason: neg.reason, error: neg.error, bytes: neg.bytes };
  }
  return { status: "miss" };
}

async function runWithClientConcurrency<T>(task: () => Promise<T>): Promise<T> {
  if (activeClientImageFetches >= MOBILE_IMAGE_MAX_CONCURRENT) {
    await new Promise<void>((resolve) => {
      clientImageQueue.push(resolve);
    });
  }
  activeClientImageFetches += 1;
  try {
    return await task();
  } finally {
    activeClientImageFetches -= 1;
    const next = clientImageQueue.shift();
    if (next) next();
  }
}

export function fetchMobileImagePreview(
  rpc: PluginClientContext["rpc"],
  params: {
    agentId: string;
    candidateKey: string;
    messageId?: string;
    clientMessageId?: string;
    image: MobileSentImageRef;
    mode: MobileImageMode;
  },
): Promise<MobileImageOutput> {
  const key = makeImageCacheKey(params.agentId, params.candidateKey, params.image, params.mode);
  const cached = getCachedMobileImage(params.agentId, params.candidateKey, params.image, params.mode);
  if (cached.status === "hit") {
    return Promise.resolve({
      dataUri: cached.dataUri,
      mime: null,
      width: cached.width,
      height: cached.height,
      bytes: null,
      reason: "ok",
      error: null,
    });
  }
  if (cached.status === "negative") {
    return Promise.resolve({
      dataUri: null,
      mime: null,
      width: null,
      height: null,
      bytes: cached.bytes,
      reason: cached.reason,
      error: cached.error,
    });
  }

  const existing = inflightRequests.get(key);
  const startGen = getAgentImageGen(params.agentId);
  if (existing && existing.generation === startGen) {
    return existing.promise;
  }

  const promise = runWithClientConcurrency(async (): Promise<MobileImageOutput> => {
    if (getAgentImageGen(params.agentId) !== startGen) {
      return {
        dataUri: null,
        mime: null,
        width: null,
        height: null,
        bytes: null,
        reason: "error",
        error: "已取消加载",
      };
    }
    try {
      const result = await rpc(mobileImageRpc, {
        agentId: params.agentId,
        ...(params.messageId ? { messageId: params.messageId } : {}),
        ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
        ...(params.image.imageId ? { imageId: params.image.imageId } : {}),
        imageIndex: params.image.imageIndex,
        mode: params.mode,
      });

      if (getAgentImageGen(params.agentId) !== startGen) {
        return {
          dataUri: null,
          mime: null,
          width: null,
          height: null,
          bytes: null,
          reason: "error",
          error: "已取消加载",
        };
      }

      if (result.reason === "ok" && result.dataUri && result.width && result.height) {
        const encodedBytes = result.dataUri.length;
        const pixels = result.width * result.height;
        // Only cache thumbs inside the shared LRU; full-screen modal URIs are held transiently by the modal and freed on close.
        if (
          params.mode === "thumb" &&
          encodedBytes <= MOBILE_IMAGE_MAX_ENCODED_BYTES &&
          pixels <= MOBILE_IMAGE_MAX_DECODED_PIXELS
        ) {
          evictImageLruToBudget(encodedBytes, pixels);
          imageLru.set(key, {
            key,
            agentId: params.agentId,
            dataUri: result.dataUri,
            width: result.width,
            height: result.height,
            encodedBytes,
            pixels,
          });
          totalCachedEncodedBytes += encodedBytes;
          totalCachedPixels += pixels;
        }
        return result;
      }

      recordNegativeImage(key, {
        reason: result.reason,
        error: result.error ?? "图片预览不可用",
        bytes: result.bytes,
      });
      return result;
    } catch {
      const fallback: MobileImageOutput = {
        dataUri: null,
        mime: null,
        width: null,
        height: null,
        bytes: null,
        reason: "error",
        error: "图片加载失败",
      };
      if (getAgentImageGen(params.agentId) === startGen) {
        recordNegativeImage(key, {
          reason: "error",
          error: fallback.error!,
          bytes: null,
        });
      }
      return fallback;
    } finally {
      const current = inflightRequests.get(key);
      if (current && current.generation === startGen) {
        inflightRequests.delete(key);
      }
    }
  });

  inflightRequests.set(key, { generation: startGen, promise });
  return promise;
}

export function getMobileSentDebugStats(): {
  activeFeeds: number;
  cachedThumbEntries: number;
  cachedEncodedBytes: number;
  cachedPixels: number;
  negativeCacheSize: number;
  bannedKeysSize: number;
} {
  return {
    activeFeeds: agentFeeds.size,
    cachedThumbEntries: imageLru.size,
    cachedEncodedBytes: totalCachedEncodedBytes,
    cachedPixels: totalCachedPixels,
    negativeCacheSize: negativeCache.size,
    bannedKeysSize: bannedCandidateKeys.size,
  };
}

export function clearAllMobileSentState(): void {
  for (const feed of agentFeeds.values()) {
    if (feed.retryTimer !== null) clearTimeout(feed.retryTimer);
    if (feed.debounceTimer !== null) clearTimeout(feed.debounceTimer);
    feed.unsubscribe?.();
    feed.generation += 1;
  }
  agentFeeds.clear();
  globalOccupiedMsgIds.clear();
  globalOccupiedClientIds.clear();
  bannedCandidateKeys.clear();
  topologyListeners.clear();
  recordListeners.clear();
  imageLru.clear();
  negativeCache.clear();
  inflightRequests.clear();
  agentImageGeneration.clear();
  totalCachedEncodedBytes = 0;
  totalCachedPixels = 0;
  lastPublishedTopology = "";
}
