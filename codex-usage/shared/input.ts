import { z } from "zod";

export const codexUsageInputSchema = z
  .object({
    codexHome: z.string().min(1),
    accountKey: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
    mode: z.enum(["auth", "sessions"]).default("auth"),
  })
  .strict();

export type CodexUsageInput = z.infer<typeof codexUsageInputSchema>;
