import type { LarkThreadMessage } from "./types.js";

export type Mention = {
  key?: string;
  name?: string;
  id?: { open_id?: string; user_id?: string } | string;
};

export type ExtractedMessage = {
  text: string;
  imageKeys: string[];
  fileKeys: string[];
};

const POST_LOCALES = ["zh_cn", "en_us", "ja_jp", "zh_hk", "zh_tw"] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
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

type PostParts = {
  parts: string[];
  imageKeys: string[];
};

function mentionLabel(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

function collectPost(node: unknown, collected: PostParts): void {
  if (node == null) return;
  if (typeof node === "string") {
    if (node.trim()) collected.parts.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectPost(item, collected);
    return;
  }
  const record = asRecord(node);
  if (!record) return;
  if (typeof record.title === "string" && record.title.trim()) collected.parts.push(record.title);
  if (record.tag === "at") {
    const label = mentionLabel(asString(record.user_name) || asString(record.name));
    if (label) collected.parts.push(label);
  }
  if (typeof record.text === "string" && record.text.trim()) collected.parts.push(record.text);
  if (record.tag === "img") {
    const imageKey = asString(record.image_key).trim();
    if (imageKey) collected.imageKeys.push(imageKey);
  }
  if (record.content !== undefined) collectPost(record.content, collected);
}

function selectPostRoot(parsed: unknown): unknown {
  const record = asRecord(parsed);
  if (!record) return parsed;
  for (const locale of POST_LOCALES) {
    if (record[locale] !== undefined) return record[locale];
  }
  return parsed;
}

export function extractPostParts(content: string): { text: string; imageKeys: string[] } {
  try {
    const parsed = JSON.parse(content) as unknown;
    const collected: PostParts = { parts: [], imageKeys: [] };
    collectPost(selectPostRoot(parsed), collected);
    return {
      text: collected.parts.join(" ").replace(/\s+/g, " ").trim(),
      imageKeys: uniqueStrings(collected.imageKeys),
    };
  } catch {
    return { text: content.replace(/\s+/g, " ").trim(), imageKeys: [] };
  }
}

export function extractPostText(content: string): string {
  return extractPostParts(content).text;
}

function readRecord(content: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(content) as unknown);
  } catch {
    return undefined;
  }
}

function readKey(content: string, key: string): string {
  const value = readRecord(content)?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function isPostShape(record: Record<string, unknown>): boolean {
  if (typeof record.title === "string" || Array.isArray(record.content)) return true;
  return POST_LOCALES.some((locale) => record[locale] !== undefined);
}

function inferMsgType(content: string): string {
  const record = readRecord(content);
  if (!record) return "text";
  if (typeof record.text === "string") return "text";
  if (isPostShape(record)) return "post";
  if (typeof record.file_key === "string") return typeof record.image_key === "string" ? "media" : "file";
  if (typeof record.image_key === "string") return "image";
  return "text";
}

function applyPostMentions(text: string, mentions: Mention[]): string {
  let next = text;
  for (const mention of mentions) {
    if (mention.key) {
      next = next.replaceAll(mention.key, mention.name ? `@${mention.name}` : "").trim();
    }
  }
  return next.replace(/\s+/g, " ").trim();
}

export function extractLarkMessageParts(msgType: string, content: string, mentions: Mention[] = []): ExtractedMessage {
  const type = msgType || inferMsgType(content);
  if (!content) return { text: "", imageKeys: [], fileKeys: [] };

  if (type === "image") {
    const imageKey = readKey(content, "image_key");
    return { text: "", imageKeys: imageKey ? [imageKey] : [], fileKeys: [] };
  }

  if (type === "file" || type === "media") {
    const fileKey = readKey(content, "file_key");
    const imageKey = type === "media" ? readKey(content, "image_key") : "";
    return {
      text: "",
      imageKeys: imageKey ? [imageKey] : [],
      fileKeys: fileKey ? [fileKey] : [],
    };
  }

  if (type === "post") {
    const post = extractPostParts(content);
    return {
      text: applyPostMentions(post.text, mentions),
      imageKeys: post.imageKeys,
      fileKeys: [],
    };
  }

  if (type === "text") {
    return { text: extractText(content, mentions), imageKeys: [], fileKeys: [] };
  }

  return { text: "", imageKeys: [], fileKeys: [] };
}

export function withImageMarkers(text: string, imageKeys: readonly string[]): string {
  const markers = uniqueStrings([...imageKeys]).map((key) => `[image: ${key}]`);
  return [text.trim(), ...markers].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

/** Human-readable text for inbound webhook messages, including screenshot markers. */
export function readableMessageText(msgType: string, content: string, mentions: Mention[] = []): string {
  const parts = extractLarkMessageParts(msgType, content, mentions);
  const marked = withImageMarkers(parts.text, parts.imageKeys);
  if (msgType === "post" || msgType === "image" || parts.imageKeys.length > 0) return marked;
  return marked || extractText(content, mentions);
}

/** Text stored on fetched group/thread context. Unknown types stay empty so they are skipped. */
export function contextMessageText(msgType: string, content: string, mentions: Mention[] = []): string {
  if (msgType !== "text" && msgType !== "" && msgType !== "post" && msgType !== "image" && msgType !== "media") {
    return "";
  }
  const parts = extractLarkMessageParts(msgType, content, mentions);
  return withImageMarkers(parts.text, parts.imageKeys);
}

function contentToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
}

function asTime(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  return "";
}

export function parseThreadMessage(item: unknown): LarkThreadMessage | undefined {
  const record = asRecord(item);
  if (!record) return undefined;
  const messageId = asString(record.message_id);
  if (!messageId) return undefined;
  const sender = asRecord(record.sender);
  const body = asRecord(record.body);
  const msgType = asString(record.msg_type);
  const parts = extractLarkMessageParts(msgType, contentToString(body?.content));
  return {
    messageId,
    rootId: asString(record.root_id),
    parentId: asString(record.parent_id),
    threadId: asString(record.thread_id),
    chatId: asString(record.chat_id),
    msgType,
    createTime: asTime(record.create_time),
    senderId: asString(sender?.id),
    senderType: asString(sender?.sender_type),
    text: parts.text,
    imageKeys: parts.imageKeys,
    fileKeys: parts.fileKeys,
  };
}
