import type { Context, Hono } from "hono";
import { isLarkConfigured } from "../config.js";
import { LarkApiError, LarkPayloadTooLargeError } from "../lark/errors.js";
import type { LarkThreadMessage } from "../lark/types.js";
import { authorizeProactive, type ProactiveDeps } from "./proactive.js";

export const DEFAULT_THREAD_LIMIT = 100;
export const MAX_THREAD_LIMIT = 200;
const SAFE_PATH_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

export function isSafePathToken(value: string): boolean {
  if (!SAFE_PATH_TOKEN.test(value)) return false;
  return !value.includes("..");
}

export function parseThreadLimit(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return DEFAULT_THREAD_LIMIT;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return undefined;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(value) || value < 1) return undefined;
  return Math.min(value, MAX_THREAD_LIMIT);
}

function parseResourceType(raw: string | undefined): "image" | "file" | undefined {
  const value = raw === undefined || raw.trim() === "" ? "image" : raw.trim();
  if (value === "image" || value === "file") return value;
  return undefined;
}

function threadChatAllowed(allowedChats: string[], messages: LarkThreadMessage[]): boolean {
  if (allowedChats.length === 0) return true;
  return messages.every((message) => !message.chatId || allowedChats.includes(message.chatId));
}

function toThreadJson(message: LarkThreadMessage) {
  return {
    message_id: message.messageId,
    root_id: message.rootId,
    parent_id: message.parentId,
    thread_id: message.threadId,
    chat_id: message.chatId,
    msg_type: message.msgType,
    create_time: message.createTime,
    sender_id: message.senderId,
    sender_type: message.senderType,
    text: message.text,
    image_keys: message.imageKeys,
    file_keys: message.fileKeys,
  };
}

function respondLarkFailure(c: Context, error: unknown) {
  if (error instanceof LarkPayloadTooLargeError) {
    return c.json({ ok: false, error: "payload_too_large" }, 413);
  }
  if (error instanceof LarkApiError) {
    return c.json(
      {
        ok: false,
        error: "lark_api_failed",
        ...(error.larkCode !== undefined ? { lark_code: error.larkCode } : {}),
      },
      error.status as 400,
    );
  }
  return c.json({ ok: false, error: "lark_api_failed" }, 502);
}

export function registerLarkReadRoutes(app: Hono, deps: ProactiveDeps): void {
  app.get("/v1/lark/threads/:threadId/messages", async (c) => {
    const auth = authorizeProactive(deps.config, c.req.header("authorization"));
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status);
    if (!isLarkConfigured(deps.config)) {
      return c.json({ ok: false, error: "lark_not_configured" }, 503);
    }

    const threadId = c.req.param("threadId");
    if (!isSafePathToken(threadId)) return c.json({ ok: false, error: "invalid_thread_id" }, 400);

    const limit = parseThreadLimit(c.req.query("limit"));
    if (limit === undefined) return c.json({ ok: false, error: "invalid_limit" }, 400);

    try {
      const page = await deps.lark.listThreadMessages(threadId, limit);
      if (!threadChatAllowed(deps.config.allowedChats, page.messages)) {
        return c.json({ ok: false, error: "chat_not_allowed" }, 403);
      }
      return c.json({
        ok: true,
        thread_id: threadId,
        has_more: page.hasMore,
        messages: page.messages.map(toThreadJson),
      });
    } catch (error) {
      deps.logger.error({ err: error }, "failed to list Lark thread messages");
      return respondLarkFailure(c, error);
    }
  });

  app.get("/v1/lark/messages/:messageId/resources/:fileKey", async (c) => {
    const auth = authorizeProactive(deps.config, c.req.header("authorization"));
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status);
    if (!isLarkConfigured(deps.config)) {
      return c.json({ ok: false, error: "lark_not_configured" }, 503);
    }

    const messageId = c.req.param("messageId");
    const fileKey = c.req.param("fileKey");
    if (!isSafePathToken(messageId) || !isSafePathToken(fileKey)) {
      return c.json({ ok: false, error: "invalid_resource" }, 400);
    }

    const type = parseResourceType(c.req.query("type"));
    if (!type) return c.json({ ok: false, error: "invalid_type" }, 400);

    try {
      const resource = await deps.lark.downloadMessageResource(messageId, fileKey, type);
      const contentType = resource.contentType.trim() || "application/octet-stream";
      return c.body(new Uint8Array(resource.bytes), 200, { "content-type": contentType });
    } catch (error) {
      deps.logger.error({ err: error }, "failed to download Lark message resource");
      return respondLarkFailure(c, error);
    }
  });
}
