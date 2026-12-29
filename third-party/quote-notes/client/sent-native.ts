import { z } from "zod";
import { resolveModuleIds } from "./host-draft-bridge";

export const SENT_MODULES = {
  message: ["UserMessage", "AssistantMessage", "MessageOuterSpacingProvider", "STREAM_METADATA_FONT_SIZE"],
  attachment: ["AttachmentPill", "AttachmentFrame", "AttachmentLabel", "AttachmentThumbnail"],
};
export const COMPACT_SENT_MODULES = {
  message: ["UserMessage", "AssistantMessage", "MessageOuterSpacingProvider", "STREAM_METADATA_FONT_SIZE"],
  compact: ["CompactMessageAttachments"],
};
const callable = z.custom<(...args: unknown[]) => unknown>((value) => typeof value === "function");
const memo = z.object({ $$typeof: z.custom<symbol>((value) => value === Symbol.for("react.memo")), type: callable });
const reference = z.custom<object>((value) => typeof value === "object" && value !== null);

export type SentNative = Readonly<{
  kind?: "legacy" | "compact";
  user: object;
  frame?: unknown;
  label?: unknown;
  compact?: unknown;
}>;

export function inspectSentNative(message: unknown, attachment: unknown): Readonly<{ kind: "legacy"; user: object; frame: unknown; label: unknown }> {
  const messageModule = z.object({ UserMessage: reference, AssistantMessage: z.unknown(),
    MessageOuterSpacingProvider: callable, STREAM_METADATA_FONT_SIZE: z.number() }).parse(message);
  const user = memo.parse(messageModule.UserMessage);
  const pills = z.object({ AttachmentFrame: callable, AttachmentLabel: callable, AttachmentPill: callable, AttachmentThumbnail: callable }).parse(attachment);
  const signatures: [Function, string[]][] = [
    [user.type, ["serverId", "agentId", "messageId", "message", "images", "attachments", "isPending", "user-message", "user-message-trailing-row"]],
    [pills.AttachmentFrame, ["onPress", "accessibilityLabel", "testID", "children"]],
    [pills.AttachmentLabel, ["icon", "title", "subtitle"]],
  ];
  if (!signatures.every(([component, terms]) => terms.every((term) => Function.prototype.toString.call(component).includes(term)))) {
    throw new Error("Paseo 原生消息组件已变化，保留原生附件。");
  }
  return { kind: "legacy", user: messageModule.UserMessage, frame: pills.AttachmentFrame, label: pills.AttachmentLabel };
}

export function inspectCompactSentNative(message: unknown, compactModule: unknown): Readonly<{ kind: "compact"; user: object; compact: unknown }> {
  const messageModule = z.object({ UserMessage: reference, AssistantMessage: z.unknown(),
    MessageOuterSpacingProvider: callable, STREAM_METADATA_FONT_SIZE: z.number() }).parse(message);
  const user = memo.parse(messageModule.UserMessage);
  const compact = z.object({ CompactMessageAttachments: callable }).parse(compactModule);
  const signatures: [Function, string[]][] = [
    [user.type, ["serverId", "agentId", "messageId", "message", "images", "attachments", "isPending", "user-message", "user-message-trailing-row"]],
    [compact.CompactMessageAttachments, ["images", "attachments", "CompactAttachments"]],
  ];
  if (!signatures.every(([component, terms]) => terms.every((term) => Function.prototype.toString.call(component).includes(term)))) {
    throw new Error("Paseo 原生消息组件已变化，保留原生附件。");
  }
  return { kind: "compact", user: messageModule.UserMessage, compact: compact.CompactMessageAttachments };
}

export async function discoverSentNative(signal: AbortSignal): Promise<SentNative> {
  const requireModule = callable.parse(Reflect.get(globalThis, "__r"));
  const base = new URL(window.location.href);
  let resolvedError: unknown = null;
  let lastError: unknown = null;
  for (const script of document.scripts) {
    if (!script.src) continue;
    const url = new URL(script.src, base);
    if (url.protocol !== base.protocol || url.host !== base.host) continue;
    const response = await fetch(url.href, { signal });
    if (!response.ok) continue;
    const source = await response.text();
    if (signal.aborted) throw new Error("引用插件已关闭。");
    if (!source.includes("MessageOuterSpacingProvider")) continue;
    let compactIds: Record<string, number> | null = null;
    try {
      compactIds = resolveModuleIds(source, COMPACT_SENT_MODULES);
    } catch (compactResolveError) {
      lastError ??= compactResolveError;
    }
    if (compactIds) {
      try {
        return inspectCompactSentNative(requireModule(compactIds.message), requireModule(compactIds.compact));
      } catch (compactInspectError) {
        resolvedError = compactInspectError;
      }
    }
    let legacyIds: Record<string, number> | null = null;
    try {
      legacyIds = resolveModuleIds(source, SENT_MODULES);
    } catch (legacyResolveError) {
      if (!compactIds) lastError = legacyResolveError;
      continue;
    }
    try {
      return inspectSentNative(requireModule(legacyIds.message), requireModule(legacyIds.attachment));
    } catch (legacyInspectError) {
      resolvedError ??= legacyInspectError;
      continue;
    }
  }
  if (resolvedError) throw resolvedError;
  if (lastError) throw lastError;
  throw new Error("未找到 Paseo 原生消息组件，保留原生附件。");
}
