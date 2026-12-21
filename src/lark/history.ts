import { contextMessageText, extractPostText, type Mention } from "./content.js";
import type { LarkHistoryMessage } from "./types.js";

export { extractPostText };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function mentionsFromUnknown(value: unknown): Mention[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const record = asRecord(item);
    if (!record) return {};
    const id = record.id;
    return {
      key: asString(record.key) || undefined,
      name: asString(record.name) || undefined,
      id: typeof id === "string" ? id : (asRecord(id) as Mention["id"]),
    };
  });
}

export function parseLarkMessageContent(msgType: string, content: string, mentions: Mention[] = []): string {
  return contextMessageText(msgType, content, mentions);
}

export function parseCreateTimeMs(value: unknown): number {
  const raw = typeof value === "number" ? value : Number.parseInt(asString(value) || "0", 10);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw < 1_000_000_000_000 ? raw * 1000 : raw;
}

export function parseHistoryItems(items: unknown): LarkHistoryMessage[] {
  if (!Array.isArray(items)) return [];
  const parsed: LarkHistoryMessage[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (!record || record.deleted === true) continue;
    const messageId = asString(record.message_id);
    if (!messageId) continue;
    const sender = asRecord(record.sender);
    const body = asRecord(record.body);
    const mentions = mentionsFromUnknown(record.mentions);
    const text = parseLarkMessageContent(asString(record.msg_type), asString(body?.content), mentions);
    if (!text) continue;
    parsed.push({
      messageId,
      senderId: asString(sender?.id),
      senderType: asString(sender?.sender_type) || "user",
      text,
      createTimeMs: parseCreateTimeMs(record.create_time),
    });
  }
  return parsed;
}

export function chronologicalHistory(messages: LarkHistoryMessage[]): LarkHistoryMessage[] {
  return [...messages].reverse();
}
