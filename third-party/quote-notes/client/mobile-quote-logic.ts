import {
  decodeAnnotation,
  encodeAnnotation,
  formatQuote,
  splitSentAnnotation,
  summarizeInlineText,
  type ChatTurn,
} from "./format";
import {
  MOBILE_QUOTE_SOURCE_ID,
  quoteAttachmentItemSchema,
  type QuoteAttachmentItem,
} from "../shared/mobile-rpc";

export { MOBILE_QUOTE_SOURCE_ID };

export interface ParagraphOptions {
  maxParagraphs?: number;
  maxChars?: number;
}

export type InsertComposerResult =
  | { status: "inserted" }
  | { status: "unavailable" }
  | { status: "error"; message: string };

export interface HostComposerAttachmentLike {
  readonly sourceId: string;
  readonly item: QuoteAttachmentItem;
}

export interface HostComposerLike {
  prompt?: string;
  attachments?: readonly HostComposerAttachmentLike[];
  insertText?: (text: string) => void;
  focus?: () => Promise<void>;
  addAttachment?: (input: { sourceId: string; item: QuoteAttachmentItem }) => void;
  removeAttachment?: (input: { sourceId: string; itemId: string }) => void;
}

interface HostWithComposers {
  composers?: (filter: { agentId: string }) => readonly HostComposerLike[];
}

export type MobileAttachmentAddResult =
  | { status: "added"; item: QuoteAttachmentItem }
  | { status: "unavailable" }
  | { status: "error"; message: string };

export type MobileAttachmentRemoveResult =
  | { status: "removed" }
  | { status: "not_found" }
  | { status: "unavailable" }
  | { status: "error"; message: string };

export type MobileAttachmentReplaceResult =
  | { status: "replaced"; item: QuoteAttachmentItem }
  | { status: "not_found" }
  | { status: "unavailable" }
  | { status: "add_failed"; message: string }
  | { status: "remove_failed_rolled_back"; message: string }
  | { status: "partial_duplicate"; item: QuoteAttachmentItem; message: string };

const pendingQuotesByAgent = new Map<string, string>();
const pendingListenersByAgent = new Map<string, Set<(text: string) => void>>();

export function setPendingMobileQuote(agentId: string, text: string): void {
  const trimmed = text.trim();
  if (!trimmed) {
    pendingQuotesByAgent.delete(agentId);
    return;
  }
  const listeners = pendingListenersByAgent.get(agentId);
  if (listeners && listeners.size > 0) {
    for (const listener of listeners) listener(trimmed);
    return;
  }
  pendingQuotesByAgent.set(agentId, trimmed);
}

export function consumePendingMobileQuote(agentId: string): string | null {
  const value = pendingQuotesByAgent.get(agentId) ?? null;
  pendingQuotesByAgent.delete(agentId);
  return value;
}

export function subscribePendingMobileQuote(
  agentId: string,
  listener: (text: string) => void,
): () => void {
  let set = pendingListenersByAgent.get(agentId);
  if (!set) {
    set = new Set();
    pendingListenersByAgent.set(agentId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) pendingListenersByAgent.delete(agentId);
  };
}

/**
 * Generates an RFC4122 v4 UUID compatible with Hermes/React Native runtimes
 * where `crypto.randomUUID` may be unavailable.
 */
export function generateQuoteUuid(): string {
  const cryptoObj = globalThis.crypto as { randomUUID?: () => string; getRandomValues?: (arr: Uint8Array) => Uint8Array } | undefined;
  if (typeof cryptoObj?.randomUUID === "function") {
    try {
      const id = cryptoObj.randomUUID();
      if (typeof id === "string" && id.length === 36) return id.toLowerCase();
    } catch {
      // Fallback below.
    }
  }
  const bytes = new Uint8Array(16);
  if (typeof cryptoObj?.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Extracts recent non-empty paragraphs from assistant replies (newest first),
 * bounded by count and character length to avoid mobile JS-thread jank.
 */
export function extractRecentAssistantParagraphs(
  turns: readonly ChatTurn[],
  options: ParagraphOptions = {},
): string[] {
  const maxParagraphs = options.maxParagraphs ?? 20;
  const maxChars = options.maxChars ?? 1_200;
  const result: string[] = [];
  const seen = new Set<string>();

  for (let i = turns.length - 1; i >= 0 && result.length < maxParagraphs; i -= 1) {
    const turn = turns[i];
    if (!turn || turn.role !== "assistant") continue;
    const rawBlocks = turn.text.replace(/\r\n?/g, "\n").split(/\n{2,}/);
    for (let j = rawBlocks.length - 1; j >= 0 && result.length < maxParagraphs; j -= 1) {
      const cleaned = rawBlocks[j]!.trim();
      if (!cleaned) continue;
      const bounded = cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
      if (seen.has(bounded)) continue;
      seen.add(bounded);
      result.push(bounded);
    }
  }
  return result;
}

/** Formats a quoted snippet + optional comment using quote-notes' canonical format. */
export function buildMobileQuoteMessage(quoteText: string, commentText: string): string {
  const quote = formatQuote({ text: quoteText, code: null });
  return encodeAnnotation({ quote, comment: commentText.trim() }).text;
}

/**
 * Builds a canonical `plugin_resource` attachment item aligned with desktop
 * `host-draft-bridge.ts` and `sent-quotes.ts`.
 *
 * When `preservedEncodedQuote` is provided (lossless edit where only the comment
 * changed), the exact original formatted quote is preserved verbatim.
 */
export function buildMobileQuoteAttachmentItem(
  quoteText: string,
  commentText: string,
  options?: { id?: string; preservedEncodedQuote?: string },
): QuoteAttachmentItem {
  const id = options?.id ?? generateQuoteUuid();
  const encodedQuote =
    options?.preservedEncodedQuote !== undefined
      ? options.preservedEncodedQuote
      : formatQuote({ text: quoteText, code: null });
  const comment = commentText.trim();
  const encoded = encodeAnnotation({ quote: encodedQuote, comment });
  const titleSource = comment || splitSentAnnotation(encodedQuote).quote || quoteText;
  const title = summarizeInlineText(titleSource, 72) || "引用";
  return quoteAttachmentItemSchema.parse({
    id,
    identifier: `quote-${id}`,
    title,
    ...(encoded.subtitle !== undefined ? { subtitle: encoded.subtitle } : {}),
    url: `https://quote-notes.invalid/quote/${id}`,
    text: encoded.text,
    resourceType: "quote",
  });
}

export function decodeMobileQuoteAttachmentForEdit(item: Pick<QuoteAttachmentItem, "text" | "subtitle">) {
  const decoded = decodeAnnotation({ text: item.text, subtitle: item.subtitle });
  if (decoded.kind !== "editable") return decoded;
  const displayQuote = splitSentAnnotation(decoded.annotation.quote).quote;
  return {
    kind: "editable" as const,
    rawQuote: decoded.annotation.quote,
    displayQuote,
    comment: decoded.annotation.comment,
  };
}

export function summarizeMobileQuoteAttachment(
  item: Pick<QuoteAttachmentItem, "title" | "text" | "subtitle">,
): { quotePreview: string; commentPreview: string } {
  const decoded = decodeAnnotation({ text: item.text, subtitle: item.subtitle });
  if (decoded.kind === "editable") {
    const quoteDisplay = splitSentAnnotation(decoded.annotation.quote).quote || decoded.annotation.quote;
    return {
      quotePreview: summarizeInlineText(quoteDisplay, 140),
      commentPreview: summarizeInlineText(decoded.annotation.comment, 140),
    };
  }
  const split = splitSentAnnotation(item.text);
  return {
    quotePreview: summarizeInlineText(split.quote || item.title, 140),
    commentPreview: summarizeInlineText(split.comment, 140),
  };
}

export function readComposerQuoteAttachments(
  composer: HostComposerLike | undefined,
): QuoteAttachmentItem[] {
  if (!composer || !Array.isArray(composer.attachments)) return [];
  const items: QuoteAttachmentItem[] = [];
  for (const entry of composer.attachments) {
    if (!entry || entry.sourceId !== MOBILE_QUOTE_SOURCE_ID) continue;
    const parsed = quoteAttachmentItemSchema.safeParse(entry.item);
    if (parsed.success && parsed.data.resourceType === "quote") {
      items.push(parsed.data);
    }
  }
  return items;
}

function getFreshComposer(client: unknown, agentId: string): { status: "ok"; composer: HostComposerLike } | { status: "unavailable" } | { status: "error"; message: string } {
  const host = client as HostWithComposers | null | undefined;
  if (!host || typeof host.composers !== "function") {
    return { status: "unavailable" };
  }
  try {
    const list = host.composers({ agentId });
    const composer = list?.[0];
    if (!composer) return { status: "unavailable" };
    return { status: "ok", composer };
  } catch (cause) {
    return { status: "error", message: cause instanceof Error ? cause.message : String(cause) };
  }
}

export function hasComposerAttachmentApi(client: unknown, agentId: string): boolean {
  const lookup = getFreshComposer(client, agentId);
  return (
    lookup.status === "ok" &&
    typeof lookup.composer.addAttachment === "function" &&
    typeof lookup.composer.removeAttachment === "function"
  );
}

export function readAgentQuoteAttachments(client: unknown, agentId: string): QuoteAttachmentItem[] {
  const lookup = getFreshComposer(client, agentId);
  if (lookup.status !== "ok") return [];
  return readComposerQuoteAttachments(lookup.composer);
}

export function addMobileQuoteAttachment(
  client: unknown,
  agentId: string,
  item: QuoteAttachmentItem,
): MobileAttachmentAddResult {
  const lookup = getFreshComposer(client, agentId);
  if (lookup.status === "unavailable") return { status: "unavailable" };
  if (lookup.status === "error") return { status: "error", message: lookup.message };
  const composer = lookup.composer;
  if (typeof composer.addAttachment !== "function") return { status: "unavailable" };

  try {
    composer.addAttachment({ sourceId: MOBILE_QUOTE_SOURCE_ID, item });
  } catch (cause) {
    return { status: "error", message: cause instanceof Error ? cause.message : String(cause) };
  }

  const verify = getFreshComposer(client, agentId);
  if (verify.status === "ok" && Array.isArray(verify.composer.attachments)) {
    const exists = readComposerQuoteAttachments(verify.composer).some((entry) => entry.id === item.id);
    if (!exists) {
      return { status: "error", message: "注释未能写入当前输入框草稿，请重试。" };
    }
  }
  return { status: "added", item };
}

export function removeMobileQuoteAttachment(
  client: unknown,
  agentId: string,
  itemId: string,
): MobileAttachmentRemoveResult {
  const lookup = getFreshComposer(client, agentId);
  if (lookup.status === "unavailable") return { status: "unavailable" };
  if (lookup.status === "error") return { status: "error", message: lookup.message };
  const composer = lookup.composer;
  if (typeof composer.removeAttachment !== "function") return { status: "unavailable" };

  if (Array.isArray(composer.attachments)) {
    const present = readComposerQuoteAttachments(composer).some((entry) => entry.id === itemId);
    if (!present) return { status: "not_found" };
  }

  try {
    composer.removeAttachment({ sourceId: MOBILE_QUOTE_SOURCE_ID, itemId });
  } catch (cause) {
    return { status: "error", message: cause instanceof Error ? cause.message : String(cause) };
  }

  const verify = getFreshComposer(client, agentId);
  if (verify.status === "ok" && Array.isArray(verify.composer.attachments)) {
    const stillPresent = readComposerQuoteAttachments(verify.composer).some((entry) => entry.id === itemId);
    if (stillPresent) {
      return { status: "error", message: "未能从当前输入框草稿移除该注释，请稍后重试。" };
    }
  }
  return { status: "removed" };
}

/**
 * Lossless, add-first edit flow:
 * 1. Verify old item still exists in fresh composer snapshot.
 * 2. Append new item with a fresh UUID and verify it committed.
 * 3. Re-verify old item and remove it; verify final snapshot.
 * 4. If removing old fails, safely roll back the newly added item when possible;
 *    otherwise explicitly report `partial_duplicate` so the user is never surprised.
 */
export function replaceMobileQuoteAttachment(
  client: unknown,
  agentId: string,
  oldItemId: string,
  newItem: QuoteAttachmentItem,
): MobileAttachmentReplaceResult {
  const initial = getFreshComposer(client, agentId);
  if (initial.status === "unavailable") return { status: "unavailable" };
  if (initial.status === "error") return { status: "add_failed", message: initial.message };
  const composer = initial.composer;
  if (typeof composer.addAttachment !== "function" || typeof composer.removeAttachment !== "function") {
    return { status: "unavailable" };
  }

  const beforeItems = readComposerQuoteAttachments(composer);
  if (!beforeItems.some((entry) => entry.id === oldItemId)) {
    return { status: "not_found" };
  }
  if (newItem.id === oldItemId) {
    return { status: "add_failed", message: "新注释 ID 不能与原条目相同。" };
  }

  try {
    composer.addAttachment({ sourceId: MOBILE_QUOTE_SOURCE_ID, item: newItem });
  } catch (cause) {
    return {
      status: "add_failed",
      message: cause instanceof Error ? cause.message : String(cause),
    };
  }

  const afterAdd = getFreshComposer(client, agentId);
  if (afterAdd.status !== "ok") {
    return { status: "add_failed", message: "添加修改后的注释后无法校验草稿状态，原注释已保留。" };
  }
  const afterAddItems = readComposerQuoteAttachments(afterAdd.composer);
  const newPresent = afterAddItems.some((entry) => entry.id === newItem.id);
  if (!newPresent) {
    return { status: "add_failed", message: "修改后的注释未能写入草稿，原注释已保留。" };
  }

  const oldStillPresent = afterAddItems.some((entry) => entry.id === oldItemId);
  if (!oldStillPresent) {
    return { status: "replaced", item: newItem };
  }

  let removeError: string | null = null;
  try {
    afterAdd.composer.removeAttachment?.({ sourceId: MOBILE_QUOTE_SOURCE_ID, itemId: oldItemId });
  } catch (cause) {
    removeError = cause instanceof Error ? cause.message : String(cause);
  }

  const afterRemove = getFreshComposer(client, agentId);
  if (afterRemove.status === "ok") {
    const finalItems = readComposerQuoteAttachments(afterRemove.composer);
    const oldGone = !finalItems.some((entry) => entry.id === oldItemId);
    const newKept = finalItems.some((entry) => entry.id === newItem.id);
    if (oldGone && newKept) {
      return { status: "replaced", item: newItem };
    }

    // Attempt safe rollback of the newly appended item only when old is still intact.
    if (!oldGone && newKept && typeof afterRemove.composer.removeAttachment === "function") {
      try {
        afterRemove.composer.removeAttachment({ sourceId: MOBILE_QUOTE_SOURCE_ID, itemId: newItem.id });
        const afterRollback = getFreshComposer(client, agentId);
        if (afterRollback.status === "ok") {
          const rolledItems = readComposerQuoteAttachments(afterRollback.composer);
          if (!rolledItems.some((entry) => entry.id === newItem.id)) {
            return {
              status: "remove_failed_rolled_back",
              message: removeError ?? "原注释未能移除，已自动回滚本次修改。",
            };
          }
        }
      } catch {
        // Fall through to partial_duplicate reporting.
      }
    }
  }

  return {
    status: "partial_duplicate",
    item: newItem,
    message:
      removeError ??
      "新注释已添加，但原注释暂时未能移除，请手动删除重复条目后再发送。",
  };
}

function leadingSeparator(existingPrompt: string | undefined): string {
  if (!existingPrompt || !existingPrompt.trim()) return "";
  if (existingPrompt.endsWith("\n\n")) return "";
  if (existingPrompt.endsWith("\n")) return "\n";
  return "\n\n";
}

/**
 * Uses Paseo >=0.19's official `client.composers({ agentId })` API when available
 * to insert formatted quote + comment into the active agent's composer without sending.
 * Isolates focus() errors so a successful insert is never misreported as failed.
 */
export function tryInsertIntoComposer(
  client: unknown,
  agentId: string,
  text: string,
): InsertComposerResult {
  const lookup = getFreshComposer(client, agentId);
  if (lookup.status === "unavailable") return { status: "unavailable" };
  if (lookup.status === "error") return { status: "error", message: lookup.message };
  const composer = lookup.composer;
  if (typeof composer.insertText !== "function") {
    return { status: "unavailable" };
  }
  try {
    const lead = leadingSeparator(composer.prompt);
    composer.insertText(`${lead}${text}`);
  } catch (cause) {
    return { status: "error", message: cause instanceof Error ? cause.message : String(cause) };
  }
  if (typeof composer.focus === "function") {
    try {
      void composer.focus()?.catch(() => {});
    } catch {
      // Focus failure must not invalidate a completed text insertion.
    }
  }
  return { status: "inserted" };
}
