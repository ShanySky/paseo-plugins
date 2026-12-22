import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const dropServerStatusSchema = z.object({
  running: z.boolean(),
  port: z.number().int().nullable(),
  resolvedHost: z.string().nullable(),
  hostError: z.string().nullable(),
  activeLinkCount: z.number().int().nonnegative(),
});

export type DropServerStatus = z.output<typeof dropServerStatusSchema>;

export const getDropServerStatusRpc = defineRpc({
  name: "mobile-file-drop.status",
  input: z.object({}),
  output: dropServerStatusSchema,
});

export const stopDropServerRpc = defineRpc({
  name: "mobile-file-drop.stop",
  input: z.object({}),
  output: z.object({
    stopped: z.boolean(),
  }),
});
