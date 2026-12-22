import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { loadConfig, type BridgeConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import { RunManager } from "../src/runs/manager.js";
import { openStore, type SqliteStore } from "../src/store/sqlite.js";
import type {
  LarkClient,
  LarkHistoryMessage,
  LarkHistoryQuery,
  LarkImageUpload,
  LarkResource,
  LarkResourceType,
  LarkThreadList,
} from "../src/lark/types.js";

export const TEST_TOKEN_KEY = "test-capability-token-key-32bytes!!";

export class MemoryLarkClient implements LarkClient {
  replies: Array<{ messageId: string; text: string; replyInThread: boolean; mentionUserIds?: string[] }> = [];
  sent: Array<{ chatId: string; text: string; threadId?: string | null; mentionUserIds?: string[] }> = [];
  imageReplies: Array<{ messageId: string; imageKey: string; replyInThread: boolean }> = [];
  imageSent: Array<{ chatId: string; imageKey: string }> = [];
  uploads: Array<{ filename: string; contentType: string; size: number; bytes: Buffer }> = [];
  reactions: Array<{ messageId: string; emojiType: string }> = [];
  failReaction = false;
  historyMessages: LarkHistoryMessage[] = [];
  historyQueries: LarkHistoryQuery[] = [];
  failHistory = false;
  private seq = 0;

  async replyText(
    messageId: string,
    text: string,
    replyInThread: boolean,
    mentionUserIds?: readonly string[],
  ): Promise<string[]> {
    this.replies.push({
      messageId,
      text,
      replyInThread,
      ...(mentionUserIds && mentionUserIds.length > 0 ? { mentionUserIds: [...mentionUserIds] } : {}),
    });
    return [this.nextId()];
  }

  async sendText(
    chatId: string,
    text: string,
    threadId?: string | null,
    mentionUserIds?: readonly string[],
  ): Promise<string[]> {
    this.sent.push({
      chatId,
      text,
      threadId,
      ...(mentionUserIds && mentionUserIds.length > 0 ? { mentionUserIds: [...mentionUserIds] } : {}),
    });
    return [this.nextId()];
  }

  async replyImage(messageId: string, imageKey: string, replyInThread: boolean): Promise<string> {
    this.imageReplies.push({ messageId, imageKey, replyInThread });
    return this.nextId();
  }

  async sendImage(chatId: string, imageKey: string): Promise<string> {
    this.imageSent.push({ chatId, imageKey });
    return this.nextId();
  }

  async uploadImage(input: LarkImageUpload): Promise<string> {
    this.uploads.push({
      filename: input.filename,
      contentType: input.contentType,
      size: input.bytes.byteLength,
      bytes: Buffer.from(input.bytes),
    });
    return `img_test_${this.uploads.length}`;
  }

  private nextId(): string {
    this.seq += 1;
    return `om_mem_${this.seq}`;
  }

  async addReaction(messageId: string, emojiType: string): Promise<void> {
    if (this.failReaction) {
      throw new Error("reaction_failed");
    }
    this.reactions.push({ messageId, emojiType });
  }

  async listRecentMessages(query: LarkHistoryQuery): Promise<LarkHistoryMessage[]> {
    this.historyQueries.push(query);
    if (this.failHistory) {
      throw new Error("lark_api_failed");
    }
    return this.historyMessages.slice(-query.limit);
  }

  async listThreadMessages(): Promise<LarkThreadList> {
    return { messages: [], hasMore: false };
  }

  async downloadMessageResource(_messageId: string, _fileKey: string, _type: LarkResourceType): Promise<LarkResource> {
    return { bytes: Buffer.alloc(0), contentType: "application/octet-stream" };
  }
}

export function tempSqlitePath(): string {
  return join(mkdtempSync(join(tmpdir(), "bridge-")), "bridge.db");
}

export function testEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PORT: "8080",
    BRIDGE_PUBLIC_URL: "http://127.0.0.1:8080",
    SQLITE_PATH: tempSqlitePath(),
    LARK_INGRESS: "http",
    LARK_APP_ID: "cli_test_app",
    LARK_APP_SECRET: "lark_app_secret_test",
    LARK_VERIFICATION_TOKEN: "lark_verification_token_test",
    LARK_ALLOWED_USERS: "ou_test_alice",
    LARK_ALLOWED_CHATS: "oc_test_ops",
    LARK_ADMINS: "ou_test_admin",
    LARK_BOT_OPEN_ID: "ou_test_bot",
    GROKBOT_WEBHOOK_URL: "http://127.0.0.1:9/grokbot",
    GROKBOT_SENDER_SECRET: "grokbot_sender_secret_test",
    GROKBOT_CALLBACK_SECRET: "grokbot_callback_secret_test",
    BRIDGE_TOKEN_KEY: TEST_TOKEN_KEY,
    NOTIFY_ALIASES: JSON.stringify({ "ops-digest": { chatId: "oc_test_ops" } }),
    LOG_LEVEL: "silent",
    ...overrides,
  };
}

export function createTestRuntime(overrides: Record<string, string> = {}, fetchImpl?: typeof fetch) {
  const config: BridgeConfig = loadConfig(testEnv(overrides));
  const store: SqliteStore = openStore(config.sqlitePath);
  for (const [alias, target] of Object.entries(config.notifyAliases)) {
    store.upsertAlias(alias, target.chatId, target.threadId, target.label ?? null);
  }
  const logger = createLogger("silent");
  const lark = new MemoryLarkClient();
  const runs = new RunManager({
    config,
    store,
    lark,
    logger,
    tokenKey: TEST_TOKEN_KEY,
    fetchImpl,
    sleep: async () => {},
  });
  const app = createApp({ config, store, logger, lark, runs, tokenKey: TEST_TOKEN_KEY });
  return { config, store, logger, lark, runs, app };
}

export function larkMessageEvent(overrides: Record<string, unknown> = {}) {
  return {
    schema: "2.0",
    header: {
      event_id: "evt_test_1",
      token: "lark_verification_token_test",
      create_time: String(Date.now()),
      event_type: "im.message.receive_v1",
      app_id: "cli_test_app",
    },
    event: {
      sender: {
        sender_id: { open_id: "ou_test_alice" },
        sender_type: "user",
      },
      message: {
        message_id: "om_test_1",
        chat_id: "oc_test_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello grok" }),
        create_time: String(Date.now()),
        mentions: [],
        ...overrides,
      },
    },
  };
}
