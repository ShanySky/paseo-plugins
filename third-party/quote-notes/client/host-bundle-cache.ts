export interface HostBundleEntry {
  readonly url: string;
  readonly source: string;
  readonly chunks: readonly string[];
}

const DEFAULT_IDLE_EVICT_MS = 15_000;

interface CacheBucket {
  readonly entries: Map<string, Promise<HostBundleEntry | null>>;
  readonly chunksBySource: Map<string, readonly string[]>;
  evictTimer: ReturnType<typeof setTimeout> | null;
}

const bucketsByDocument = new WeakMap<object, WeakMap<Function, CacheBucket>>();
const activeBuckets = new Set<CacheBucket>();

function getOrCreateBucket(): CacheBucket {
  const docKey: object = typeof document === "object" && document !== null ? document : globalThis;
  const fetchFn: Function = globalThis.fetch;
  let byFetch = bucketsByDocument.get(docKey);
  if (!byFetch) {
    byFetch = new WeakMap<Function, CacheBucket>();
    bucketsByDocument.set(docKey, byFetch);
  }
  let bucket = byFetch.get(fetchFn);
  if (!bucket) {
    bucket = {
      entries: new Map(),
      chunksBySource: new Map(),
      evictTimer: null,
    };
    byFetch.set(fetchFn, bucket);
  }
  return bucket;
}

function scheduleBucketEviction(bucket: CacheBucket, delayMs = DEFAULT_IDLE_EVICT_MS): void {
  if (bucket.evictTimer !== null) {
    clearTimeout(bucket.evictTimer);
    bucket.evictTimer = null;
  }
  activeBuckets.add(bucket);
  const timer = setTimeout(() => {
    bucket.evictTimer = null;
    bucket.entries.clear();
    bucket.chunksBySource.clear();
    activeBuckets.delete(bucket);
  }, delayMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
  bucket.evictTimer = timer;
}

export function splitHostBundleChunks(source: string): readonly string[] {
  const bucket = getOrCreateBucket();
  const cached = bucket.chunksBySource.get(source);
  if (cached) {
    scheduleBucketEviction(bucket);
    return cached;
  }
  const chunks = source.split(/(?=__d\(function\()/);
  if (bucket.entries.size > 0) {
    bucket.chunksBySource.set(source, chunks);
    scheduleBucketEviction(bucket);
  }
  return chunks;
}

export function getSameOriginHostScriptUrls(): string[] {
  const base = new URL(window.location.href);
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const script of Array.from(document.scripts)) {
    if (!script.src) continue;
    const url = new URL(script.src, base);
    if (url.protocol !== base.protocol || url.host !== base.host) continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    urls.push(url.href);
  }
  return urls;
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal, abortMessage: string): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error(abortMessage));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error(abortMessage));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new Error(abortMessage));
        } else {
          resolve(value);
        }
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new Error(abortMessage));
        } else {
          reject(error);
        }
      },
    );
  });
}

export async function loadHostBundle(
  url: string,
  signal: AbortSignal,
  abortMessage = "引用插件已关闭。",
): Promise<HostBundleEntry | null> {
  if (signal.aborted) {
    throw new Error(abortMessage);
  }
  const bucket = getOrCreateBucket();
  let pending = bucket.entries.get(url);
  if (!pending) {
    const fetchFn = globalThis.fetch;
    pending = (async (): Promise<HostBundleEntry | null> => {
      const response = await fetchFn(url);
      if (!response.ok) {
        if (bucket.entries.get(url) === pending) {
          bucket.entries.delete(url);
        }
        return null;
      }
      const source = await response.text();
      const chunks = source.split(/(?=__d\(function\()/);
      const entry: HostBundleEntry = { url, source, chunks };
      if (bucket.entries.get(url) === pending) {
        bucket.chunksBySource.set(source, chunks);
        scheduleBucketEviction(bucket);
      }
      return entry;
    })().catch((error) => {
      if (bucket.entries.get(url) === pending) {
        bucket.entries.delete(url);
      }
      throw error;
    });
    bucket.entries.set(url, pending);
    scheduleBucketEviction(bucket);
  } else {
    scheduleBucketEviction(bucket);
  }

  return raceWithSignal(pending, signal, abortMessage);
}

export function clearHostBundleCache(): void {
  for (const bucket of activeBuckets) {
    if (bucket.evictTimer !== null) {
      clearTimeout(bucket.evictTimer);
      bucket.evictTimer = null;
    }
    bucket.entries.clear();
    bucket.chunksBySource.clear();
  }
  activeBuckets.clear();
}
