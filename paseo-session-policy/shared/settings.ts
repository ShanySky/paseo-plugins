import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const sessionPolicySettingsSchema = z.object({
  /** When true, auto-detaches non-background child agents created in a different workspace from their parent. */
  autoDetachSubagents: z.boolean().catch(true),
  /** When true, blocks Paseo worktree workspace/worktree creation while leaving terminal git worktree add unaffected. */
  blockWorktreeWorkspace: z.boolean().catch(true),
  /** When true, injects interactive routing, interrupt collaboration, and heartbeat recall guidance. */
  injectRoutingGuidance: z.boolean().catch(true),
  /** When true, allows parent sessions to clear normal finished attention indicators via mark_agent_read. */
  enableMarkAgentRead: z.boolean().catch(true),
});

export type SessionPolicyPreferences = z.output<typeof sessionPolicySettingsSchema>;

export const SESSION_POLICY_DEFAULTS: Readonly<SessionPolicyPreferences> = {
  autoDetachSubagents: true,
  blockWorktreeWorkspace: true,
  injectRoutingGuidance: true,
  enableMarkAgentRead: true,
};

export const SESSION_POLICY_SETTINGS = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: sessionPolicySettingsSchema,
});

/**
 * Normalizes raw stored settings into a complete preferences object, falling back
 * to `SESSION_POLICY_DEFAULTS` for missing or invalid fields.
 */
export function parseSessionPolicySettings(raw: unknown): SessionPolicyPreferences {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return sessionPolicySettingsSchema.parse(raw);
  }
  return { ...SESSION_POLICY_DEFAULTS };
}
