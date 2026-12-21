import { describe, expect, it } from "vitest";
import { hashCapabilityToken, mintCapabilityToken } from "../../src/auth/capability.js";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { chunkText, HttpLarkClient, markdownPostContent } from "../../src/lark/client.js";
import { createLogger } from "../../src/logger.js";
import { RunManager } from "../../src/runs/manager.js";
import { openStore } from "../../src/store/sqlite.js";
import { TEST_TOKEN_KEY, testEnv } from "../helpers.js";

const API_BASE = "https://open.example.invalid";
const PROACTIVE_TOKEN = "proactive_test_token_value";
const MARKDOWN = "See **bold**, *italic*, `code`, and [docs](https://example.invalid/docs).\n- one\n- two";

type RecordedCall = { url: string; raw: string };

function larkFetch() {
  const calls: RecordedCall[] = [];
  let seq = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const raw = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, raw });
    if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-test", expire: 7200 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    seq += 1;
    return new Response(JSON.stringify({ code: 0, data: { message_id: `om_out_${seq}` } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

function messageCalls(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((call) => call.url.includes("/open-apis/im/v1/messages"));
}

function expectMarkdownPost(raw: string, markdown: string, extra: Record<string, unknown> = {}): void {
  const body = JSON.parse(raw) as { msg_type?: string; content?: unknown };
  expect(body.msg_type).toBe("post");
  expect(typeof body.content).toBe("string");
  expect(body.content).toBe(markdownPostContent(markdown));
  expect(raw).toContain('"content":"{\\"zh_cn\\"');
  expect(JSON.parse(String(body.content))).toEqual({
    zh_cn: { title: "", content: [[{ tag: "md", text: markdown }]] },
    en_us: { title: "", content: [[{ tag: "md", text: markdown }]] },
  });
  expect(body).toMatchObject(extra);
}

function createClient(fetchImpl: typeof fetch): HttpLarkClient {
  return new HttpLarkClient(API_BASE, "cli_test_app", "lark_app_secret_test", createLogger("silent"), fetchImpl);
}

function createOutboundApp(fetchImpl: typeof fetch) {
  const config = loadConfig(
    testEnv({
      BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN,
      LARK_API_BASE: API_BASE,
    }),
  );
  const store = openStore(config.sqlitePath);
  const logger = createLogger("silent");
  const lark = new HttpLarkClient(config.larkApiBase, config.larkAppId, config.larkAppSecret, logger, fetchImpl);
  const runs = new RunManager({ config, store, lark, logger, tokenKey: TEST_TOKEN_KEY, sleep: async () => {} });
  const app = createApp({ config, store, logger, lark, runs, tokenKey: TEST_TOKEN_KEY });
  return { app, store };
}

function insertRun(
  store: ReturnType<typeof openStore>,
  runId: string,
  options: { messageId: string | null; threadId: string | null; chatId?: string },
): string {
  const now = Date.now();
  const token = mintCapabilityToken(TEST_TOKEN_KEY, {
    runId,
    scopeId: "lbs_outbound",
    attempt: 1,
    exp: Math.floor(now / 1000) + 600,
  });
  store.insertRun({
    runId,
    scopeId: "lbs_outbound",
    attempt: 1,
    status: "running",
    chatId: options.chatId ?? "oc_test_ops",
    messageId: options.messageId,
    threadId: options.threadId,
    tokenHash: hashCapabilityToken(token),
    lastSeq: 0,
    createdAt: now,
    expiresAt: now + 60_000,
    error: null,
  });
  return token;
}

describe("markdown post content", () => {
  it("JSON-stringifies both locales around a single md tag", () => {
    const content = markdownPostContent(MARKDOWN);
    expect(typeof content).toBe("string");
    expect(JSON.parse(content)).toEqual({
      zh_cn: { title: "", content: [[{ tag: "md", text: MARKDOWN }]] },
      en_us: { title: "", content: [[{ tag: "md", text: MARKDOWN }]] },
    });
  });
});

describe("HttpLarkClient outbound markdown", () => {
  it("replies with a post md body and preserves reply_in_thread", async () => {
    const recorded = larkFetch();
    const client = createClient(recorded.fetchImpl);
    const ids = await client.replyText("om_test_1", MARKDOWN, true);
    expect(ids).toEqual(["om_out_1"]);
    const [call] = messageCalls(recorded.calls);
    expect(call?.url).toBe(`${API_BASE}/open-apis/im/v1/messages/om_test_1/reply`);
    expectMarkdownPost(call?.raw ?? "", MARKDOWN, { reply_in_thread: true });
  });

  it("sends chat markdown as a post md body", async () => {
    const recorded = larkFetch();
    const client = createClient(recorded.fetchImpl);
    const ids = await client.sendText("oc_test_ops", MARKDOWN);
    expect(ids).toEqual(["om_out_1"]);
    const [call] = messageCalls(recorded.calls);
    expect(call?.url).toBe(`${API_BASE}/open-apis/im/v1/messages?receive_id_type=chat_id`);
    expectMarkdownPost(call?.raw ?? "", MARKDOWN, { receive_id: "oc_test_ops" });
    const body = JSON.parse(call?.raw ?? "{}") as { reply_in_thread?: boolean };
    expect(body.reply_in_thread).toBeUndefined();
  });

  it("chunks long markdown into multiple post messages", async () => {
    const text = `${"para\n".repeat(800)}**bold** and \`code\``;
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);

    const recorded = larkFetch();
    const client = createClient(recorded.fetchImpl);
    const ids = await client.replyText("om_test_1", text, false);
    const calls = messageCalls(recorded.calls);
    expect(ids).toEqual(chunks.map((_, index) => `om_out_${index + 1}`));
    expect(calls).toHaveLength(chunks.length);
    calls.forEach((call, index) => {
      expectMarkdownPost(call.raw, chunks[index] ?? "", { reply_in_thread: false });
    });
  });

  it("keeps image replies and sends on msg_type image", async () => {
    const recorded = larkFetch();
    const client = createClient(recorded.fetchImpl);
    expect(await client.replyImage("om_test_1", "img_test_a", true)).toBe("om_out_1");
    expect(await client.sendImage("oc_test_ops", "img_test_b")).toBe("om_out_2");
    const calls = messageCalls(recorded.calls);
    expect(JSON.parse(calls[0]?.raw ?? "{}")).toEqual({
      msg_type: "image",
      content: JSON.stringify({ image_key: "img_test_a" }),
      reply_in_thread: true,
    });
    expect(calls[1]?.url).toBe(`${API_BASE}/open-apis/im/v1/messages?receive_id_type=chat_id`);
    expect(JSON.parse(calls[1]?.raw ?? "{}")).toEqual({
      receive_id: "oc_test_ops",
      msg_type: "image",
      content: JSON.stringify({ image_key: "img_test_b" }),
    });
  });
});

describe("webhook callback outbound markdown", () => {
  it("delivers a threaded final reply as post md", async () => {
    const recorded = larkFetch();
    const runtime = createOutboundApp(recorded.fetchImpl);
    const token = insertRun(runtime.store, "01RUNFINAL", { messageId: "om_test_1", threadId: "omt_test_thread" });

    const response = await runtime.app.request("/v1/runs/01RUNFINAL/events", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ type: "final", seq: 1, markdown: MARKDOWN }),
    });
    expect(response.status).toBe(200);
    const [call] = messageCalls(recorded.calls);
    expect(call?.url).toBe(`${API_BASE}/open-apis/im/v1/messages/om_test_1/reply`);
    expectMarkdownPost(call?.raw ?? "", MARKDOWN, { reply_in_thread: true });
    runtime.store.close();
  });

  it("delivers an error reply as post md outside a thread", async () => {
    const recorded = larkFetch();
    const runtime = createOutboundApp(recorded.fetchImpl);
    const token = insertRun(runtime.store, "01RUNERROR", { messageId: "om_test_1", threadId: null });

    const response = await runtime.app.request("/v1/runs/01RUNERROR/events", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ type: "error", seq: 1, message: "upstream failed" }),
    });
    expect(response.status).toBe(200);
    const [call] = messageCalls(recorded.calls);
    expectMarkdownPost(call?.raw ?? "", "Grok Bot error: upstream failed", { reply_in_thread: false });
    runtime.store.close();
  });

  it("sends a final reply to the chat when there is no message to reply to", async () => {
    const recorded = larkFetch();
    const runtime = createOutboundApp(recorded.fetchImpl);
    const token = insertRun(runtime.store, "01RUNCHAT", { messageId: null, threadId: null, chatId: "oc_test_ops" });

    const response = await runtime.app.request("/v1/runs/01RUNCHAT/events", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ type: "final", seq: 1, markdown: MARKDOWN }),
    });
    expect(response.status).toBe(200);
    const [call] = messageCalls(recorded.calls);
    expect(call?.url).toBe(`${API_BASE}/open-apis/im/v1/messages?receive_id_type=chat_id`);
    expectMarkdownPost(call?.raw ?? "", MARKDOWN, { receive_id: "oc_test_ops" });
    runtime.store.close();
  });
});

describe("POST /v1/lark/messages outbound markdown", () => {
  it("replies in thread with post md and keeps images as image messages", async () => {
    const recorded = larkFetch();
    const runtime = createOutboundApp(recorded.fetchImpl);
    const response = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${PROACTIVE_TOKEN}`,
      },
      body: JSON.stringify({
        chat_id: "oc_test_ops",
        reply_to_message_id: "om_test_origin",
        markdown: MARKDOWN,
        image_keys: ["img_test_shot"],
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, message_ids: ["om_out_1", "om_out_2"] });

    const calls = messageCalls(recorded.calls);
    expect(calls[0]?.url).toBe(`${API_BASE}/open-apis/im/v1/messages/om_test_origin/reply`);
    expectMarkdownPost(calls[0]?.raw ?? "", MARKDOWN, { reply_in_thread: true });
    expect(calls[1]?.url).toBe(`${API_BASE}/open-apis/im/v1/messages/om_test_origin/reply`);
    expect(JSON.parse(calls[1]?.raw ?? "{}")).toEqual({
      msg_type: "image",
      content: JSON.stringify({ image_key: "img_test_shot" }),
      reply_in_thread: true,
    });
    runtime.store.close();
  });

  it("sends chat markdown as post md and honors reply_in_thread false", async () => {
    const recorded = larkFetch();
    const runtime = createOutboundApp(recorded.fetchImpl);
    const response = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${PROACTIVE_TOKEN}`,
      },
      body: JSON.stringify({
        chat_id: "oc_test_ops",
        reply_to_message_id: "om_test_origin",
        reply_in_thread: false,
        markdown: MARKDOWN,
      }),
    });
    expect(response.status).toBe(200);
    const [call] = messageCalls(recorded.calls);
    expectMarkdownPost(call?.raw ?? "", MARKDOWN, { reply_in_thread: false });
    runtime.store.close();
  });

  it("sends proactive chat markdown without a reply target as post md", async () => {
    const recorded = larkFetch();
    const runtime = createOutboundApp(recorded.fetchImpl);
    const response = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${PROACTIVE_TOKEN}`,
      },
      body: JSON.stringify({ chat_id: "oc_test_ops", markdown: MARKDOWN }),
    });
    expect(response.status).toBe(200);
    const [call] = messageCalls(recorded.calls);
    expect(call?.url).toBe(`${API_BASE}/open-apis/im/v1/messages?receive_id_type=chat_id`);
    expectMarkdownPost(call?.raw ?? "", MARKDOWN, { receive_id: "oc_test_ops" });
    runtime.store.close();
  });
});
