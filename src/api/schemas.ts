import { z } from "zod";

/** Raw mention list; handlers trim, drop empties, dedupe, and cap unique ids. */
export const mentionUserIdsSchema = z.array(z.string().max(128)).max(40).optional();

export const runEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("progress"), seq: z.number().int().positive(), text: z.string().max(4000) }),
  z.object({ type: z.literal("delta"), seq: z.number().int().positive(), markdown: z.string().max(30_000) }),
  z.object({
    type: z.literal("final"),
    seq: z.number().int().positive(),
    markdown: z.string().max(30_000),
    mention_user_ids: mentionUserIdsSchema,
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

export const proactiveImageJsonSchema = z.object({
  content_base64: z.string().min(1),
  filename: z.string().min(1).max(255).optional(),
  content_type: z.string().min(1).max(128).optional(),
});

export const proactiveMessageSchema = z.object({
  chat_id: z.string().min(1).max(128).optional(),
  reply_to_message_id: z.string().min(1).max(128).optional(),
  reply_in_thread: z.boolean().optional(),
  markdown: z.string().max(30_000).optional(),
  image_keys: z.array(z.string().min(1).max(256)).max(10).optional(),
  mention_user_ids: mentionUserIdsSchema,
});

export type RunEvent = z.infer<typeof runEventSchema>;
export type NotifyBody = z.infer<typeof notifySchema>;
export type ProactiveImageJson = z.infer<typeof proactiveImageJsonSchema>;
export type ProactiveMessageBody = z.infer<typeof proactiveMessageSchema>;
