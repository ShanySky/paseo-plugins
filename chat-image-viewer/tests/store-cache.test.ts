import assert from "node:assert/strict";
import test from "node:test";
import {
  clearBitmapCache,
  clearRuntimeCaches,
  getBitmapCacheStats,
  getCachedBitmap,
  getWorkspaceImagesCache,
  MAX_BITMAP_CACHE_BYTES,
  MAX_BITMAP_CACHE_ENTRIES,
  setCachedBitmap,
  setWorkspaceImagesCache,
} from "../client/store";

test("bitmap cache evicts least recently used entry when exceeding max entries", () => {
  clearBitmapCache();
  for (let i = 0; i < MAX_BITMAP_CACHE_ENTRIES; i += 1) {
    setCachedBitmap(`/img-${i}.png`, {
      uri: `data:image/png;base64,img-${i}`,
      width: 100,
      height: 100,
      bytes: 128,
    });
  }
  // Touch /img-0.png so /img-1.png becomes the oldest entry.
  assert.ok(getCachedBitmap("/img-0.png"));

  setCachedBitmap("/img-new.png", {
    uri: "data:image/png;base64,new",
    width: 100,
    height: 100,
    bytes: 128,
  });

  assert.equal(getBitmapCacheStats().entries, MAX_BITMAP_CACHE_ENTRIES);
  assert.ok(getCachedBitmap("/img-0.png"));
  assert.equal(getCachedBitmap("/img-1.png"), null);
  assert.ok(getCachedBitmap("/img-new.png"));
  clearBitmapCache();
});

test("bitmap cache evicts oldest entries when exceeding byte budget and resets on clear", () => {
  clearBitmapCache();
  const chunkBytes = Math.floor(MAX_BITMAP_CACHE_BYTES / 2) + 1024;
  setCachedBitmap("/big-1.png", {
    uri: "data:image/png;base64,a",
    width: 1000,
    height: 1000,
    bytes: chunkBytes,
  });
  setCachedBitmap("/big-2.png", {
    uri: "data:image/png;base64,b",
    width: 1000,
    height: 1000,
    bytes: chunkBytes,
  });

  // Adding big-2 exceeds MAX_BITMAP_CACHE_BYTES, so big-1 must be evicted while big-2 stays.
  assert.equal(getCachedBitmap("/big-1.png"), null);
  assert.ok(getCachedBitmap("/big-2.png"));
  assert.equal(getBitmapCacheStats().entries, 1);

  setWorkspaceImagesCache("wks-test", [
    {
      id: "img-1",
      kind: "file",
      src: "/big-2.png",
      filePath: "/big-2.png",
      cwd: "/tmp",
      label: "big-2.png",
      agentId: "agent-1",
      agentTitle: "Agent 1",
      source: "assistant",
      timestamp: "2026-12-29T00:00:00.000Z",
    },
  ]);
  clearRuntimeCaches();
  assert.equal(getBitmapCacheStats().entries, 0);
  assert.equal(getBitmapCacheStats().estimatedBytes, 0);
  assert.equal(getWorkspaceImagesCache("wks-test").length, 0);
});

test("bitmap cache updates byte accounting on overwrite and retains single oversized entry", () => {
  clearBitmapCache();
  setCachedBitmap("/same.png", {
    uri: "data:image/png;base64,small",
    width: 10,
    height: 10,
    bytes: 1000,
  });
  assert.equal(getBitmapCacheStats().estimatedBytes, 1000);

  setCachedBitmap("/same.png", {
    uri: "data:image/png;base64,larger",
    width: 20,
    height: 20,
    bytes: 2500,
  });
  assert.equal(getBitmapCacheStats().entries, 1);
  assert.equal(getBitmapCacheStats().estimatedBytes, 2500);

  const oversized = MAX_BITMAP_CACHE_BYTES + 4096;
  setCachedBitmap("/huge.png", {
    uri: "data:image/png;base64,huge",
    width: 4000,
    height: 4000,
    bytes: oversized,
  });
  assert.equal(getCachedBitmap("/same.png"), null);
  assert.ok(getCachedBitmap("/huge.png"));
  assert.equal(getBitmapCacheStats().entries, 1);
  assert.equal(getBitmapCacheStats().estimatedBytes, oversized);
  clearBitmapCache();
});
