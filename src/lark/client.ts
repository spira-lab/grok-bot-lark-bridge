import type { Logger } from "../logger.js";
import type { LarkClient } from "./types.js";

type TokenCache = {
  token: string;
  expiresAt: number;
};

export class HttpLarkClient implements LarkClient {
  private cache: TokenCache | undefined;
  private minting: Promise<string> | undefined;

  constructor(
    private readonly apiBase: string,
    private readonly appId: string,
    private readonly appSecret: string,
    private readonly logger: Logger,
  ) {}

  async replyText(messageId: string, text: string, replyInThread: boolean): Promise<void> {
    const token = await this.tenantToken();
    const chunks = chunkText(text);
    for (const chunk of chunks) {
      await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, token, {
        msg_type: "text",
        content: JSON.stringify({ text: chunk }),
        reply_in_thread: replyInThread,
      });
    }
  }

  async sendText(chatId: string, text: string): Promise<void> {
    const token = await this.tenantToken();
    const chunks = chunkText(text);
    for (const chunk of chunks) {
      await this.request(`/open-apis/im/v1/messages?receive_id_type=chat_id`, token, {
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({ text: chunk }),
      });
    }
  }

  async addReaction(messageId: string, emojiType: string): Promise<void> {
    const token = await this.tenantToken();
    await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, token, {
      reaction_type: { emoji_type: emojiType },
    });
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
    const response = await fetch(`${this.apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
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

  private async request(path: string, token: string, payload: unknown): Promise<void> {
    const response = await fetch(`${this.apiBase}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const body = (await response.json().catch(() => ({}))) as { code?: number };
    if (!response.ok || (typeof body.code === "number" && body.code !== 0)) {
      this.logger.warn({ status: response.status, code: body.code, path }, "Lark API request failed");
      throw new Error("lark_api_failed");
    }
  }
}

export class NoopLarkClient implements LarkClient {
  async replyText(): Promise<void> {}
  async sendText(): Promise<void> {}
  async addReaction(): Promise<void> {}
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
