import { encodeAnnotation, formatQuote, type ChatTurn } from "./format";

export interface ParagraphOptions {
  maxParagraphs?: number;
  maxChars?: number;
}

export type InsertComposerResult =
  | { status: "inserted" }
  | { status: "unavailable" }
  | { status: "error"; message: string };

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

interface HostComposerLike {
  prompt?: string;
  insertText?: (text: string) => void;
  focus?: () => Promise<void>;
}

interface HostWithComposers {
  composers?: (filter: { agentId: string }) => readonly HostComposerLike[];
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
  const host = client as HostWithComposers | null | undefined;
  if (!host || typeof host.composers !== "function") {
    return { status: "unavailable" };
  }
  let composer: HostComposerLike | undefined;
  try {
    const list = host.composers({ agentId });
    composer = list?.[0];
  } catch (cause) {
    return { status: "error", message: cause instanceof Error ? cause.message : String(cause) };
  }
  if (!composer || typeof composer.insertText !== "function") {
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
