import { z } from "zod";
import { getSameOriginHostScriptUrls, loadHostBundle } from "./host-bundle-cache";
import { resolveModuleIds } from "./host-draft-bridge";

export const SENT_MODULES = {
  message: ["UserMessage", "AssistantMessage", "MessageOuterSpacingProvider", "STREAM_METADATA_FONT_SIZE"],
  attachment: ["AttachmentPill", "AttachmentFrame", "AttachmentLabel", "AttachmentThumbnail"],
};
export const COMPACT_SENT_MODULES = {
  message: ["UserMessage", "AssistantMessage", "MessageOuterSpacingProvider", "STREAM_METADATA_FONT_SIZE"],
  compact: ["CompactMessageAttachments"],
};
export const OPTIONAL_SENT_CHIP_MODULES = {
  chip: ["AttachmentChip"],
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
  chip?: unknown;
}>;

const LEGACY_USER_TERMS = ["serverId", "agentId", "messageId", "message", "images", "attachments", "isPending", "user-message", "user-message-trailing-row"];
const SHELL_USER_TERMS = ["author", "images", "attachments", "isPending"];

function matchesCompactUserComponent(component: Function): boolean {
  const source = Function.prototype.toString.call(component);
  if (LEGACY_USER_TERMS.every((term) => source.includes(term))) return true;
  return SHELL_USER_TERMS.every((term) => source.includes(term))
    && (source.includes("isFirstInGroup") || source.includes("isLastInGroup"));
}

function inspectOptionalAttachmentChip(chipModule: unknown): unknown {
  if (!chipModule || typeof chipModule !== "object") return undefined;
  const parsed = z.object({ AttachmentChip: callable }).safeParse(chipModule);
  if (!parsed.success) return undefined;
  const source = Function.prototype.toString.call(parsed.data.AttachmentChip);
  if (!["entry", "onOpen", "hidden"].every((term) => source.includes(term))) return undefined;
  return parsed.data.AttachmentChip;
}

export function inspectSentNative(message: unknown, attachment: unknown): Readonly<{ kind: "legacy"; user: object; frame: unknown; label: unknown }> {
  const messageModule = z.object({ UserMessage: reference, AssistantMessage: z.unknown(),
    MessageOuterSpacingProvider: callable, STREAM_METADATA_FONT_SIZE: z.number() }).parse(message);
  const user = memo.parse(messageModule.UserMessage);
  const pills = z.object({ AttachmentFrame: callable, AttachmentLabel: callable, AttachmentPill: callable, AttachmentThumbnail: callable }).parse(attachment);
  const signatures: [Function, string[]][] = [
    [user.type, LEGACY_USER_TERMS],
    [pills.AttachmentFrame, ["onPress", "accessibilityLabel", "testID", "children"]],
    [pills.AttachmentLabel, ["icon", "title", "subtitle"]],
  ];
  if (!signatures.every(([component, terms]) => terms.every((term) => Function.prototype.toString.call(component).includes(term)))) {
    throw new Error("Paseo 原生消息组件已变化，保留原生附件。");
  }
  return { kind: "legacy", user: messageModule.UserMessage, frame: pills.AttachmentFrame, label: pills.AttachmentLabel };
}

export function inspectCompactSentNative(
  message: unknown,
  compactModule: unknown,
  chipModule?: unknown,
): Readonly<{ kind: "compact"; user: object; compact: unknown; chip?: unknown }> {
  const messageModule = z.object({ UserMessage: reference, AssistantMessage: z.unknown(),
    MessageOuterSpacingProvider: callable, STREAM_METADATA_FONT_SIZE: z.number() }).parse(message);
  const user = memo.parse(messageModule.UserMessage);
  const compact = z.object({ CompactMessageAttachments: callable }).parse(compactModule);
  const compactSource = Function.prototype.toString.call(compact.CompactMessageAttachments);
  if (
    !matchesCompactUserComponent(user.type) ||
    !["images", "attachments", "CompactAttachments"].every((term) => compactSource.includes(term))
  ) {
    throw new Error("Paseo 原生消息组件已变化，保留原生附件。");
  }
  const chip = inspectOptionalAttachmentChip(chipModule);
  return chip
    ? { kind: "compact", user: messageModule.UserMessage, compact: compact.CompactMessageAttachments, chip }
    : { kind: "compact", user: messageModule.UserMessage, compact: compact.CompactMessageAttachments };
}

export async function discoverSentNative(signal: AbortSignal): Promise<SentNative> {
  const requireModule = callable.parse(Reflect.get(globalThis, "__r"));
  const urls = getSameOriginHostScriptUrls();
  let resolvedError: unknown = null;
  let lastError: unknown = null;
  for (const url of urls) {
    const bundle = await loadHostBundle(url, signal, "引用插件已关闭。");
    if (!bundle) continue;
    const { source } = bundle;
    if (!source.includes("MessageOuterSpacingProvider")) continue;
    let compactIds: Record<string, number> | null = null;
    try {
      compactIds = resolveModuleIds(source, COMPACT_SENT_MODULES);
    } catch (compactResolveError) {
      lastError ??= compactResolveError;
    }
    if (compactIds) {
      let chipModule: unknown;
      try {
        const chipIds = resolveModuleIds(source, OPTIONAL_SENT_CHIP_MODULES);
        chipModule = requireModule(chipIds.chip);
      } catch {
        chipModule = undefined;
      }
      try {
        return inspectCompactSentNative(requireModule(compactIds.message), requireModule(compactIds.compact), chipModule);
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
