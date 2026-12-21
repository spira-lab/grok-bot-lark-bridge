import type { Logger } from "../logger.js";
import { chronologicalHistory, parseHistoryItems } from "./history.js";
import type { LarkClient, LarkHistoryMessage, LarkHistoryQuery, LarkImageUpload } from "./types.js";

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

  async replyText(messageId: string, text: string, replyInThread: boolean): Promise<string[]> {
    const token = await this.tenantToken();
    const ids: string[] = [];
    for (const chunk of chunkText(text)) {
      const body = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, token, {
        msg_type: "text",
        content: JSON.stringify({ text: chunk }),
        reply_in_thread: replyInThread,
      });
      const id = messageIdFrom(body);
      if (id) ids.push(id);
    }
    return ids;
  }

  async sendText(chatId: string, text: string): Promise<string[]> {
    const token = await this.tenantToken();
    const ids: string[] = [];
    for (const chunk of chunkText(text)) {
      const body = await this.request(`/open-apis/im/v1/messages?receive_id_type=chat_id`, token, {
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({ text: chunk }),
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
    const response = await this.fetchImpl(`${this.apiBase}${path}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    const body = (await response.json().catch(() => ({}))) as { code?: number };
    if (!response.ok || (typeof body.code === "number" && body.code !== 0)) {
      this.logger.warn({ status: response.status, code: body.code, path }, "Lark API request failed");
      throw new Error("lark_api_failed");
    }
    return body;
  }
}

export class NoopLarkClient implements LarkClient {
  async replyText(): Promise<string[]> {
    return [];
  }
  async sendText(): Promise<string[]> {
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
