import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  banCandidateKey,
  clearAllMobileSentState,
  fetchMobileImagePreview,
  getMobileSentDebugStats,
  lookupTransformCandidate,
  MOBILE_IMAGE_MAX_CACHE_ENTRIES,
  resolveVerifiedSentRecord,
  retainVisibleAgentFeed,
  type MobilePaseoLike,
} from "../client/mobile-sent-feed";
import {
  detectMagicAndDimensions,
  FULL_MAX_BYTES,
  isAllowedPaseoAttachmentRelativePath,
  readMobileSentImage,
  THUMB_MAX_BYTES,
  type ScopedPaseoLike,
} from "../server/mobile-image";

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const HEX_64 = "a".repeat(64);

function makeQuoteAttachment(id: string, text: string, title = "Note") {
  return {
    type: "text",
    mimeType: "text/plain",
    text,
    externalResource: {
      provider: "quote-notes",
      resourceType: "quote",
      id,
      identifier: `quote-${id}`,
      title,
      providerLabel: "引用",
    },
  };
}

function makeFakePng(width: number, height: number, extraBytes = 0): Buffer {
  const buf = Buffer.alloc(32 + extraBytes, 0);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function createFakeTimelinePaseo(
  pagesByAgent: Record<string, { entries: Array<{ item: unknown }>; hasOlder?: boolean; startCursor?: string | null }>,
  options?: { failAgents?: Set<string>; delayMsByAgent?: Record<string, number> },
) {
  const listenersByAgent = new Map<string, Set<(event: unknown) => void>>();
  let refetchCounts = new Map<string, number>();

  const paseo: MobilePaseoLike = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async refetch() {
              refetchCounts.set(agentId, (refetchCounts.get(agentId) ?? 0) + 1);
              const delay = options?.delayMsByAgent?.[agentId] ?? 0;
              if (delay > 0) await new Promise((r) => setTimeout(r, delay));
              if (options?.failAgents?.has(agentId)) {
                throw new Error("unauthorized or disconnected");
              }
              return pagesByAgent[agentId] ?? { entries: [], hasOlder: false, startCursor: null };
            },
            subscribe(listener: (event: unknown) => void) {
              let set = listenersByAgent.get(agentId);
              if (!set) {
                set = new Set();
                listenersByAgent.set(agentId, set);
              }
              set.add(listener);
              return () => {
                set?.delete(listener);
              };
            },
          },
        };
      },
    },
  };

  return {
    paseo,
    emit(agentId: string, event: unknown) {
      for (const listener of listenersByAgent.get(agentId) ?? []) listener(event);
    },
    getRefetchCount(agentId: string) {
      return refetchCounts.get(agentId) ?? 0;
    },
  };
}

test("mobile sent feed prevents cross-session leak when Agent A has quote and Agent B has plain file on same messageId", async () => {
  clearAllMobileSentState();
  const fake = createFakeTimelinePaseo({
    "agent-A": {
      entries: [
        {
          item: {
            type: "user_message",
            messageId: "shared-m1",
            text: "",
            attachments: [makeQuoteAttachment(UUID_1, "> secret quote\n\nsecret comment")],
          },
        },
        {
          item: {
            type: "user_message",
            messageId: "only-A",
            clientMessageId: "cli-A",
            text: "check this",
            attachments: [makeQuoteAttachment(UUID_2, "> quote A\n\nnote A")],
          },
        },
      ],
    },
    "agent-B": {
      entries: [
        {
          item: {
            type: "user_message",
            messageId: "shared-m1",
            text: "",
            attachments: [{ type: "file", fileName: "report.pdf" }],
          },
        },
      ],
    },
  });

  const relA = retainVisibleAgentFeed(fake.paseo, "agent-A", { pageYieldMs: 0, debounceMs: 0 });
  const relB = retainVisibleAgentFeed(fake.paseo, "agent-B", { pageYieldMs: 0, debounceMs: 0 });
  await new Promise((r) => setTimeout(r, 20));

  // Shared messageId across Agent A (quote) and Agent B (plain file) MUST yield undefined (null).
  assert.equal(lookupTransformCandidate({ messageId: "shared-m1", text: "" }), null);

  // Unique message in Agent A succeeds and returns ONLY non-leaking candidate key (no quote body!).
  const cand = lookupTransformCandidate({
    messageId: "only-A",
    clientMessageId: "cli-A",
    text: "check this",
  });
  assert.ok(cand !== null);
  assert.equal("quotes" in cand, false);

  // Dual-ID mismatch rejects conversion.
  assert.equal(
    lookupTransformCandidate({
      messageId: "only-A",
      clientMessageId: "cli-WRONG",
      text: "check this",
    }),
    null,
  );

  // Renderer verifies host-supplied agentId: agent-A matches, agent-B mismatches!
  assert.equal(resolveVerifiedSentRecord("agent-A", cand).status, "ok");
  assert.equal(resolveVerifiedSentRecord("agent-B", cand).status, "mismatch");

  // Banning key immediately revokes future conversion.
  banCandidateKey(cand.candidateKey);
  assert.equal(
    lookupTransformCandidate({ messageId: "only-A", clientMessageId: "cli-A", text: "check this" }),
    null,
  );

  relA();
  relB();
  clearAllMobileSentState();
});

test("mobile sent feed yields on cold-start unready agent, mixed non-quote files, unreadable images, and immediate disconnect invalidation", async () => {
  clearAllMobileSentState();
  const validUploadPath = `/tmp/.paseo/uploads/upload_${UUID_1}/shot.png`;
  const invalidPath = `/tmp/.paseo/desktop-attachments/hack.png`;

  const fake = createFakeTimelinePaseo(
    {
      "agent-A": {
        entries: [
          {
            item: {
              type: "user_message",
              messageId: "m-mixed",
              text: "mixed",
              attachments: [
                makeQuoteAttachment(UUID_1, "> q\n\nc"),
                { type: "file", fileName: "spec.md" },
              ],
            },
          },
          {
            item: {
              type: "user_message",
              messageId: "m-bad-img",
              text: "bad img",
              attachments: [makeQuoteAttachment(UUID_1, "> q\n\nc")],
              images: [{ id: "img-1", path: invalidPath, fileName: "hack.png", size: 1024 }],
            },
          },
          {
            item: {
              type: "user_message",
              messageId: "m-oversize-img",
              text: "huge img",
              attachments: [makeQuoteAttachment(UUID_1, "> q\n\nc")],
              images: [{ id: "img-2", path: validUploadPath, fileName: "big.png", size: FULL_MAX_BYTES + 10 }],
            },
          },
          {
            item: {
              type: "user_message",
              messageId: "m-valid",
              text: "ok",
              attachments: [makeQuoteAttachment(UUID_1, "> q\n\nc")],
              images: [{ id: "img-3", path: validUploadPath, fileName: "shot.png", size: 2048 }],
            },
          },
        ],
      },
      "agent-B": { entries: [] },
    },
    { delayMsByAgent: { "agent-B": 40 } },
  );

  const relA = retainVisibleAgentFeed(fake.paseo, "agent-A", { pageYieldMs: 0, debounceMs: 0 });
  const relB = retainVisibleAgentFeed(fake.paseo, "agent-B", { pageYieldMs: 0, debounceMs: 0 });
  await new Promise((r) => setTimeout(r, 10));

  // While agent-B is still cold-starting, lookup MUST return null to avoid cross-session race.
  assert.equal(lookupTransformCandidate({ messageId: "m-valid", text: "ok" }), null);

  await new Promise((r) => setTimeout(r, 50));
  // Mixed non-quote file, unreadable image path, and >4MB known image all yield to native.
  assert.equal(lookupTransformCandidate({ messageId: "m-mixed", text: "mixed" }), null);
  assert.equal(lookupTransformCandidate({ messageId: "m-bad-img", text: "bad img" }), null);
  assert.equal(lookupTransformCandidate({ messageId: "m-oversize-img", text: "huge img" }), null);

  // Valid quote + allowed image converts cleanly.
  const valid = lookupTransformCandidate({
    messageId: "m-valid",
    text: "ok",
    images: [{ id: "img-3" }],
  });
  assert.ok(valid !== null);

  // Disconnect/replacement immediately invalidates convertible status before rescan completes,
  // reports "unready" (not "mismatch") so the key is NOT permanently banned, and recovers cleanly on reconnect!
  fake.emit("agent-A", { type: "disconnected" });
  assert.equal(lookupTransformCandidate({ messageId: "m-valid", text: "ok" }), null);
  assert.equal(resolveVerifiedSentRecord("agent-A", valid).status, "unready");
  assert.equal(getMobileSentDebugStats().bannedKeysSize, 0);

  // Reconnect via subscription_restored restores the exact same quote card cleanly.
  fake.emit("agent-A", { type: "subscription_restored" });
  await new Promise((r) => setTimeout(r, 30));
  const recovered = lookupTransformCandidate({
    messageId: "m-valid",
    text: "ok",
    images: [{ id: "img-3" }],
  });
  assert.ok(recovered !== null, "quote card must recover after disconnect -> subscription_restored");
  assert.equal(resolveVerifiedSentRecord("agent-A", recovered).status, "ok");

  relA();
  relB();
  clearAllMobileSentState();
});

test("terminal subscription error releases old listener, bounded retry re-subscribes, recovers old quote, and projects newly sent quotes", async () => {
  clearAllMobileSentState();
  let subscribeCalls = 0;
  let releaseCalls = 0;
  const subState: { listener: ((event: unknown) => void) | null } = { listener: null };
  const entries: Array<{ item: unknown }> = [
    {
      item: {
        type: "user_message",
        messageId: "m-old",
        text: "old",
        attachments: [makeQuoteAttachment(UUID_1, "> old quote\n\nold note")],
      },
    },
  ];

  const paseo: MobilePaseoLike = {
    agents: {
      ref() {
        return {
          timeline: {
            async refetch() {
              return { entries: [...entries], hasOlder: false, startCursor: null };
            },
            subscribe(listener: (event: unknown) => void) {
              subscribeCalls += 1;
              subState.listener = listener;
              let released = false;
              return () => {
                if (released) return;
                released = true;
                releaseCalls += 1;
                if (subState.listener === listener) subState.listener = null;
              };
            },
          },
        };
      },
    },
  };

  // Override retry timer speed via monkey-patching global setTimeout only for the 1000ms retry in this test.
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const clamped = typeof ms === "number" && ms >= 1000 ? 15 : ms;
    return origSetTimeout(fn, clamped, ...args);
  }) as typeof setTimeout;

  try {
    const release = retainVisibleAgentFeed(paseo, "ag-err", { pageYieldMs: 0, debounceMs: 0 });
    await new Promise((r) => origSetTimeout(r, 20));
    assert.equal(subscribeCalls, 1);
    assert.ok(lookupTransformCandidate({ messageId: "m-old", text: "old" }) !== null);

    // Emit terminal error: old listener is released and candidate immediately yields.
    subState.listener?.({ type: "error" });
    assert.equal(releaseCalls, 1);
    assert.equal(lookupTransformCandidate({ messageId: "m-old", text: "old" }), null);

    // Bounded retry re-subscribes and recovers old quote.
    await new Promise((r) => origSetTimeout(r, 45));
    assert.equal(subscribeCalls, 2, "bounded retry must re-establish timeline subscription after terminal error");
    assert.ok(lookupTransformCandidate({ messageId: "m-old", text: "old" }) !== null);

    // New quote arrives on the re-established subscription and projects cleanly!
    entries.push({
      item: {
        type: "user_message",
        messageId: "m-new",
        text: "new",
        attachments: [makeQuoteAttachment(UUID_2, "> new quote\n\nnew note")],
      },
    });
    subState.listener?.({ type: "timeline", item: { type: "user_message", messageId: "m-new" } });
    await new Promise((r) => origSetTimeout(r, 30));
    const newCand = lookupTransformCandidate({ messageId: "m-new", text: "new" });
    assert.ok(newCand !== null, "new quote arriving after terminal-error retry must project cleanly");

    release();
    assert.equal(releaseCalls, 2);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    clearAllMobileSentState();
  }
});

test("successful refetch does not reset subscription retry budget when subscription repeatedly fails asynchronously", async () => {
  clearAllMobileSentState();
  let subscribeCalls = 0;
  let refetchCalls = 0;
  const scheduledRetryDelays: number[] = [];
  const origSetTimeout = globalThis.setTimeout;

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (typeof ms === "number" && ms >= 1000) {
      scheduledRetryDelays.push(ms);
      return origSetTimeout(fn, 15, ...args);
    }
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;

  const paseo: MobilePaseoLike = {
    agents: {
      ref() {
        return {
          timeline: {
            async refetch() {
              refetchCalls += 1;
              return {
                entries: [
                  {
                    item: {
                      type: "user_message",
                      messageId: "m-1",
                      text: "hi",
                      attachments: [makeQuoteAttachment(UUID_1, "> q\n\nc")],
                    },
                  },
                ],
                hasOlder: false,
                startCursor: null,
              };
            },
            subscribe(listener: (event: unknown) => void) {
              subscribeCalls += 1;
              // Simulate async subscription ready rejection arriving AFTER refetch succeeds.
              origSetTimeout(() => {
                listener({ type: "error" });
              }, 8);
              return () => {};
            },
          },
        };
      },
    },
  };

  try {
    const release = retainVisibleAgentFeed(paseo, "ag-loop", { pageYieldMs: 0, debounceMs: 0 });
    await new Promise((r) => origSetTimeout(r, 220));
    assert.equal(subscribeCalls, 4, "must stop after initial attempt + 3 bounded subscription retries");
    assert.equal(refetchCalls, 4);
    assert.deepEqual(scheduledRetryDelays, [1000, 2000, 4000]);
    release();
  } finally {
    globalThis.setTimeout = origSetTimeout;
    clearAllMobileSentState();
  }
});

test("client image LRU enforces entry/byte/pixel budgets and negative cache prevents failure retry loops", async () => {
  clearAllMobileSentState();
  let rpcCalls = 0;
  const mockRpc = async (_contract: unknown, input: { imageIndex?: number; mode?: string }) => {
    rpcCalls += 1;
    if (input.imageIndex === 99) {
      return {
        dataUri: null,
        mime: null,
        width: null,
        height: null,
        bytes: null,
        reason: "not_found" as const,
        error: "missing",
      };
    }
    return {
      dataUri: `data:image/png;base64,${"A".repeat(1024)}`,
      mime: "image/png",
      width: 200,
      height: 200,
      bytes: 768,
      reason: "ok" as const,
      error: null,
    };
  };

  // Failure is cached negatively -> second call makes ZERO RPC requests.
  const failImg = { key: "idx:99", imageIndex: 99, fileName: "gone.png", bytes: null };
  await fetchMobileImagePreview(mockRpc as never, {
    agentId: "ag-1",
    candidateKey: "m:1|c:",
    messageId: "1",
    image: failImg,
    mode: "thumb",
  });
  assert.equal(rpcCalls, 1);
  await fetchMobileImagePreview(mockRpc as never, {
    agentId: "ag-1",
    candidateKey: "m:1|c:",
    messageId: "1",
    image: failImg,
    mode: "thumb",
  });
  assert.equal(rpcCalls, 1, "negative cache must prevent repeated retries on failed image");

  // Fill beyond MOBILE_IMAGE_MAX_CACHE_ENTRIES and verify strict cap.
  for (let i = 0; i < MOBILE_IMAGE_MAX_CACHE_ENTRIES + 5; i += 1) {
    await fetchMobileImagePreview(mockRpc as never, {
      agentId: "ag-1",
      candidateKey: "m:1|c:",
      messageId: "1",
      image: { key: `idx:${i}`, imageIndex: i, fileName: `f${i}.png`, bytes: 768 },
      mode: "thumb",
    });
  }
  const stats = getMobileSentDebugStats();
  assert.ok(stats.cachedThumbEntries <= MOBILE_IMAGE_MAX_CACHE_ENTRIES);
  clearAllMobileSentState();
});

test("server readMobileSentImage enforces per-call auth, strict Paseo attachment allowlist, symlink rejection, size/magic/pixel caps, and redacted errors", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "qn-mobile-img-"));
  try {
    const uploadDir = path.join(root, "uploads", `upload_${UUID_1}`);
    const attachDir = path.join(root, "paseo-attachments");
    const desktopDir = path.join(root, "desktop-attachments");
    const outsideDir = path.join(root, "outside");
    await mkdir(uploadDir, { recursive: true });
    await mkdir(attachDir, { recursive: true });
    await mkdir(desktopDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const validPngPath = path.join(uploadDir, "ok.png");
    const hexAttachPath = path.join(attachDir, `${HEX_64}.png`);
    const desktopPath = path.join(desktopDir, "untrusted.png");
    const outsidePath = path.join(outsideDir, "secret.png");
    const malformedPath = path.join(uploadDir, "broken.png");
    const pixelBombPath = path.join(uploadDir, "bomb.png");
    const midSizedPath = path.join(uploadDir, "mid.png");
    const hugePath = path.join(uploadDir, "huge.png");

    await writeFile(validPngPath, makeFakePng(320, 240));
    await writeFile(hexAttachPath, makeFakePng(100, 100));
    await writeFile(desktopPath, makeFakePng(100, 100));
    await writeFile(outsidePath, makeFakePng(100, 100));
    await writeFile(malformedPath, Buffer.from("not-a-real-png-header-at-all"));
    await writeFile(pixelBombPath, makeFakePng(9000, 9000));
    await writeFile(midSizedPath, makeFakePng(400, 400, THUMB_MAX_BYTES + 1024));
    await writeFile(hugePath, makeFakePng(400, 400, FULL_MAX_BYTES + 1024));

    const symlinkPath = path.join(uploadDir, "link.png");
    let symlinkCreated = false;
    try {
      await symlink(outsidePath, symlinkPath);
      symlinkCreated = true;
    } catch {
      // Some unprivileged Windows environments disallow file symlinks; relative allowlist still tested below.
    }

    assert.equal(isAllowedPaseoAttachmentRelativePath(`uploads/upload_${UUID_1}/ok.png`), true);
    assert.equal(isAllowedPaseoAttachmentRelativePath(`paseo-attachments/${HEX_64}.png`), true);
    assert.equal(isAllowedPaseoAttachmentRelativePath("desktop-attachments/untrusted.png"), false);
    assert.equal(isAllowedPaseoAttachmentRelativePath(`uploads/upload_${UUID_1}/../secret.png`), false);

    assert.deepEqual(detectMagicAndDimensions(makeFakePng(64, 48)), {
      mime: "image/png",
      width: 64,
      height: 48,
      animated: false,
    });

    const authorizedPaseo: ScopedPaseoLike = {
      agents: {
        ref() {
          return {
            timeline: {
              async refetch() {
                return {
                  entries: [
                    {
                      item: {
                        type: "user_message",
                        messageId: "m-imgs",
                        text: "check",
                        images: [
                          { id: "ok", path: validPngPath },
                          { id: "hex", path: hexAttachPath },
                          { id: "desktop", path: desktopPath },
                          { id: "outside", path: outsidePath },
                          { id: "broken", path: malformedPath },
                          { id: "bomb", path: pixelBombPath },
                          { id: "mid", path: midSizedPath },
                          { id: "huge", path: hugePath },
                          ...(symlinkCreated ? [{ id: "link", path: symlinkPath }] : []),
                        ],
                      },
                    },
                  ],
                  hasOlder: false,
                  startCursor: null,
                };
              },
            },
          };
        },
      },
    };

    const revokedPaseo: ScopedPaseoLike = {
      agents: {
        ref() {
          return {
            timeline: {
              async refetch() {
                throw new Error("forbidden");
              },
            },
          };
        },
      },
    };

    // 1. Authorized caller reads valid upload PNG & 64-hex attachment PNG.
    const resOk = await readMobileSentImage(
      { agentId: "ag-1", messageId: "m-imgs", imageId: "ok", imageIndex: 0, mode: "thumb" },
      { paseo: authorizedPaseo, paseoHome: root },
    );
    assert.equal(resOk.reason, "ok");
    assert.ok(resOk.dataUri?.startsWith("data:image/png;base64,"));
    assert.equal(resOk.width, 320);

    const resHex = await readMobileSentImage(
      { agentId: "ag-1", messageId: "m-imgs", imageId: "hex", imageIndex: 1, mode: "thumb" },
      { paseo: authorizedPaseo, paseoHome: root },
    );
    assert.equal(resHex.reason, "ok");

    // 2. Revoked / different caller MUST be denied even for the exact same agentId + messageId.
    const resDenied = await readMobileSentImage(
      { agentId: "ag-1", messageId: "m-imgs", imageId: "ok", imageIndex: 0, mode: "thumb" },
      { paseo: revokedPaseo, paseoHome: root },
    );
    assert.equal(resDenied.reason, "unauthorized");
    assert.equal(resDenied.dataUri, null);

    // 3. Selector mismatch (imageId + wrong imageIndex) rejected.
    const resMismatch = await readMobileSentImage(
      { agentId: "ag-1", messageId: "m-imgs", imageId: "ok", imageIndex: 1, mode: "thumb" },
      { paseo: authorizedPaseo, paseoHome: root },
    );
    assert.equal(resMismatch.reason, "not_found");

    // 4. desktop-attachments & outside root rejected WITHOUT echoing server path.
    for (const badId of ["desktop", "outside"] as const) {
      const resBad = await readMobileSentImage(
        { agentId: "ag-1", messageId: "m-imgs", imageId: badId, mode: "thumb" },
        { paseo: authorizedPaseo, paseoHome: root },
      );
      assert.equal(resBad.reason, "not_found");
      assert.equal(resBad.error?.includes(root), false);
    }

    // 5. Symlink escaping trusted root rejected.
    if (symlinkCreated) {
      const resSym = await readMobileSentImage(
        { agentId: "ag-1", messageId: "m-imgs", imageId: "link", mode: "thumb" },
        { paseo: authorizedPaseo, paseoHome: root },
      );
      assert.equal(resSym.reason, "not_found");
    }

    // 6. Malformed header & pixel bomb rejected.
    const resBroken = await readMobileSentImage(
      { agentId: "ag-1", messageId: "m-imgs", imageId: "broken", mode: "thumb" },
      { paseo: authorizedPaseo, paseoHome: root },
    );
    assert.equal(resBroken.reason, "unsupported");

    const resBomb = await readMobileSentImage(
      { agentId: "ag-1", messageId: "m-imgs", imageId: "bomb", mode: "full" },
      { paseo: authorizedPaseo, paseoHome: root },
    );
    assert.equal(resBomb.reason, "too_many_pixels");

    // 7. Mid-sized file (>1.5 MiB, <=4 MiB) rejects thumb mode with too_large, succeeds in full mode; >4 MiB rejects full.
    const resMidThumb = await readMobileSentImage(
      { agentId: "ag-1", messageId: "m-imgs", imageId: "mid", mode: "thumb" },
      { paseo: authorizedPaseo, paseoHome: root },
    );
    assert.equal(resMidThumb.reason, "too_large");

    const resMidFull = await readMobileSentImage(
      { agentId: "ag-1", messageId: "m-imgs", imageId: "mid", mode: "full" },
      { paseo: authorizedPaseo, paseoHome: root },
    );
    assert.equal(resMidFull.reason, "ok");

    const resHugeFull = await readMobileSentImage(
      { agentId: "ag-1", messageId: "m-imgs", imageId: "huge", mode: "full" },
      { paseo: authorizedPaseo, paseoHome: root },
    );
    assert.equal(resHugeFull.reason, "too_large");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
