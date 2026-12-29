import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { readImageFileRpc, scanWorkspaceImagesRpc, type ImageItem } from "../shared/images";
import {
  CHAT_IMAGE_VIEWER_DEFAULTS,
  type ChatImageViewerPreferences,
} from "../shared/settings";

export interface ActiveImagePayload {
  key: string;
  uri: string;
  rawSrc: string;
  filePath: string | null;
  cwd: string;
  label: string;
  kind: "file" | "remote" | "data";
  agentId: string | null;
  nonce: number;
}

export interface CachedBitmapMeta {
  uri: string;
  width: number | null;
  height: number | null;
  bytes: number | null;
}

type SplitListener = (workspaceId: string, selection: ActiveImagePayload) => void;
type ThemeListener = (theme: PluginTheme) => void;
type PreferencesListener = (prefs: ChatImageViewerPreferences) => void;

const splitSelectionByWorkspace = new Map<string, ActiveImagePayload>();
const lastFocusedAgentByWorkspace = new Map<string, string>();
const workspaceImagesCache = new Map<string, ImageItem[]>();
const bitmapCacheByPath = new Map<string, CachedBitmapMeta>();
const splitListeners = new Set<SplitListener>();
const themeListeners = new Set<ThemeListener>();
const preferencesListeners = new Set<PreferencesListener>();

export const MAX_BITMAP_CACHE_ENTRIES = 200;
export const MAX_BITMAP_CACHE_BYTES = 256 * 1024 * 1024;

let totalBitmapCacheBytes = 0;
let runtimeEpoch = 0;

function estimateBitmapBytes(meta: CachedBitmapMeta): number {
  const uriBytes = meta.uri.length;
  if (typeof meta.bytes === "number" && Number.isFinite(meta.bytes) && meta.bytes > 0) {
    return Math.max(meta.bytes, uriBytes);
  }
  return uriBytes;
}

let currentTheme: PluginTheme | null = null;
let currentPreferences: ChatImageViewerPreferences = { ...CHAT_IMAGE_VIEWER_DEFAULTS };
let lastRenderedWorkspaceId: string | null = null;
let boundClient: PluginClientContext | null = null;
let nextNonce = 1;

export function keyForImageItem(item: ImageItem): string {
  return `${item.agentId}::${item.kind}::${item.filePath ?? item.src}`;
}

export function bindPluginClient(client: PluginClientContext | null): void {
  boundClient = client;
}

export function createSelectionNonce(): number {
  nextNonce += 1;
  return nextNonce;
}

export function setCurrentTheme(theme: PluginTheme): void {
  currentTheme = theme;
  for (const listener of themeListeners) {
    listener(theme);
  }
}

export function getCurrentTheme(): PluginTheme | null {
  return currentTheme;
}

export function subscribeTheme(listener: ThemeListener): () => void {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

export function setCurrentPreferences(prefs: ChatImageViewerPreferences): void {
  currentPreferences = prefs;
  for (const listener of preferencesListeners) {
    listener(prefs);
  }
}

export function getCurrentPreferences(): ChatImageViewerPreferences {
  return currentPreferences;
}

export function subscribePreferences(listener: PreferencesListener): () => void {
  preferencesListeners.add(listener);
  return () => {
    preferencesListeners.delete(listener);
  };
}

export function markWorkspaceActive(workspaceId: string): void {
  lastRenderedWorkspaceId = workspaceId;
}

export function recordFocusedAgent(workspaceId: string, agentId: string): void {
  lastFocusedAgentByWorkspace.set(workspaceId, agentId);
}

export function getRecordedAgent(workspaceId: string): string | null {
  return lastFocusedAgentByWorkspace.get(workspaceId) ?? null;
}

export function syncFocusedAgentFromLayout(client: PluginClientContext, workspaceId: string): string | null {
  try {
    const state = client.workspaceLayout(workspaceId).get();
    const focused = state.tabs.find((tab) => tab.id === state.focusedTabId);
    if (focused?.panelId === "paseo/agent" && typeof focused.params.agentId === "string") {
      recordFocusedAgent(workspaceId, focused.params.agentId);
      return focused.params.agentId;
    }
    const existing = getRecordedAgent(workspaceId);
    if (existing && state.tabs.some((tab) => tab.panelId === "paseo/agent" && tab.params.agentId === existing)) {
      return existing;
    }
    const anyAgentTab = state.tabs.find(
      (tab) => tab.panelId === "paseo/agent" && typeof tab.params.agentId === "string",
    );
    if (anyAgentTab && typeof anyAgentTab.params.agentId === "string") {
      recordFocusedAgent(workspaceId, anyAgentTab.params.agentId);
      return anyAgentTab.params.agentId;
    }
  } catch {
    // Ignore unavailable workspace layout during initialization.
  }
  return getRecordedAgent(workspaceId);
}

export function setWorkspaceImagesCache(workspaceId: string, images: ImageItem[]): void {
  workspaceImagesCache.set(workspaceId, images);
}

export function getWorkspaceImagesCache(workspaceId: string): ImageItem[] {
  return workspaceImagesCache.get(workspaceId) ?? [];
}

export function getCachedBitmap(pathKey: string): CachedBitmapMeta | null {
  const cached = bitmapCacheByPath.get(pathKey);
  if (!cached) return null;
  // Refresh LRU recency on hit.
  bitmapCacheByPath.delete(pathKey);
  bitmapCacheByPath.set(pathKey, cached);
  return cached;
}

export function setCachedBitmap(pathKey: string, meta: CachedBitmapMeta): void {
  const prev = bitmapCacheByPath.get(pathKey);
  if (prev) {
    totalBitmapCacheBytes = Math.max(0, totalBitmapCacheBytes - estimateBitmapBytes(prev));
    bitmapCacheByPath.delete(pathKey);
  }
  bitmapCacheByPath.set(pathKey, meta);
  totalBitmapCacheBytes += estimateBitmapBytes(meta);

  while (
    bitmapCacheByPath.size > 1 &&
    (bitmapCacheByPath.size > MAX_BITMAP_CACHE_ENTRIES ||
      totalBitmapCacheBytes > MAX_BITMAP_CACHE_BYTES)
  ) {
    const oldestKey = bitmapCacheByPath.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = bitmapCacheByPath.get(oldestKey);
    bitmapCacheByPath.delete(oldestKey);
    if (oldest) {
      totalBitmapCacheBytes = Math.max(0, totalBitmapCacheBytes - estimateBitmapBytes(oldest));
    }
  }
}

export function clearBitmapCache(): void {
  bitmapCacheByPath.clear();
  totalBitmapCacheBytes = 0;
}

export function clearRuntimeCaches(): void {
  runtimeEpoch += 1;
  clearBitmapCache();
  workspaceImagesCache.clear();
  splitSelectionByWorkspace.clear();
  lastFocusedAgentByWorkspace.clear();
  lastRenderedWorkspaceId = null;
}

export function getBitmapCacheStats(): { entries: number; estimatedBytes: number } {
  return {
    entries: bitmapCacheByPath.size,
    estimatedBytes: totalBitmapCacheBytes,
  };
}

export async function fetchWorkspaceImages(workspaceId: string): Promise<ImageItem[]> {
  if (!boundClient) return getWorkspaceImagesCache(workspaceId);
  const epoch = runtimeEpoch;
  const res = await boundClient.rpc(scanWorkspaceImagesRpc, { workspaceId });
  if (epoch !== runtimeEpoch) return res.images;
  setWorkspaceImagesCache(workspaceId, res.images);
  return res.images;
}

export async function resolveImageBitmap(item: Pick<ImageItem, "kind" | "src" | "filePath" | "cwd">): Promise<CachedBitmapMeta> {
  if (item.kind !== "file" || /^data:image\/|^https?:\/\/|^blob:/i.test(item.src)) {
    return { uri: item.src, width: null, height: null, bytes: null };
  }
  const pathToRead = item.filePath ?? item.src;
  const cached = getCachedBitmap(pathToRead);
  if (cached) return cached;
  if (!boundClient) {
    throw new Error("插件客户端未就绪");
  }
  const epoch = runtimeEpoch;
  const res = await boundClient.rpc(readImageFileRpc, { path: pathToRead, cwd: item.cwd });
  const meta: CachedBitmapMeta = {
    uri: res.dataUri,
    width: res.width,
    height: res.height,
    bytes: res.bytes,
  };
  if (epoch === runtimeEpoch) {
    setCachedBitmap(pathToRead, meta);
  }
  return meta;
}

export function setSplitSelection(workspaceId: string, payload: ActiveImagePayload): void {
  splitSelectionByWorkspace.set(workspaceId, payload);
  for (const listener of splitListeners) {
    listener(workspaceId, payload);
  }
}

export function getSplitSelection(workspaceId: string): ActiveImagePayload | null {
  return splitSelectionByWorkspace.get(workspaceId) ?? null;
}

export function subscribeSplitSelection(listener: SplitListener): () => void {
  splitListeners.add(listener);
  return () => {
    splitListeners.delete(listener);
  };
}

export function resolveTargetWorkspaceId(
  client: PluginClientContext,
  knownWorkspaceIds: Iterable<string>,
  agentIdHint?: string | null,
): string | null {
  const candidates = new Set<string>(knownWorkspaceIds);
  if (agentIdHint) {
    let tabFallback: string | null = null;
    for (const id of candidates) {
      try {
        const layout = client.workspaceLayout(id).get();
        const focused = layout.tabs.find((tab) => tab.id === layout.focusedTabId);
        if (focused?.panelId === "paseo/agent" && focused.params.agentId === agentIdHint) {
          return id;
        }
        if (!tabFallback && layout.tabs.some((tab) => tab.panelId === "paseo/agent" && tab.params.agentId === agentIdHint)) {
          tabFallback = id;
        }
      } catch {
        // Ignore unavailable workspace.
      }
    }
    if (tabFallback) return tabFallback;
  }

  if (lastRenderedWorkspaceId && candidates.has(lastRenderedWorkspaceId)) {
    try {
      const layout = client.workspaceLayout(lastRenderedWorkspaceId).get();
      if (layout.tabs.length > 0 || layout.focusedPaneId !== null) {
        return lastRenderedWorkspaceId;
      }
    } catch {
      // Ignore unavailable workspace and fall back to scanning candidates.
    }
  }

  for (const id of candidates) {
    try {
      const layout = client.workspaceLayout(id).get();
      if (layout.focusedPaneId !== null || layout.tabs.length > 0) {
        return id;
      }
    } catch {
      // Ignore unavailable workspace.
    }
  }

  return lastRenderedWorkspaceId;
}

export function openImageInSplitPane(
  client: PluginClientContext,
  workspaceId: string,
  input: Omit<ActiveImagePayload, "nonce">,
): void {
  const nonce = createSelectionNonce();
  const payload: ActiveImagePayload = { ...input, nonce };
  setSplitSelection(workspaceId, payload);
  client.workspaceLayout(workspaceId).open(
    {
      panelId: "viewer",
    },
    { placement: { type: "beside" } },
  );
}
