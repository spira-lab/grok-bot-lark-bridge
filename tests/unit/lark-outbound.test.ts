import { describe, expect, it } from "vitest";
import { hashCapabilityToken, mintCapabilityToken } from "../../src/auth/capability.js";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { chunkText, HttpLarkClient, markdownPostContent } from "../../src/lark/client.js";
import { MAX_MENTION_USER_IDS } from "../../src/lark/mentions.js";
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

function mentionParagraph(userIds: string[]): Array<{ tag: string; user_id?: string; text?: string }> {
  const line: Array<{ tag: string; user_id?: string; text?: string }> = [];
  for (const userId of userIds) {
    if (line.length > 0) line.push({ tag: "text", text: " " });
    line.push({ tag: "at", user_id: userId });
  }
  line.push({ tag: "text", text: " " });
  return line;
}

function expectMarkdownPost(
  raw: string,
  markdown: string,
  extra: Record<string, unknown> = {},
  mentionUserIds: string[] = [],
): void {
  const body = JSON.parse(raw) as { msg_type?: string; content?: unknown };
  expect(body.msg_type).toBe("post");
  expect(typeof body.content).toBe("string");
  expect(body.content).toBe(markdownPostContent(markdown, mentionUserIds));
  expect(raw).toContain('"content":"{\\"zh_cn\\"');
  const paragraphs =
    mentionUserIds.length > 0
      ? [mentionParagraph(mentionUserIds), [{ tag: "md", text: markdown }]]
      : [[{ tag: "md", text: markdown }]];
  expect(JSON.parse(String(body.content))).toEqual({
    zh_cn: { title: "", content: paragraphs },
    en_us: { title: "", content: paragraphs },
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

  it("keeps the existing md-only payload when mention ids are omitted or empty", () => {
    expect(markdownPostContent(MARKDOWN, [])).toBe(markdownPostContent(MARKDOWN));
  });

  it("prepends native at tags on their own first paragraph", () => {
    const content = markdownPostContent(MARKDOWN, ["ou_test_alice", "ou_test_bob"]);
    expect(JSON.parse(content)).toEqual({
      zh_cn: {
        title: "",
        content: [
          [
            { tag: "at", user_id: "ou_test_alice" },
            { tag: "text", text: " " },
            { tag: "at", user_id: "ou_test_bob" },
            { tag: "text", text: " " },
          ],
          [{ tag: "md", text: MARKDOWN }],
        ],
      },
      en_us: {
        title: "",
        content: [
          [
            { tag: "at", user_id: "ou_test_alice" },
            { tag: "text", text: " " },
            { tag: "at", user_id: "ou_test_bob" },
            { tag: "text", text: " " },
          ],
          [{ tag: "md", text: MARKDOWN }],
        ],
      },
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

  it("prepends at tags only on the first chunk of a long reply", async () => {
    const text = `${"para\n".repeat(800)}**bold** and \`code\``;
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);

    const recorded = larkFetch();
    const client = createClient(recorded.fetchImpl);
    await client.replyText("om_test_1", text, true, ["ou_test_alice"]);
    const calls = messageCalls(recorded.calls);
    expect(calls).toHaveLength(chunks.length);
    expectMarkdownPost(calls[0]?.raw ?? "", chunks[0] ?? "", { reply_in_thread: true }, ["ou_test_alice"]);
    calls.slice(1).forEach((call, index) => {
      expectMarkdownPost(call.raw, chunks[index + 1] ?? "", { reply_in_thread: true });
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

  it("prepends native at tags on a final callback reply", async () => {
    const recorded = larkFetch();
    const runtime = createOutboundApp(recorded.fetchImpl);
    const token = insertRun(runtime.store, "01RUNMENTION", { messageId: "om_test_1", threadId: "omt_test_thread" });

    const response = await runtime.app.request("/v1/runs/01RUNMENTION/events", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        type: "final",
        seq: 1,
        markdown: MARKDOWN,
        mention_user_ids: ["ou_test_alice", " ou_test_alice ", "", "ou_test_bob"],
      }),
    });
    expect(response.status).toBe(200);
    const [call] = messageCalls(recorded.calls);
    expectMarkdownPost(call?.raw ?? "", MARKDOWN, { reply_in_thread: true }, ["ou_test_alice", "ou_test_bob"]);
    runtime.store.close();
  });

  it("mentions only the first chunk of a long final callback", async () => {
    const text = `${"para\n".repeat(800)}please confirm`;
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);

    const recorded = larkFetch();
    const runtime = createOutboundApp(recorded.fetchImpl);
    const token = insertRun(runtime.store, "01RUNCHUNKMENTION", { messageId: "om_test_1", threadId: null });

    const response = await runtime.app.request("/v1/runs/01RUNCHUNKMENTION/events", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        type: "final",
        seq: 1,
        markdown: text,
        mention_user_ids: ["ou_test_alice"],
      }),
    });
    expect(response.status).toBe(200);
    const calls = messageCalls(recorded.calls);
    expect(calls).toHaveLength(chunks.length);
    expectMarkdownPost(calls[0]?.raw ?? "", chunks[0] ?? "", { reply_in_thread: false }, ["ou_test_alice"]);
    calls.slice(1).forEach((call, index) => {
      expectMarkdownPost(call.raw, chunks[index + 1] ?? "", { reply_in_thread: false });
    });
    runtime.store.close();
  });

  it("rejects a final callback with an invalid mention id", async () => {
    const recorded = larkFetch();
    const runtime = createOutboundApp(recorded.fetchImpl);
    const token = insertRun(runtime.store, "01RUNBADMENTION", { messageId: "om_test_1", threadId: null });

    const response = await runtime.app.request("/v1/runs/01RUNBADMENTION/events", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        type: "final",
        seq: 1,
        markdown: MARKDOWN,
        mention_user_ids: ["not-an-open-id"],
      }),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_event" });
    expect(messageCalls(recorded.calls)).toHaveLength(0);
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

  it("prepends native at tags and accepts all", async () => {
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
        markdown: MARKDOWN,
        mention_user_ids: ["ou_test_alice", "all"],
      }),
    });
    expect(response.status).toBe(200);
    const [call] = messageCalls(recorded.calls);
    expectMarkdownPost(call?.raw ?? "", MARKDOWN, { receive_id: "oc_test_ops" }, ["ou_test_alice", "all"]);
    runtime.store.close();
  });

  it("deduplicates mention ids and ignores empty strings", async () => {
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
        mention_user_ids: ["ou_test_alice", "", "  ", "ou_test_alice", "ou_test_bob"],
      }),
    });
    expect(response.status).toBe(200);
    const [call] = messageCalls(recorded.calls);
    expectMarkdownPost(call?.raw ?? "", MARKDOWN, { reply_in_thread: true }, ["ou_test_alice", "ou_test_bob"]);
    runtime.store.close();
  });

  it("keeps the md-only post when mention_user_ids is empty", async () => {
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
        markdown: MARKDOWN,
        mention_user_ids: ["", "  "],
      }),
    });
    expect(response.status).toBe(200);
    const [call] = messageCalls(recorded.calls);
    expectMarkdownPost(call?.raw ?? "", MARKDOWN, { receive_id: "oc_test_ops" });
    runtime.store.close();
  });

  it("mentions only the first chunk of a long proactive markdown send", async () => {
    const text = `${"para\n".repeat(800)}please review`;
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);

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
        markdown: text,
        mention_user_ids: ["ou_test_alice"],
      }),
    });
    expect(response.status).toBe(200);
    const calls = messageCalls(recorded.calls);
    expect(calls).toHaveLength(chunks.length);
    expectMarkdownPost(calls[0]?.raw ?? "", chunks[0] ?? "", { receive_id: "oc_test_ops" }, ["ou_test_alice"]);
    calls.slice(1).forEach((call, index) => {
      expectMarkdownPost(call.raw, chunks[index + 1] ?? "", { receive_id: "oc_test_ops" });
    });
    runtime.store.close();
  });

  it("rejects more than the mention cap after deduplication", async () => {
    const recorded = larkFetch();
    const runtime = createOutboundApp(recorded.fetchImpl);
    const mentionUserIds = Array.from({ length: MAX_MENTION_USER_IDS + 1 }, (_, index) => `ou_test_user_${index}`);
    const response = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${PROACTIVE_TOKEN}`,
      },
      body: JSON.stringify({
        chat_id: "oc_test_ops",
        markdown: MARKDOWN,
        mention_user_ids: mentionUserIds,
      }),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_message" });
    expect(messageCalls(recorded.calls)).toHaveLength(0);
    runtime.store.close();
  });
});
