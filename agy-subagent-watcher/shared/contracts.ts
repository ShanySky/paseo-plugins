import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const subagentStepTypeSchema = z.enum(["tool", "thinking", "text", "error"]);
export type SubagentStepType = z.infer<typeof subagentStepTypeSchema>;

export const subagentStepSchema = z.object({
  id: z.string(),
  type: subagentStepTypeSchema,
  name: z.string().optional(),
  summary: z.string(),
  detail: z.string().optional(),
  timestamp: z.string().optional(),
});
export type SubagentStep = z.infer<typeof subagentStepSchema>;

export const subagentStatusSchema = z.enum(["running", "done", "error"]);
export type SubagentStatus = z.infer<typeof subagentStatusSchema>;

export const subagentStateSchema = z.object({
  id: z.string(),
  parentId: z.string(),
  label: z.string(),
  model: z.string().optional(),
  status: subagentStatusSchema,
  startedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  currentAction: z.string().optional(),
  steps: z.array(subagentStepSchema),
});
export type SubagentState = z.infer<typeof subagentStateSchema>;

export const watchStatusSchema = z.enum(["active", "waiting_log", "no_local_log"]);
export type WatchStatus = z.infer<typeof watchStatusSchema>;

export const watchSnapshotEventSchema = z.object({
  status: watchStatusSchema,
  subagents: z.array(subagentStateSchema),
});
export type WatchSnapshotEvent = z.infer<typeof watchSnapshotEventSchema>;

export const watchSubagentsSub = defineSubscription({
  name: "agy-subagents.watch",
  input: z.object({
    agentId: z.string().min(1),
  }),
  event: watchSnapshotEventSchema,
});

export function normalizeProviderBase(provider: string | null | undefined): string {
  if (typeof provider !== "string") return "";
  const trimmed = provider.trim().toLowerCase();
  if (trimmed.length === 0) return "";
  const slashIndex = trimmed.indexOf("/");
  return slashIndex === -1 ? trimmed : trimmed.slice(0, slashIndex);
}

export function isAgyProvider(provider: string | null | undefined): boolean {
  const base = normalizeProviderBase(provider);
  return base.length > 0 && base.includes("antigravity");
}
