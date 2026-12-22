import { isAgyProvider, normalizeProviderBase } from "../shared/contracts.js";

export const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

export interface AgentPersistenceLike {
  provider: string;
  sessionId: string;
  metadata?: Record<string, unknown> | null;
}

export interface AgentSnapshotLike {
  id: string;
  provider: string;
  persistence: AgentPersistenceLike | null | undefined;
}

export type ConversationIdResolution =
  | { kind: "ok"; conversationId: string }
  | { kind: "waiting_persistence" }
  | { kind: "not_agy" }
  | { kind: "conflict"; reason: string };

type EnvelopeResult =
  | { kind: "ok"; id: string }
  | { kind: "empty" }
  | { kind: "conflict"; reason: string }
  | { kind: "invalid"; reason: string };

export function isSafeConversationId(id: string): boolean {
  if (typeof id !== "string") return false;
  if (id === "." || id === ".." || id.includes("/") || id.includes("\\") || id.includes("\0")) {
    return false;
  }
  return SAFE_CONVERSATION_ID_RE.test(id);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractFromPluginEnvelope(envelope: unknown): EnvelopeResult {
  if (!isPlainRecord(envelope)) {
    return { kind: "invalid", reason: "envelope_not_object" };
  }
  if (envelope.version !== 1) {
    return { kind: "invalid", reason: "unsupported_envelope_version" };
  }
  if (!isPlainRecord(envelope.data)) {
    return { kind: "invalid", reason: "envelope_data_not_object" };
  }

  const sessionId =
    typeof envelope.data.sessionId === "string" && envelope.data.sessionId.trim().length > 0
      ? envelope.data.sessionId.trim()
      : undefined;
  const conversationId =
    typeof envelope.data.conversationId === "string" &&
    envelope.data.conversationId.trim().length > 0
      ? envelope.data.conversationId.trim()
      : undefined;

  if (sessionId && conversationId && sessionId !== conversationId) {
    return { kind: "conflict", reason: "envelope_field_mismatch" };
  }

  const candidate = sessionId ?? conversationId;
  if (!candidate) {
    return { kind: "empty" };
  }
  if (!isSafeConversationId(candidate)) {
    return { kind: "invalid", reason: "unsafe_envelope_id" };
  }
  return { kind: "ok", id: candidate };
}

export function extractAgyConversationId(
  agent: AgentSnapshotLike | null | undefined,
  expectedAgentId: string,
): ConversationIdResolution {
  if (!agent || agent.id !== expectedAgentId || !isAgyProvider(agent.provider)) {
    return { kind: "not_agy" };
  }

  const persistence = agent.persistence;
  if (!persistence) {
    return { kind: "waiting_persistence" };
  }

  const agentBase = normalizeProviderBase(agent.provider);
  const persistenceBase = normalizeProviderBase(persistence.provider);
  if (!isAgyProvider(persistence.provider) || persistenceBase !== agentBase) {
    return { kind: "conflict", reason: "provider_mismatch" };
  }

  let metadataId: string | undefined;
  const rawMetadataEnvelope = isPlainRecord(persistence.metadata)
    ? persistence.metadata.pluginProviderPersistence
    : undefined;
  if (rawMetadataEnvelope !== undefined && rawMetadataEnvelope !== null) {
    const parsed = extractFromPluginEnvelope(rawMetadataEnvelope);
    if (parsed.kind === "conflict" || parsed.kind === "invalid") {
      return { kind: "conflict", reason: `metadata_${parsed.reason}` };
    }
    if (parsed.kind === "ok") {
      metadataId = parsed.id;
    }
  }

  let envelopeSessionId: string | undefined;
  let rawSessionId: string | undefined;
  if (typeof persistence.sessionId === "string") {
    const trimmed = persistence.sessionId.trim();
    if (trimmed.startsWith("plugin:")) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(trimmed.slice("plugin:".length));
      } catch {
        return { kind: "conflict", reason: "session_envelope_json_invalid" };
      }
      const parsed = extractFromPluginEnvelope(decoded);
      if (parsed.kind === "conflict" || parsed.kind === "invalid") {
        return { kind: "conflict", reason: `session_${parsed.reason}` };
      }
      if (parsed.kind === "ok") {
        envelopeSessionId = parsed.id;
      }
    } else if (trimmed.length > 0) {
      rawSessionId = trimmed;
    }
  }

  if (metadataId && envelopeSessionId && metadataId !== envelopeSessionId) {
    return { kind: "conflict", reason: "envelope_mismatch" };
  }

  const preferredId = metadataId ?? envelopeSessionId;
  if (preferredId) {
    return { kind: "ok", conversationId: preferredId };
  }

  if (rawSessionId !== undefined) {
    if (!isSafeConversationId(rawSessionId)) {
      return { kind: "conflict", reason: "unsafe_raw_session_id" };
    }
    return { kind: "ok", conversationId: rawSessionId };
  }

  return { kind: "waiting_persistence" };
}
