import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSideChatSystemPrompt,
  encodeAnnotation,
  formatQuote,
  splitSentAnnotation,
} from "../client/format";
import { installQuoteComposer } from "../client/quote-composer";
import { installSentQuotes, isTimelineRefreshRelevant } from "../client/sent-quotes";
import { inspectCompactSentNative, inspectSentNative } from "../client/sent-native";
import {
  SIDE_CHAT_PARENT_LABEL,
  SIDE_CHAT_ROLE_LABEL,
  SIDE_CHAT_ROLE_VALUE,
  openOrCreateSideChat,
  resetSideChatCacheForTests,
} from "../client/actions";
import { installSideChatHeaderButtons } from "../client/side-chat-header";
import {
  quoteAttachmentSchema,
  readQuotes,
  type DraftHost,
  type DraftInput,
} from "../client/host-draft-bridge";
import { fixtureOwner, setup, settle } from "./dom";

function createMemoryDraftHost(): DraftHost {
  const store = new Map<string, DraftInput>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    key: (hostId, agentId) => `${hostId}::${agentId}`,
    hasAgent: () => true,
    hydrate: async () => {},
    read: (key) => store.get(key),
    save: (key, input) => {
      store.set(key, structuredClone(input));
      notify();
    },
    flush: async () => {},
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    validateAttachment: (attachment) => {
      quoteAttachmentSchema.parse(attachment);
    },
  };
}

function makeRangeIn(anchor: HTMLElement, dom: ReturnType<typeof setup>["dom"]) {
  const rect = new dom.window.DOMRect(100, 120, 160, 22);
  dom.window.Range.prototype.getClientRects = () => Object.assign([rect], { item: (i: number) => (i === 0 ? rect : null) });
  dom.window.Range.prototype.getBoundingClientRect = () => rect;
  const range = dom.window.document.createRange();
  range.selectNodeContents(anchor);
  return range;
}

function flushRaf(dom: ReturnType<typeof setup>["dom"]) {
  const callbacks: FrameRequestCallback[] = [];
  let nextId = 1;
  dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => {
    callbacks.push(cb);
    return nextId++;
  };
  dom.window.cancelAnimationFrame = () => {};
  return () => {
    const batch = callbacks.splice(0, callbacks.length);
    for (const cb of batch) cb(Date.now());
  };
}

test("splitSentAnnotation splits blockquotes, fenced code, external excerpts, and plain legacy text", () => {
  const blockquote = encodeAnnotation({
    quote: formatQuote({ text: "第一行\n\n第二行", code: null }),
    comment: "这里我觉得没问题",
  });
  assert.deepEqual(splitSentAnnotation(blockquote.text), {
    quote: "第一行\n\n第二行",
    comment: "这里我觉得没问题",
  });

  const code = encodeAnnotation({
    quote: formatQuote({ text: "const a = 1;\nconst b = 2;", code: { language: "ts" } }),
    comment: "改成 const c = a + b",
  });
  assert.deepEqual(splitSentAnnotation(code.text), {
    quote: "const a = 1;\nconst b = 2;",
    comment: "改成 const c = a + b",
  });

  const externalWithComment = "引用来源：README.md\n\n这是文件内容\n\n补充一下说明";
  assert.deepEqual(splitSentAnnotation(externalWithComment), {
    quote: "这是文件内容",
    comment: "补充一下说明",
  });

  const externalOnly = "引用来源：README.md\n\n这是文件内容";
  assert.deepEqual(splitSentAnnotation(externalOnly), {
    quote: "这是文件内容",
    comment: "",
  });

  const quoteOnly = formatQuote({ text: "纯引用无评论", code: null });
  assert.deepEqual(splitSentAnnotation(quoteOnly), {
    quote: "纯引用无评论",
    comment: "",
  });
});

test("on-demand highlight, badge comment-only hover tooltip, edit-confirm without opening list, and horizontal cards with hover close", async () => {
  const host = createMemoryDraftHost();
  const { binding, input, anchor, wrapper, dom } = setup();
  binding.anchor.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 800, 500);
  wrapper.getBoundingClientRect = () => new dom.window.DOMRect(0, 520, 800, 120);
  const runRaf = flushRaf(dom);
  const plugin = installQuoteComposer({ owner: fixtureOwner, discover: async () => host });
  try {
    await settle();
    const range = makeRangeIn(anchor, dom);
    await plugin.add({
      composer: input,
      anchor,
      agentId: binding.agentId,
      formattedText: "> 仓库已迁好，",
      preview: "仓库已迁好，",
      sourceRange: range,
      openComment: true,
      focusComposer: false,
    });
    await settle();
    runRaf();

    // 1. Highlight is visible ONLY while editor is open.
    const sourceHost = dom.window.document.querySelector<HTMLElement>("[data-paseo-quote-source]");
    assert.ok(sourceHost, "badge overlay should be mounted");
    assert.equal(sourceHost.style.zIndex, "2147483000");
    assert.equal(sourceHost.querySelectorAll("[data-paseo-quote-highlight]").length, 1);

    const editor = dom.window.document.querySelector<HTMLElement>("[data-paseo-quote-editor]");
    const field = editor?.querySelector<HTMLTextAreaElement>("textarea");
    assert.ok(editor && field);
    field.value = "这里我觉得没问题";
    field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await settle();

    // Confirm create with Enter -> editor closes & highlight disappears.
    field.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true }));
    await settle();
    runRaf();
    assert.equal(dom.window.document.querySelector("[data-paseo-quote-editor]"), null);
    assert.equal(sourceHost.querySelectorAll("[data-paseo-quote-highlight]").length, 0);

    // 2. Hovering badge shows ONLY comment text (no quoted text).
    const badge = sourceHost.querySelector<HTMLButtonElement>("button");
    assert.ok(badge);
    badge.dispatchEvent(new dom.window.Event("pointerenter", { bubbles: true }));
    const tooltip = dom.window.document.querySelector<HTMLElement>("[data-paseo-quote-tooltip]");
    assert.ok(tooltip);
    assert.equal(tooltip.shadowRoot?.querySelector(".tooltip")?.textContent, "这里我觉得没问题");
    assert.equal(tooltip.shadowRoot?.textContent?.includes("仓库已迁好"), false);
    badge.dispatchEvent(new dom.window.Event("pointerleave", { bubbles: true }));
    assert.equal(dom.window.document.querySelector("[data-paseo-quote-tooltip]"), null);

    // 3. Re-opening editor via badge re-shows highlight; saving does NOT open preview list.
    badge.click();
    runRaf();
    assert.equal(sourceHost.querySelectorAll("[data-paseo-quote-highlight]").length, 1);
    const editPopup = dom.window.document.querySelector<HTMLElement>("[data-paseo-quote-editor]");
    const editField = editPopup?.querySelector<HTMLTextAreaElement>("textarea");
    assert.ok(editPopup && editField);
    editField.value = "更新后的注释";
    editPopup.shadowRoot?.querySelector<HTMLButtonElement>('[data-action="save"]')?.click();
    await settle();
    runRaf();
    assert.equal(dom.window.document.querySelector("[data-paseo-quote-editor]"), null);
    assert.equal(dom.window.document.querySelector("[data-paseo-quote-preview]"), null);
    assert.equal(sourceHost.querySelectorAll("[data-paseo-quote-highlight]").length, 0);

    // 4. Composer shows horizontal cards with quote+comment and hover close button; >4 collapses with +N.
    for (let i = 2; i <= 5; i += 1) {
      const added = await plugin.add({
        composer: input,
        anchor,
        agentId: binding.agentId,
        formattedText: `> 片段 ${i}`,
        preview: `片段 ${i}`,
        openComment: false,
      });
      assert.equal(added.kind, "committed");
      if (added.kind === "committed") {
        await plugin.setComment(added.ref, `注释 ${i}`);
      }
    }
    await settle();
    const chipHost = wrapper.querySelector<HTMLElement>("[data-paseo-quote-chip]");
    assert.ok(chipHost?.shadowRoot);
    const cards = chipHost.shadowRoot.querySelectorAll(".card-wrap");
    assert.equal(cards.length, 4);
    assert.equal(cards[0]!.querySelector(".card-comment")?.textContent, "更新后的注释");
    assert.equal(cards[0]!.querySelector(".card-quote")?.textContent, "“仓库已迁好，”");
    const overflow = chipHost.shadowRoot.querySelector<HTMLButtonElement>(".overflow");
    assert.ok(overflow && !overflow.hidden);
    assert.equal(overflow.textContent, "+1");

    // Hover close button deletes the card directly.
    const closeBtn = cards[0]!.querySelector<HTMLButtonElement>(".card-close");
    assert.ok(closeBtn);
    closeBtn.click();
    await settle();
    assert.equal(readQuotes(host.read(host.key(binding.hostId, binding.agentId))).length, 4);
    assert.equal(chipHost.shadowRoot.querySelector(".overflow"), null);
  } finally {
    plugin.dispose();
    dom.window.close();
  }
});

test("openOrCreateSideChat reuses existing side chat, creates blank contextual side chat when absent, and avoids nesting", async () => {
  resetSideChatCacheForTests();
  const createdCalls: Array<Record<string, unknown>> = [];
  const agents = [
    {
      id: "main-1",
      workspaceId: "ws-1",
      cwd: "/repo",
      provider: "codex",
      model: "gpt-6.3-astra",
      currentModeId: "full-access",
      thinkingOptionId: "high",
      title: "主对话",
      labels: {} as Record<string, string>,
      archivedAt: null as string | null,
    },
  ];
  const paseo = {
    workspaces: {
      ref: (workspaceId: string) => ({
        directory: "/repo",
        current: () => ({ id: workspaceId, workspaceDirectory: "/repo" }),
        agents: {
          create: async (opts: Record<string, unknown>) => {
            createdCalls.push(opts);
            const id = `side-${createdCalls.length}`;
            agents.unshift({
              id,
              workspaceId,
              cwd: "/repo",
              provider: "codex",
              model: "gpt-6.3-astra",
              currentModeId: "full-access",
              thinkingOptionId: "high",
              title: String(opts.title ?? "侧边聊天"),
              labels: (opts.labels as Record<string, string>) ?? {},
              archivedAt: null,
            });
            return { id };
          },
        },
      }),
    },
    agents: {
      list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        current: () => agents.find((a) => a.id === id) ?? null,
        refresh: async () => {
          const found = agents.find((a) => a.id === id) ?? null;
          return found ? { agent: found } : null;
        },
        timeline: {
          refetch: async () => ({
            entries: [
              { item: { type: "user_message", text: "主对话问题" } },
              { item: { type: "assistant_message", text: "主对话回答" } },
            ],
          }),
        },
      }),
    },
  } as unknown as Parameters<typeof openOrCreateSideChat>[0];

  // First click: no existing side chat -> creates blank side chat (no prompt, has context in systemPrompt + labels).
  const first = await openOrCreateSideChat(paseo, { workspaceId: "ws-1", activeAgentId: "main-1" });
  assert.equal(first.reused, false);
  assert.equal(first.agentId, "side-1");
  assert.equal(createdCalls.length, 1);
  assert.equal("prompt" in createdCalls[0]!, false);
  assert.equal((createdCalls[0]!.labels as Record<string, string>)[SIDE_CHAT_ROLE_LABEL], SIDE_CHAT_ROLE_VALUE);
  assert.equal((createdCalls[0]!.labels as Record<string, string>)[SIDE_CHAT_PARENT_LABEL], "main-1");
  assert.match(String((createdCalls[0]!.config as Record<string, unknown>).systemPrompt), /主对话问题/);

  // Second click on same main chat -> reuses existing side chat without creating another.
  const second = await openOrCreateSideChat(paseo, { workspaceId: "ws-1", activeAgentId: "main-1" });
  assert.equal(second.reused, true);
  assert.equal(second.agentId, "side-1");
  assert.equal(createdCalls.length, 1);

  // Clicking while already focused on the side chat -> opens itself without nesting.
  const nested = await openOrCreateSideChat(paseo, { workspaceId: "ws-1", activeAgentId: "side-1" });
  assert.equal(nested.reused, true);
  assert.equal(nested.agentId, "side-1");
  assert.equal(createdCalls.length, 1);

  // System prompt builder works cleanly without quote.
  const prompt = buildSideChatSystemPrompt([{ role: "user", text: "hi" }]);
  assert.match(prompt, /main_conversation/);
});

test("installSideChatHeaderButtons registers header buttons per workspace, opens side-chat panel and reveals explorer on click", async () => {
  resetSideChatCacheForTests();
  const opened: Array<{ id: string; options: unknown }> = [];
  const shownExplorers: string[] = [];
  const buttons = new Map<string, { onPress(): void | Promise<void>; removed: boolean }>();
  const client = {
    paseo: {
      workspaces: {
        list: async () => ({
          entries: [{ id: "ws-1" }],
          subscription: {
            subscribe: () => () => {},
            release: async () => {},
          },
        }),
        ref: () => ({
          directory: "/repo",
          current: () => ({ id: "ws-1", workspaceDirectory: "/repo" }),
          agents: { create: async () => ({ id: "side-new" }) },
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "side-existing",
                workspaceId: "ws-1",
                cwd: "/repo",
                title: "侧边聊天",
                labels: { [SIDE_CHAT_ROLE_LABEL]: SIDE_CHAT_ROLE_VALUE, [SIDE_CHAT_PARENT_LABEL]: "main-1" },
                archivedAt: null,
              },
            },
            {
              agent: {
                id: "main-1",
                workspaceId: "ws-1",
                cwd: "/repo",
                title: "主对话",
                labels: {},
                archivedAt: null,
              },
            },
          ],
        }),
        ref: () => ({ current: () => null, refresh: async () => null, timeline: { refetch: async () => ({ entries: [] }) } }),
      },
    },
    addHeaderButton(contribution: { workspaceId: string; button: { behavior: { kind: string; onPress(): void } } }) {
      const entry = { onPress: contribution.button.behavior.onPress, removed: false };
      buttons.set(contribution.workspaceId, entry);
      return {
        update() {},
        remove() { entry.removed = true; },
      };
    },
    openPanel(id: string, options: unknown) {
      opened.push({ id, options });
    },
    workspaceLayout(workspaceId: string) {
      return {
        explorer: {
          show() {
            shownExplorers.push(workspaceId);
          },
        },
      };
    },
  } as unknown as Parameters<typeof installSideChatHeaderButtons>[0];

  const dispose = installSideChatHeaderButtons(client, () => "main-1");
  await settle();
  const btn = buttons.get("ws-1");
  assert.ok(btn);
  await btn.onPress();
  await settle();
  assert.deepEqual(opened, [{ id: "side-chat", options: { workspaceId: "ws-1", agentId: "side-existing", location: "explorer" } }]);
  assert.deepEqual(shownExplorers, ["ws-1"]);
  dispose();
  assert.equal(btn.removed, true);
});

test("P1-1 & P1-2 regressions: keyed tray cards preserve click target while dismissing editor and anchor offscreen editor near card", async () => {
  const host = createMemoryDraftHost();
  const { binding, input, anchor, wrapper, dom } = setup();
  dom.window.document.querySelector<HTMLElement>('[data-testid="workspace-pane-one"]')!.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 900, 700);
  binding.anchor.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 900, 480);
  wrapper.getBoundingClientRect = () => new dom.window.DOMRect(0, 520, 900, 140);
  const runRaf = flushRaf(dom);
  const plugin = installQuoteComposer({ owner: fixtureOwner, discover: async () => host });
  try {
    await settle();
    const first = await plugin.add({ composer: input, anchor, agentId: binding.agentId, formattedText: "> 第一条", preview: "第一条", openComment: false });
    const second = await plugin.add({ composer: input, anchor, agentId: binding.agentId, formattedText: "> 第二条", preview: "第二条", openComment: false });
    assert.equal(first.kind, "committed");
    assert.equal(second.kind, "committed");
    if (first.kind === "committed") await plugin.setComment(first.ref, "评论一");
    if (second.kind === "committed") await plugin.setComment(second.ref, "评论二");
    await settle();

    const chipHost = wrapper.querySelector<HTMLElement>("[data-paseo-quote-chip]")!;
    const cards = [...chipHost.shadowRoot!.querySelectorAll<HTMLButtonElement>(".card")];
    const closes = [...chipHost.shadowRoot!.querySelectorAll<HTMLButtonElement>(".card-close")];
    assert.equal(cards.length, 2);
    cards[0]!.getBoundingClientRect = () => new dom.window.DOMRect(40, 530, 160, 48);

    // P1-2: Open editor when source range is unavailable -> editor must stay near card/tray, not (8, 8).
    cards[0]!.click();
    runRaf();
    const editEl = dom.window.document.querySelector<HTMLElement>("[data-paseo-quote-editor]")!;
    assert.ok(editEl);
    assert.ok(Number.parseFloat(editEl.style.top) > 200, `expected editor anchored near card, got top=${editEl.style.top}`);

    // P1-1: While editor is open, pointerdown on second card's close button dismisses editor WITHOUT replacing card-close DOM node.
    const secondCloseBefore = closes[1]!;
    secondCloseBefore.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true, composed: true }));
    await settle();
    const secondCloseAfter = chipHost.shadowRoot!.querySelectorAll<HTMLButtonElement>(".card-close")[1];
    assert.equal(secondCloseAfter, secondCloseBefore, "keyed card-close node must stay identical across sync");
    secondCloseBefore.click();
    await settle();
    assert.equal(readQuotes(host.read(host.key(binding.hostId, binding.agentId))).length, 1);
  } finally {
    plugin.dispose();
    dom.window.close();
  }
});

test("Plan A legacy native attachment tray concealment: hides confirmed quote-only pills and preserves unverified folded or mixed trays", async () => {
  const host = createMemoryDraftHost();
  const { binding, input, anchor, dom } = setup();
  const root = dom.window.document.querySelector<HTMLElement>('[data-testid="message-input-root"]')!;
  const nativeTray = dom.window.document.createElement("div");
  nativeTray.setAttribute("data-testid", "composer-attachment-tray");
  root.append(nativeTray);

  const plugin = installQuoteComposer({ owner: fixtureOwner, discover: async () => host });
  try {
    await settle();
    const first = await plugin.add({ composer: input, anchor, agentId: binding.agentId, formattedText: "> A", preview: "A", openComment: false });
    const second = await plugin.add({ composer: input, anchor, agentId: binding.agentId, formattedText: "> B", preview: "B", openComment: false });
    assert.equal(first.kind, "committed");
    assert.equal(second.kind, "committed");
    if (first.kind !== "committed" || second.kind !== "committed") return;

    // Unverified folded summary without Fiber must NOT be blindly hidden
    nativeTray.innerHTML = `<button type="button">2 个附件 摘要 ^</button>`;
    await settle();
    assert.equal(nativeTray.hasAttribute("data-paseo-quote-hidden"), false, "unverified folded summary must stay visible");

    // Confirmed quote-only pills in legacy tray hide both pills and the enclosing tray
    nativeTray.innerHTML = `<div data-testid="composer-plugin-resource-attachment-pill">quote-${first.ref.id}</div><div data-testid="composer-plugin-resource-attachment-pill">quote-${second.ref.id}</div>`;
    await settle();
    assert.ok(nativeTray.hasAttribute("data-paseo-quote-hidden"), "confirmed quote-only legacy tray should be concealed");

    // Add a non-quote image pill alongside quote pills -> tray stays visible while only quote pills are hidden
    const imagePill = dom.window.document.createElement("div");
    imagePill.setAttribute("data-testid", "composer-image-attachment-pill");
    imagePill.textContent = "photo.png";
    nativeTray.append(imagePill);
    await settle();
    assert.equal(nativeTray.hasAttribute("data-paseo-quote-hidden"), false, "mixed tray with image must stay visible");
    assert.equal(imagePill.hasAttribute("data-paseo-quote-hidden"), false, "image pill stays visible in legacy fallback");
  } finally {
    plugin.dispose();
    dom.window.close();
  }
});

test("sent-quotes timeline fallback renders summary card and hover list for custom plugin renderers like beautiful-chat", async () => {
  const { dom } = setup();
  const scroll = dom.window.document.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
  const customRow = dom.window.document.createElement("div");
  customRow.setAttribute("data-history-row-id", "msg-custom-1");
  customRow.innerHTML = `<span data-message-text="true">这个有意思</span>`;
  scroll.append(customRow);

  const qid = "b01259d1-5ecb-4365-a7e7-fb8647c8d52a";
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => ({
            entries: [
              {
                item: {
                  type: "user_message",
                  messageId: "msg-custom-1",
                  text: "这个有意思",
                  attachments: [
                    {
                      type: "text",
                      mimeType: "text/plain",
                      text: "> 命令与调试\n\n这里很有意思",
                      externalResource: {
                        provider: "quote-notes",
                        resourceType: "quote",
                        id: qid,
                        identifier: `quote-${qid}`,
                        title: "命令与调试",
                        providerLabel: "引用",
                      },
                    },
                  ],
                },
              },
            ],
          }),
          subscribe: () => () => {},
        },
      }),
    },
  } as unknown as Parameters<typeof installSentQuotes>[0]["paseo"];

  const dispose = installSentQuotes({
    owner: fixtureOwner,
    paseo,
    discover: async () => {
      throw new Error("skip native fiber path");
    },
  });
  try {
    await settle();
    await settle();
    const capsule = dom.window.document.querySelector<HTMLElement>('[data-paseo-sent-quotes="capsule"]');
    assert.ok(capsule, "timeline fallback should mount sent quote card");
    assert.equal(capsule.nextSibling, customRow);
    const chip = capsule.shadowRoot!.querySelector<HTMLButtonElement>(".chip")!;
    assert.equal(chip.querySelector(".chip-comment")?.textContent, "这里很有意思");
    assert.equal(chip.querySelector(".chip-quote")?.textContent, "“命令与调试”");
    chip.dispatchEvent(new dom.window.Event("pointerenter", { bubbles: true }));
    const popup = dom.window.document.querySelector<HTMLElement>('[data-paseo-sent-quotes="popup"]')!;
    const panel = popup.shadowRoot!.querySelector<HTMLElement>(".panel")!;
    assert.equal(panel.hidden, false);
    assert.equal(popup.shadowRoot!.querySelector(".quote-text")?.textContent, "命令与调试");
    assert.equal(popup.shadowRoot!.querySelector(".comment-text")?.textContent, "这里很有意思");
  } finally {
    dispose();
    dom.window.close();
  }
});

test("P1-A & P1-B regressions: inspectCompactSentNative preserves UserMessage reference identity and timeline feed stays lazy & throttled", async () => {
  // P1-A: Zod parsing must NOT clone UserMessage object identity.
  const memoSymbol = Symbol.for("react.memo");
  const UserMessageType = function UserMessage(props: Record<string, unknown>) {
    return `${props.serverId}${props.agentId}${props.messageId}${props.message}${props.images}${props.attachments}${props.isPending}user-message user-message-trailing-row`;
  };
  const UserMessage = { $$typeof: memoSymbol, type: UserMessageType };
  const messageModule = {
    UserMessage,
    AssistantMessage: () => null,
    MessageOuterSpacingProvider: () => null,
    STREAM_METADATA_FONT_SIZE: 12,
  };
  const compactModule = {
    CompactMessageAttachments: function CompactMessageAttachments(props: Record<string, unknown>) {
      return `${props.images}${props.attachments}CompactAttachments`;
    },
  };
  const legacyModule = {
    AttachmentFrame: function AttachmentFrame(props: Record<string, unknown>) {
      return `${props.onPress}${props.accessibilityLabel}${props.testID}${props.children}`;
    },
    AttachmentLabel: function AttachmentLabel(props: Record<string, unknown>) {
      return `${props.icon}${props.title}${props.subtitle}`;
    },
    AttachmentPill: () => null,
    AttachmentThumbnail: () => null,
  };

  const compactInspected = inspectCompactSentNative(messageModule, compactModule);
  assert.equal(compactInspected.user, UserMessage, "compact inspect must preserve exact UserMessage object reference");
  assert.equal(compactInspected.compact, compactModule.CompactMessageAttachments);

  const legacyInspected = inspectSentNative(messageModule, legacyModule);
  assert.equal(legacyInspected.user, UserMessage, "legacy inspect must preserve exact UserMessage object reference");

  // P1-B [a]: Real PaseoAgentStream event payload filtering.
  assert.equal(isTimelineRefreshRelevant({ agentId: "a1", event: { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "delta" } } }), false);
  assert.equal(isTimelineRefreshRelevant({ agentId: "a1", event: { type: "timeline", provider: "codex", item: { type: "reasoning", text: "think" } } }), false);
  assert.equal(isTimelineRefreshRelevant({ agentId: "a1", event: { type: "timeline", provider: "codex", item: { type: "tool_call", name: "read" } } }), false);
  assert.equal(isTimelineRefreshRelevant({ agentId: "a1", event: { type: "turn_started", provider: "codex" } }), false);
  assert.equal(isTimelineRefreshRelevant({ agentId: "a1", event: { type: "timeline", provider: "codex", item: { type: "user_message", text: "hi" } } }), true);
  assert.equal(isTimelineRefreshRelevant({ agentId: "a1", event: { type: "turn_completed", provider: "codex" } }), true);
  assert.equal(isTimelineRefreshRelevant({ agentId: "a1", event: { type: "replacement" } }), true);
  assert.equal(isTimelineRefreshRelevant({ agentId: "a1", event: { type: "subscription_restored" } }), true);

  // P1-B [b]: Native Paseo chat with assistant + user-message rows (all carrying data-history-row-id) must NOT start timeline feed.
  const { dom } = setup();
  const scroll = dom.window.document.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
  const assistantRow = dom.window.document.createElement("div");
  assistantRow.setAttribute("data-history-row-id", "row-assistant-1");
  assistantRow.innerHTML = `<div data-testid="assistant-message">reply</div>`;
  const userRow = dom.window.document.createElement("div");
  userRow.setAttribute("data-history-row-id", "row-user-1");
  userRow.innerHTML = `<div data-testid="user-message">hello</div>`;
  scroll.append(userRow, assistantRow);

  let refetches = 0;
  let subscribes = 0;
  const listeners: Array<(event: unknown) => void> = [];
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => { refetches += 1; return { entries: [] }; },
          subscribe: (cb: (event: unknown) => void) => {
            subscribes += 1;
            listeners.push(cb);
            return () => {};
          },
        },
      }),
    },
  } as unknown as Parameters<typeof installSentQuotes>[0]["paseo"];

  const dispose = installSentQuotes({
    owner: fixtureOwner,
    paseo,
    discover: async () => compactInspected,
  });
  try {
    await settle();
    await settle();
    assert.equal(refetches, 0, "native chat with assistant and user rows must not refetch timeline");
    assert.equal(subscribes, 0, "native chat with assistant and user rows must not subscribe timeline");
  } finally {
    dispose();
  }

  // Fallback mode: streaming assistant events do NOT schedule extra refetches; user_message event DOES.
  userRow.remove();
  assistantRow.remove();
  const customRow = dom.window.document.createElement("div");
  customRow.setAttribute("data-history-row-id", "row-custom-1");
  customRow.innerHTML = `<span data-message-text="true">custom bubble</span>`;
  scroll.append(customRow);

  const scheduledTimers: Array<() => void> = [];
  const origSetTimeout = dom.window.setTimeout;
  dom.window.setTimeout = ((cb: () => void, ms?: number) => {
    if (ms === 1_200) {
      scheduledTimers.push(cb);
      return scheduledTimers.length;
    }
    return origSetTimeout(cb, ms);
  }) as typeof dom.window.setTimeout;

  const disposeFallback = installSentQuotes({
    owner: fixtureOwner,
    paseo,
    discover: async () => compactInspected,
  });
  try {
    await settle();
    await settle();
    assert.equal(subscribes, 1);
    assert.equal(refetches, 1);
    // Stream assistant / reasoning / tool_call events -> no timer scheduled.
    for (const itemType of ["assistant_message", "reasoning", "tool_call"]) {
      listeners[0]!({ agentId: "agent-one", event: { type: "timeline", provider: "codex", item: { type: itemType } } });
    }
    listeners[0]!({ agentId: "agent-one", event: { type: "turn_started", provider: "codex" } });
    assert.equal(scheduledTimers.length, 0, "irrelevant stream events must not schedule refetch");

    // Dispatch a real user_message timeline event -> schedules 1 throttled refetch.
    listeners[0]!({ agentId: "agent-one", event: { type: "timeline", provider: "codex", item: { type: "user_message" } } });
    assert.equal(scheduledTimers.length, 1, "user_message event should schedule refetch");
    scheduledTimers.shift()!();
    await settle();
    assert.equal(refetches, 2);
  } finally {
    disposeFallback();
    dom.window.setTimeout = origSetTimeout;
    dom.window.close();
  }
});
