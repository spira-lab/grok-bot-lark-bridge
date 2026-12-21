import { extractText, type Mention } from "./normalize.js";
import type { LarkHistoryMessage } from "./types.js";

const POST_LOCALES = ["zh_cn", "en_us", "ja_jp", "zh_hk", "zh_tw"] as const;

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

function collectPostText(node: unknown, out: string[]): void {
  if (node == null) return;
  if (typeof node === "string") {
    if (node.trim()) out.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectPostText(item, out);
    return;
  }
  const record = asRecord(node);
  if (!record) return;
  if (typeof record.title === "string" && record.title.trim()) out.push(record.title);
  if (typeof record.text === "string" && record.text.trim()) out.push(record.text);
  if (record.content !== undefined) collectPostText(record.content, out);
}

export function extractPostText(content: string): string {
  try {
    const parsed = JSON.parse(content) as unknown;
    const record = asRecord(parsed);
    const localeBody = record
      ? POST_LOCALES.map((locale) => record[locale]).find((value) => value !== undefined)
      : undefined;
    const parts: string[] = [];
    collectPostText(localeBody ?? parsed, parts);
    return parts.join(" ").replace(/\s+/g, " ").trim();
  } catch {
    return content.replace(/\s+/g, " ").trim();
  }
}

export function parseLarkMessageContent(msgType: string, content: string, mentions: Mention[] = []): string {
  if (!content) return "";
  if (msgType === "text" || msgType === "") {
    return extractText(content, mentions);
  }
  if (msgType === "post") {
    let text = extractPostText(content);
    for (const mention of mentions) {
      if (mention.key) text = text.replaceAll(mention.key, mention.name ? `@${mention.name}` : "").trim();
    }
    return text.replace(/\s+/g, " ").trim();
  }
  return "";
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
