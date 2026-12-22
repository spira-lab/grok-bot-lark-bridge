import type { Logger } from "../logger.js";
import { parseThreadMessage } from "./content.js";
import { LarkApiError, LarkPayloadTooLargeError } from "./errors.js";
import { chronologicalHistory, parseHistoryItems } from "./history.js";
import type {
  LarkClient,
  LarkHistoryMessage,
  LarkHistoryQuery,
  LarkImageUpload,
  LarkResource,
  LarkResourceType,
  LarkThreadList,
  LarkThreadMessage,
} from "./types.js";

export const MAX_RESOURCE_BYTES = 20 * 1024 * 1024;
const THREAD_PAGE_SIZE = 50;
const MAX_THREAD_PAGES = 20;

type MarkdownPostElement =
  | { tag: "md"; text: string }
  | { tag: "at"; user_id: string }
  | { tag: "text"; text: string };

type MarkdownPostLocale = {
  title: string;
  content: MarkdownPostElement[][];
};

/**
 * Lark `im/v1` send and reply expect `content` as a JSON string.
 * Both locales carry the same Markdown so either client language renders it.
 * An empty title keeps the message a normal chat bubble.
 * Native `at` tags, when present, occupy their own first paragraph because
 * Lark `md` cannot share a line with other tags.
 */
export function markdownPostContent(markdown: string, mentionUserIds: readonly string[] = []): string {
  const content: MarkdownPostElement[][] = [];
  if (mentionUserIds.length > 0) {
    const mentionLine: MarkdownPostElement[] = [];
    for (const userId of mentionUserIds) {
      if (mentionLine.length > 0) mentionLine.push({ tag: "text", text: " " });
      mentionLine.push({ tag: "at", user_id: userId });
    }
    mentionLine.push({ tag: "text", text: " " });
    content.push(mentionLine);
  }
  content.push([{ tag: "md", text: markdown }]);
  const locale: MarkdownPostLocale = {
    title: "",
    content,
  };
  return JSON.stringify({ zh_cn: locale, en_us: locale });
}

function chunkPostContents(text: string, mentionUserIds?: readonly string[]): string[] {
  return chunkText(text).map((chunk, index) =>
    markdownPostContent(chunk, index === 0 ? mentionUserIds : undefined),
  );
}

type TokenCache = {
  token: string;
  expiresAt: number;
};

type FetchLike = typeof fetch;

type LarkApiBody = {
  code?: number;
  data?: {
    message_id?: string;
    image_key?: string;
    items?: unknown;
  };
};

export class HttpLarkClient implements LarkClient {
  private cache: TokenCache | undefined;
  private minting: Promise<string> | undefined;

  constructor(
    private readonly apiBase: string,
    private readonly appId: string,
    private readonly appSecret: string,
    private readonly logger: Logger,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  async replyText(
    messageId: string,
    text: string,
    replyInThread: boolean,
    mentionUserIds?: readonly string[],
  ): Promise<string[]> {
    const token = await this.tenantToken();
    const ids: string[] = [];
    for (const content of chunkPostContents(text, mentionUserIds)) {
      const body = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, token, {
        msg_type: "post",
        content,
        reply_in_thread: replyInThread,
      });
      const id = messageIdFrom(body);
      if (id) ids.push(id);
    }
    return ids;
  }

  async sendText(
    chatId: string,
    text: string,
    _threadId?: string | null,
    mentionUserIds?: readonly string[],
  ): Promise<string[]> {
    const token = await this.tenantToken();
    const ids: string[] = [];
    for (const content of chunkPostContents(text, mentionUserIds)) {
      const body = await this.request(`/open-apis/im/v1/messages?receive_id_type=chat_id`, token, {
        receive_id: chatId,
        msg_type: "post",
        content,
      });
      const id = messageIdFrom(body);
      if (id) ids.push(id);
    }
    return ids;
  }

  async replyImage(messageId: string, imageKey: string, replyInThread: boolean): Promise<string> {
    const token = await this.tenantToken();
    const body = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, token, {
      msg_type: "image",
      content: JSON.stringify({ image_key: imageKey }),
      reply_in_thread: replyInThread,
    });
    return messageIdFrom(body);
  }

  async sendImage(chatId: string, imageKey: string): Promise<string> {
    const token = await this.tenantToken();
    const body = await this.request(`/open-apis/im/v1/messages?receive_id_type=chat_id`, token, {
      receive_id: chatId,
      msg_type: "image",
      content: JSON.stringify({ image_key: imageKey }),
    });
    return messageIdFrom(body);
  }

  async uploadImage(input: LarkImageUpload): Promise<string> {
    const token = await this.tenantToken();
    const form = new FormData();
    form.set("image_type", "message");
    form.set("image", new Blob([new Uint8Array(input.bytes)], { type: input.contentType }), input.filename);
    const response = await this.fetchImpl(`${this.apiBase}/open-apis/im/v1/images`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    const body = (await response.json().catch(() => ({}))) as LarkApiBody;
    if (!response.ok || (typeof body.code === "number" && body.code !== 0) || !body.data?.image_key) {
      this.logger.warn({ status: response.status, code: body.code, path: "/open-apis/im/v1/images" }, "Lark API request failed");
      throw new Error("lark_api_failed");
    }
    return body.data.image_key;
  }

  async addReaction(messageId: string, emojiType: string): Promise<void> {
    const token = await this.tenantToken();
    await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, token, {
      reaction_type: { emoji_type: emojiType },
    });
  }

  async listRecentMessages(query: LarkHistoryQuery): Promise<LarkHistoryMessage[]> {
    const limit = Math.min(50, Math.max(1, query.limit));
    const token = await this.tenantToken();
    const params = new URLSearchParams({
      container_id_type: query.threadId ? "thread" : "chat",
      container_id: query.threadId || query.chatId,
      sort_type: "ByCreateTimeDesc",
      page_size: String(limit),
    });
    const body = await this.getJson(`/open-apis/im/v1/messages?${params.toString()}`, token);
    const data = body && typeof body === "object" ? (body as { data?: { items?: unknown } }).data : undefined;
    return chronologicalHistory(parseHistoryItems(data?.items)).slice(-limit);
  }

  async listThreadMessages(threadId: string, limit: number): Promise<LarkThreadList> {
    const capped = Math.min(200, Math.max(1, Math.floor(limit)));
    const token = await this.tenantToken();
    const messages: LarkThreadMessage[] = [];
    const seenTokens = new Set<string>();
    let pageToken = "";
    let hasMore = false;

    for (let page = 0; page < MAX_THREAD_PAGES && messages.length < capped; page += 1) {
      const params = new URLSearchParams({
        container_id_type: "thread",
        container_id: threadId,
        page_size: String(THREAD_PAGE_SIZE),
        sort_type: "ByCreateTimeAsc",
      });
      if (pageToken) params.set("page_token", pageToken);
      const body = await this.getJson(`/open-apis/im/v1/messages?${params.toString()}`, token);
      const data = asData(body);
      const items = Array.isArray(data?.items) ? data.items : [];
      const upstreamHasMore = data?.has_more === true;
      const nextToken = typeof data?.page_token === "string" ? data.page_token : "";

      let index = 0;
      for (; index < items.length && messages.length < capped; index += 1) {
        const parsed = parseThreadMessage(items[index]);
        if (parsed) messages.push(parsed);
      }

      if (messages.length >= capped) {
        hasMore = index < items.length || upstreamHasMore;
        break;
      }

      hasMore = upstreamHasMore;
      if (!upstreamHasMore || !nextToken || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    return { messages, hasMore };
  }

  async downloadMessageResource(messageId: string, fileKey: string, type: LarkResourceType): Promise<LarkResource> {
    const token = await this.tenantToken();
    const path = `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${encodeURIComponent(type)}`;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBase}${path}`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      });
    } catch (error) {
      this.logger.warn({ err: error, path: "/open-apis/im/v1/messages/:message_id/resources/:file_key" }, "Lark API request failed");
      throw new LarkApiError(502);
    }

    const declared = Number.parseInt(response.headers.get("content-length") ?? "", 10);
    if (Number.isFinite(declared) && declared > MAX_RESOURCE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new LarkPayloadTooLargeError();
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > MAX_RESOURCE_BYTES) throw new LarkPayloadTooLargeError();

    const contentType = response.headers.get("content-type")?.trim() || "application/octet-stream";
    const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    const looksJson = mediaType === "application/json" || mediaType === "text/json";
    if (!response.ok || looksJson) {
      const parsed = parseJsonRecord(bytes);
      const code = typeof parsed?.code === "number" ? parsed.code : undefined;
      const failed = !response.ok || (code !== undefined && code !== 0);
      if (failed) {
        this.logger.warn(
          { status: response.status, code, path: "/open-apis/im/v1/messages/:message_id/resources/:file_key" },
          "Lark API request failed",
        );
        throw new LarkApiError(response.ok ? 502 : response.status, code);
      }
    }

    return { bytes, contentType };
  }

  private async tenantToken(): Promise<string> {
    const now = Date.now();
    if (this.cache && this.cache.expiresAt - 60_000 > now) return this.cache.token;
    if (this.minting) return this.minting;
    this.minting = this.mintToken().finally(() => {
      this.minting = undefined;
    });
    return this.minting;
  }

  private async mintToken(): Promise<string> {
    const response = await this.fetchImpl(`${this.apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
    });
    const body = (await response.json()) as { code?: number; tenant_access_token?: string; expire?: number; msg?: string };
    if (!response.ok || body.code !== 0 || !body.tenant_access_token) {
      this.logger.error({ status: response.status, code: body.code }, "failed to mint Lark tenant token");
      throw new Error("lark_token_failed");
    }
    this.cache = {
      token: body.tenant_access_token,
      expiresAt: Date.now() + (body.expire ?? 7200) * 1000,
    };
    return body.tenant_access_token;
  }

  private async request(path: string, token: string, payload: unknown): Promise<LarkApiBody> {
    const response = await this.fetchImpl(`${this.apiBase}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const body = (await response.json().catch(() => ({}))) as LarkApiBody;
    if (!response.ok || (typeof body.code === "number" && body.code !== 0)) {
      this.logger.warn({ status: response.status, code: body.code, path }, "Lark API request failed");
      throw new Error("lark_api_failed");
    }
    return body;
  }

  private async getJson(path: string, token: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBase}${path}`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      });
    } catch (error) {
      this.logger.warn({ err: error, path }, "Lark API request failed");
      throw new LarkApiError(502);
    }
    const body = (await response.json().catch(() => ({}))) as { code?: number };
    if (!response.ok || (typeof body.code === "number" && body.code !== 0)) {
      this.logger.warn({ status: response.status, code: body.code, path }, "Lark API request failed");
      throw new LarkApiError(response.status, typeof body.code === "number" ? body.code : undefined);
    }
    return body;
  }
}

export class NoopLarkClient implements LarkClient {
  async replyText(
    _messageId?: string,
    _text?: string,
    _replyInThread?: boolean,
    _mentionUserIds?: readonly string[],
  ): Promise<string[]> {
    return [];
  }
  async sendText(
    _chatId?: string,
    _text?: string,
    _threadId?: string | null,
    _mentionUserIds?: readonly string[],
  ): Promise<string[]> {
    return [];
  }
  async replyImage(): Promise<string> {
    return "";
  }
  async sendImage(): Promise<string> {
    return "";
  }
  async uploadImage(): Promise<string> {
    return "";
  }
  async addReaction(): Promise<void> {}
  async listRecentMessages(): Promise<LarkHistoryMessage[]> {
    return [];
  }
  async listThreadMessages(): Promise<LarkThreadList> {
    return { messages: [], hasMore: false };
  }
  async downloadMessageResource(): Promise<LarkResource> {
    throw new LarkApiError(502);
  }
}

export function chunkText(text: string, max = 3500): string[] {
  if (text.length <= max) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > max) {
    let cut = remaining.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = max;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function messageIdFrom(body: LarkApiBody): string {
  return typeof body.data?.message_id === "string" ? body.data.message_id : "";
}

function asData(body: unknown): { items?: unknown; has_more?: unknown; page_token?: unknown } | undefined {
  if (!body || typeof body !== "object") return undefined;
  const data = (body as { data?: unknown }).data;
  if (!data || typeof data !== "object") return undefined;
  return data as { items?: unknown; has_more?: unknown; page_token?: unknown };
}

function parseJsonRecord(bytes: Buffer): { code?: number } | undefined {
  try {
    const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") return undefined;
    return parsed as { code?: number };
  } catch {
    return undefined;
  }
}
