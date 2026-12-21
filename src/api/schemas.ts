import { z } from "zod";

export const runEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("progress"), seq: z.number().int().positive(), text: z.string().max(4000) }),
  z.object({ type: z.literal("delta"), seq: z.number().int().positive(), markdown: z.string().max(30_000) }),
  z.object({
    type: z.literal("final"),
    seq: z.number().int().positive(),
    markdown: z.string().max(30_000),
  }),
  z.object({
    type: z.literal("error"),
    seq: z.number().int().positive(),
    message: z.string().max(4000),
    retryable: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("no_reply"),
    seq: z.number().int().positive(),
    reason: z.string().max(4000).optional(),
  }),
]);

export const notifySchema = z.object({
  alias: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/),
  markdown: z.string().min(1).max(30_000),
  open_scope: z.boolean().optional(),
});

export type RunEvent = z.infer<typeof runEventSchema>;
export type NotifyBody = z.infer<typeof notifySchema>;
