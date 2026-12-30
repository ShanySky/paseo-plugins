import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const MOBILE_QUOTE_SOURCE_ID = "selection-v1";

export const quoteAttachmentItemSchema = z.object({
  id: z.string().min(1),
  identifier: z.string().min(1),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.string().url(),
  text: z.string(),
  resourceType: z.string().min(1),
});

export type QuoteAttachmentItem = z.infer<typeof quoteAttachmentItemSchema>;

/**
 * `@getpaseo/plugin@0.11.2`'s TypeScript declaration omits `permissions`, while
 * its runtime `defineRpc` spreads all fields verbatim and Paseo 0.23.0 reads
 * `permissions` on the contract. This narrow helper preserves `permissions`
 * without altering the package dependency version.
 */
function defineReadScopedRpc<
  Input extends z.ZodTypeAny,
  Output extends z.ZodTypeAny,
>(definition: {
  name: string;
  permissions: readonly string[];
  input: Input;
  output: Output;
}) {
  return defineRpc(definition as unknown as {
    name: string;
    input: Input;
    output: Output;
  }) as ReturnType<typeof defineRpc<Input, Output>> & {
    readonly permissions: readonly string[];
  };
}

export const quoteAttachmentSearchRpc = defineReadScopedRpc({
  name: "quote.attachments.search",
  permissions: ["workspace.read"],
  input: z.object({
    query: z.string(),
  }),
  output: z.object({
    items: z.array(quoteAttachmentItemSchema),
  }),
});

export const mobileImageModeSchema = z.enum(["thumb", "full"]);
export type MobileImageMode = z.infer<typeof mobileImageModeSchema>;

export const mobileImageReasonSchema = z.enum([
  "ok",
  "too_large",
  "too_many_pixels",
  "unsupported",
  "not_found",
  "unauthorized",
  "error",
]);
export type MobileImageReason = z.infer<typeof mobileImageReasonSchema>;

export const mobileImageRpc = defineReadScopedRpc({
  name: "quote.image",
  permissions: ["workspace.read"],
  input: z
    .object({
      agentId: z.string().min(1),
      messageId: z.string().min(1).optional(),
      clientMessageId: z.string().min(1).optional(),
      imageId: z.string().min(1).optional(),
      imageIndex: z.number().int().min(0).max(64).optional(),
      mode: mobileImageModeSchema.default("thumb"),
    })
    .refine((value) => Boolean(value.messageId || value.clientMessageId), {
      message: "Missing message selector",
    })
    .refine((value) => value.imageId !== undefined || value.imageIndex !== undefined, {
      message: "Missing image selector",
    }),
  output: z.object({
    dataUri: z.string().nullable(),
    mime: z.string().nullable(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    bytes: z.number().int().nonnegative().nullable(),
    reason: mobileImageReasonSchema,
    error: z.string().nullable(),
  }),
});

export type MobileImageInput = z.infer<typeof mobileImageRpc.input>;
export type MobileImageOutput = z.infer<typeof mobileImageRpc.output>;
