import { useSyncExternalStore } from "react";
import { readHostAppSettings } from "./host-settings";

export const DEFAULT_HOST_CONTENT_FONT_SIZE = 15;
export const DEFAULT_HOST_CODE_FONT_SIZE = 12;

const MIN_HOST_FONT_SIZE = 9;
const MAX_HOST_FONT_SIZE = 32;

export interface HostFontSizes {
  readonly contentFontSize: number;
  readonly codeFontSize: number;
}

export interface PartialHostFontSizes {
  readonly contentFontSize?: number;
  readonly codeFontSize?: number;
}

function clampPositiveFontSize(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.min(MAX_HOST_FONT_SIZE, Math.max(MIN_HOST_FONT_SIZE, value));
}

/**
 * Extracts runtime font sizes exposed on Paseo's `PluginTheme` (Paseo >= 0.22
 * passes `theme.fontSize.{content, code, ...}` on desktop, web, iOS, and Android).
 */
export function readThemeFontSizes(theme: unknown): PartialHostFontSizes {
  if (!theme || typeof theme !== "object") return {};
  const fontSize = (theme as { fontSize?: unknown }).fontSize;
  if (!fontSize || typeof fontSize !== "object") return {};
  const record = fontSize as { content?: unknown; code?: unknown };
  const contentFontSize = clampPositiveFontSize(record.content);
  const codeFontSize = clampPositiveFontSize(record.code);
  return {
    ...(contentFontSize !== undefined ? { contentFontSize } : {}),
    ...(codeFontSize !== undefined ? { codeFontSize } : {}),
  };
}

/**
 * Paseo's Content and Code sizes, from Settings → Appearance → Fonts.
 *
 * Older hosts did not pass `theme.fontSize`, so web/desktop falls back to
 * reading `@paseo:app-settings` in localStorage and observing `<head>` theme
 * stylesheet rewrites. Newer Paseo hosts pass `theme.fontSize` directly on
 * every platform, including iOS and Android.
 */
function readStorageFontSizes(): HostFontSizes {
  const settings = readHostAppSettings();
  return {
    contentFontSize: clampPositiveFontSize(settings.contentFontSize) ?? DEFAULT_HOST_CONTENT_FONT_SIZE,
    codeFontSize: clampPositiveFontSize(settings.codeFontSize) ?? DEFAULT_HOST_CODE_FONT_SIZE,
  };
}

let storageFontSizes: HostFontSizes = readStorageFontSizes();
const listeners = new Set<() => void>();
let stopWatching: (() => void) | undefined;

function refresh(): void {
  const next = readStorageFontSizes();
  if (
    next.contentFontSize === storageFontSizes.contentFontSize &&
    next.codeFontSize === storageFontSizes.codeFontSize
  ) {
    return;
  }
  storageFontSizes = next;
  for (const listener of listeners) listener();
}

function watchHost(): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const observer = new MutationObserver(refresh);
  observer.observe(document.head, { childList: true, characterData: true, subtree: true });
  // Another Paseo window changing the setting.
  globalThis.addEventListener?.("storage", refresh);
  return () => {
    observer.disconnect();
    globalThis.removeEventListener?.("storage", refresh);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stopWatching) {
    stopWatching = watchHost();
    refresh();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stopWatching?.();
    stopWatching = undefined;
  };
}

function useStorageHostFontSizes(): HostFontSizes {
  return useSyncExternalStore(
    subscribe,
    () => storageFontSizes,
    () => storageFontSizes,
  );
}

export function useHostCodeFontSize(theme?: unknown): number {
  const storage = useStorageHostFontSizes();
  return readThemeFontSizes(theme).codeFontSize ?? storage.codeFontSize;
}

export function useHostFontSizes(theme?: unknown): HostFontSizes {
  const storage = useStorageHostFontSizes();
  const fromTheme = readThemeFontSizes(theme);
  return {
    contentFontSize: fromTheme.contentFontSize ?? storage.contentFontSize,
    codeFontSize: fromTheme.codeFontSize ?? storage.codeFontSize,
  };
}
