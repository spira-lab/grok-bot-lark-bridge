import type { Context, Hono } from "hono";
import { parseBearer, timingSafeEqualString } from "../auth/hmac.js";
import { isLarkConfigured, isProactiveConfigured, type BridgeConfig } from "../config.js";
import type { LarkClient } from "../lark/types.js";
import type { Logger } from "../logger.js";
import type { SqliteStore } from "../store/sqlite.js";
import { parseMentionUserIds } from "../lark/mentions.js";
import { proactiveImageJsonSchema, proactiveMessageSchema } from "./schemas.js";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_JSON_BYTES = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8_192;
const RAW_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export type ProactiveDeps = {
  config: BridgeConfig;
  store: SqliteStore;
  logger: Logger;
  lark: LarkClient;
};

export function registerProactiveRoutes(app: Hono, deps: ProactiveDeps): void {
  app.post("/v1/lark/images", async (c) => {
    const auth = authorizeProactive(deps.config, c.req.header("authorization"));
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status);
    if (!isLarkConfigured(deps.config)) {
      return c.json({ ok: false, error: "lark_not_configured" }, 503);
    }

    const contentType = mediaType(c.req.header("content-type"));
    try {
      if (contentType === "application/json") {
        return await uploadJsonImage(c, deps);
      }
      if (RAW_IMAGE_TYPES.has(contentType)) {
        return await uploadRawImage(c, deps, contentType);
      }
      return c.json({ ok: false, error: "unsupported_content_type" }, 400);
    } catch (error) {
      deps.logger.error({ err: error }, "failed to upload Lark image");
      return c.json({ ok: false, error: "lark_upload_failed" }, 502);
    }
  });

  app.post("/v1/lark/messages", async (c) => {
    const auth = authorizeProactive(deps.config, c.req.header("authorization"));
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status);
    if (!isLarkConfigured(deps.config)) {
      return c.json({ ok: false, error: "lark_not_configured" }, 503);
    }

    const rawBody = await readBinary(c.req.raw, 256 * 1024);
    if (rawBody === undefined) return c.json({ ok: false, error: "payload_too_large" }, 413);

    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return c.json({ ok: false, error: "invalid_json" }, 400);
    }
    const parsed = proactiveMessageSchema.safeParse(json);
    if (!parsed.success) return c.json({ ok: false, error: "invalid_message" }, 400);

    const chatId = parsed.data.chat_id?.trim() || undefined;
    const replyTo = parsed.data.reply_to_message_id?.trim() || undefined;
    const markdown = parsed.data.markdown?.trim() || undefined;
    const imageKeys = (parsed.data.image_keys ?? []).map((key) => key.trim()).filter(Boolean);
    const mentions = parseMentionUserIds(parsed.data.mention_user_ids);
    if (!mentions.ok) return c.json({ ok: false, error: "invalid_message" }, 400);

    if (!chatId && !replyTo) {
      return c.json({ ok: false, error: "missing_target" }, 400);
    }
    if (!markdown && imageKeys.length === 0) {
      return c.json({ ok: false, error: "missing_content" }, 400);
    }

    const allowed = enforceChatAllowlist(deps, chatId, replyTo);
    if (!allowed.ok) return c.json({ ok: false, error: allowed.error }, allowed.status);

    const replyInThread = parsed.data.reply_in_thread ?? Boolean(replyTo);
    const messageIds: string[] = [];

    try {
      if (markdown) {
        if (replyTo) {
          messageIds.push(...(await deps.lark.replyText(replyTo, markdown, replyInThread, mentions.ids)));
        } else if (chatId) {
          messageIds.push(...(await deps.lark.sendText(chatId, markdown, undefined, mentions.ids)));
        }
      }

      const imageReplyTarget = replyTo ?? (replyInThread && markdown ? messageIds[0] : undefined);
      for (const imageKey of imageKeys) {
        if (imageReplyTarget) {
          const id = await deps.lark.replyImage(imageReplyTarget, imageKey, replyTo ? replyInThread : true);
          if (id) messageIds.push(id);
        } else if (chatId) {
          const id = await deps.lark.sendImage(chatId, imageKey);
          if (id) messageIds.push(id);
        }
      }
    } catch (error) {
      deps.logger.error({ err: error }, "failed to deliver proactive Lark message");
      return c.json({ ok: false, error: "lark_send_failed" }, 502);
    }

    return c.json({ ok: true, message_ids: messageIds.filter(Boolean) });
  });
}

export function authorizeProactive(
  config: BridgeConfig,
  authorization: string | undefined,
): { ok: true } | { ok: false; status: 401 | 503; error: string } {
  if (!isProactiveConfigured(config)) {
    return { ok: false, status: 503, error: "proactive_api_disabled" };
  }
  const presented = parseBearer(authorization);
  if (!presented || !timingSafeEqualString(presented, config.proactiveToken)) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true };
}

function enforceChatAllowlist(
  deps: ProactiveDeps,
  chatId: string | undefined,
  replyTo: string | undefined,
): { ok: true } | { ok: false; status: 403; error: "chat_not_allowed" } {
  if (deps.config.allowedChats.length === 0) return { ok: true };
  const resolved = chatId ?? (replyTo ? deps.store.getChatIdByMessageId(replyTo) : undefined);
  if (!resolved || !deps.config.allowedChats.includes(resolved)) {
    return { ok: false, status: 403, error: "chat_not_allowed" };
  }
  return { ok: true };
}

async function uploadJsonImage(c: Context, deps: ProactiveDeps) {
  const rawBody = await readBinary(c.req.raw, MAX_IMAGE_JSON_BYTES);
  if (rawBody === undefined) return c.json({ ok: false, error: "payload_too_large" }, 413);

  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return c.json({ ok: false, error: "invalid_json" }, 400);
  }
  const parsed = proactiveImageJsonSchema.safeParse(json);
  if (!parsed.success) return c.json({ ok: false, error: "invalid_image" }, 400);

  const bytes = decodeBase64(parsed.data.content_base64);
  if (!bytes) return c.json({ ok: false, error: "invalid_image" }, 400);
  if (bytes.byteLength > MAX_IMAGE_BYTES) return c.json({ ok: false, error: "payload_too_large" }, 413);

  const filename = sanitizeFilename(parsed.data.filename ?? "image.png");
  const contentType = normalizeImageContentType(parsed.data.content_type ?? "image/png");
  if (!contentType) return c.json({ ok: false, error: "unsupported_content_type" }, 400);

  const imageKey = await deps.lark.uploadImage({ bytes, filename, contentType });
  if (!imageKey) return c.json({ ok: false, error: "lark_upload_failed" }, 502);
  return c.json({ image_key: imageKey });
}

async function uploadRawImage(c: Context, deps: ProactiveDeps, contentType: string) {
  const bytes = await readBinary(c.req.raw, MAX_IMAGE_BYTES);
  if (bytes === undefined) return c.json({ ok: false, error: "payload_too_large" }, 413);
  if (bytes.byteLength === 0) return c.json({ ok: false, error: "invalid_image" }, 400);

  const filename = sanitizeFilename(c.req.query("filename") || defaultFilename(contentType));
  const imageKey = await deps.lark.uploadImage({ bytes, filename, contentType });
  if (!imageKey) return c.json({ ok: false, error: "lark_upload_failed" }, 502);
  return c.json({ image_key: imageKey });
}

async function readBinary(request: Request, maxBytes: number): Promise<Buffer | undefined> {
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader) {
    const length = Number.parseInt(lengthHeader, 10);
    if (Number.isFinite(length) && length > maxBytes) return undefined;
  }
  const buffer = Buffer.from(await request.arrayBuffer());
  if (buffer.byteLength > maxBytes) return undefined;
  return buffer;
}

function mediaType(header: string | undefined): string {
  return (header ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function decodeBase64(value: string): Buffer | undefined {
  const trimmed = value.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
  if (!trimmed || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(trimmed, "base64");
  return bytes.byteLength > 0 ? bytes : undefined;
}

function sanitizeFilename(value: string): string {
  const base = value.replace(/\\/g, "/").split("/").pop()?.trim() || "image.png";
  return base.slice(0, 255);
}

function normalizeImageContentType(value: string): string | undefined {
  const type = mediaType(value);
  return RAW_IMAGE_TYPES.has(type) ? type : undefined;
}

function defaultFilename(contentType: string): string {
  if (contentType === "image/jpeg") return "image.jpg";
  if (contentType === "image/webp") return "image.webp";
  if (contentType === "image/gif") return "image.gif";
  return "image.png";
}
