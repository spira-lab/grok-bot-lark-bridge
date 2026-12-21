import type { LarkEventEnvelope, NormalizedMessage } from "./types.js";

export type Mention = {
  key?: string;
  name?: string;
  id?: { open_id?: string; user_id?: string } | string;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function extractText(content: string, mentions: Mention[]): string {
  let text = content;
  try {
    const parsed = JSON.parse(content) as { text?: string };
    if (typeof parsed.text === "string") text = parsed.text;
  } catch {
    // content may already be plain text
  }
  for (const mention of mentions) {
    if (mention.key) {
      text = text.replaceAll(mention.key, "").trim();
    }
  }
  return text.replace(/\s+/g, " ").trim();
}

export function normalizeMessageEvent(envelope: LarkEventEnvelope, botOpenId: string): NormalizedMessage | undefined {
  const eventType = envelope.header?.event_type;
  if (eventType && eventType !== "im.message.receive_v1") return undefined;
  const event = envelope.event;
  if (!event) return undefined;

  const message = asRecord(event.message) ?? event;
  const sender = asRecord(event.sender);
  const senderId = asRecord(sender?.sender_id);
  const mentions = Array.isArray(message.mentions) ? (message.mentions as Mention[]) : [];
  const chatTypeRaw = asString(message.chat_type);
  const chatType = chatTypeRaw === "p2p" ? "p2p" : "group";
  const senderOpenId = asString(senderId?.open_id) || asString(sender?.open_id);
  const text = extractText(asString(message.content), mentions);
  const mentionedBot = mentions.some((mention) => {
    const openId = typeof mention.id === "string" ? mention.id : mention.id?.open_id;
    if (botOpenId && openId) return openId === botOpenId;
    return Boolean(mention.key);
  });
  const mentionAll = mentions.some((mention) => mention.key === "@_all" || mention.name === "all");
  const createTimeMs = Number.parseInt(asString(message.create_time) || envelope.header?.create_time || "0", 10);

  const eventId = envelope.header?.event_id || asString(message.message_id);
  const messageId = asString(message.message_id);
  const chatId = asString(message.chat_id);
  if (!eventId || !messageId || !chatId) return undefined;

  return {
    kind: "message",
    eventId,
    messageId,
    chatId,
    chatType,
    threadId: asString(message.thread_id) || null,
    rootId: asString(message.root_id) || null,
    senderOpenId,
    senderType: asString(sender?.sender_type) || "user",
    text,
    mentionedBot: chatType === "p2p" ? true : mentionedBot,
    mentionAll,
    createTimeMs: Number.isFinite(createTimeMs) ? createTimeMs : Date.now(),
  };
}

export function scopeKeyFor(message: NormalizedMessage): string {
  if (message.threadId) return `im:${message.chatId}:${message.threadId}`;
  return `im:${message.chatId}`;
}
