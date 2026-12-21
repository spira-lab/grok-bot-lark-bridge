import { describe, expect, it } from "vitest";
import { isSafePathToken, parseThreadLimit } from "../../src/api/lark-read.js";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { HttpLarkClient, MAX_RESOURCE_BYTES } from "../../src/lark/client.js";
import { createLogger } from "../../src/logger.js";
import { RunManager } from "../../src/runs/manager.js";
import { openStore } from "../../src/store/sqlite.js";
import { createTestRuntime, TEST_TOKEN_KEY, testEnv } from "../helpers.js";

const PROACTIVE_TOKEN = "proactive_test_token_value";
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function authHeaders(token = PROACTIVE_TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function createHttpRuntime(fetchImpl: typeof fetch, overrides: Record<string, string> = {}) {
  const config = loadConfig(
    testEnv({
      BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN,
      LARK_API_BASE: "https://open.example.invalid",
      ...overrides,
    }),
  );
  const store = openStore(config.sqlitePath);
  const logger = createLogger("silent");
  const lark = new HttpLarkClient(config.larkApiBase, config.larkAppId, config.larkAppSecret, logger, fetchImpl);
  const runs = new RunManager({
    config,
    store,
    lark,
    logger,
    tokenKey: TEST_TOKEN_KEY,
    sleep: async () => {},
  });
  const app = createApp({ config, store, logger, lark, runs, tokenKey: TEST_TOKEN_KEY });
  return { app, store };
}

type RecordedCall = { url: string; authorization: string };

function recordingFetch(onRequest: (call: RecordedCall) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/tenant_access_token/")) {
      return jsonResponse({ code: 0, tenant_access_token: "t_test", expire: 7200 });
    }
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    const call = { url, authorization };
    calls.push(call);
    return onRequest(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function threadMessage(overrides: Record<string, unknown> = {}) {
  return {
    message_id: "om_test_1",
    root_id: "om_test_root",
    parent_id: "",
    thread_id: "omt_test_topic",
    chat_id: "oc_test_ops",
    msg_type: "text",
    create_time: "1700000000000",
    sender: { id: "ou_test_alice", sender_type: "user" },
    body: { content: JSON.stringify({ text: "hello" }) },
    ...overrides,
  };
}

describe("GET /v1/lark/threads/:threadId/messages auth", () => {
  it("returns 503 when BRIDGE_PROACTIVE_TOKEN is unset", async () => {
    const runtime = createTestRuntime();
    const response = await runtime.app.request("/v1/lark/threads/omt_test_topic/messages");
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: "proactive_api_disabled" });
    runtime.store.close();
  });

  it("returns 401 for a missing or invalid Bearer token", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const missing = await runtime.app.request("/v1/lark/threads/omt_test_topic/messages");
    expect(missing.status).toBe(401);
    await expect(missing.json()).resolves.toMatchObject({ error: "unauthorized" });

    const bad = await runtime.app.request("/v1/lark/threads/omt_test_topic/messages", {
      headers: { authorization: "Bearer wrong_token" },
    });
    expect(bad.status).toBe(401);
    await expect(bad.json()).resolves.toMatchObject({ error: "unauthorized" });
    runtime.store.close();
  });
});

describe("GET /v1/lark/threads/:threadId/messages", () => {
  it("paginates a thread and extracts text, image, and post messages", async () => {
    const directPost = {
      title: "Launch",
      content: [
        [
          { tag: "text", text: "see " },
          { tag: "a", text: "notes", href: "https://example.invalid/notes" },
          { tag: "at", user_id: "ou_test_alice", user_name: "Ada" },
        ],
        [
          { tag: "img", image_key: "img_direct_1" },
          { tag: "img", image_key: "img_direct_2" },
        ],
      ],
    };
    const localePost = {
      zh_cn: {
        title: "Locale title",
        content: [[{ tag: "text", text: "locale body" }, { tag: "img", image_key: "img_locale_1" }]],
      },
      en_us: {
        title: "English title",
        content: [[{ tag: "text", text: "english body" }, { tag: "img", image_key: "img_locale_en" }]],
      },
    };
    const pages = [
      {
        has_more: true,
        page_token: "next_page",
        items: [
          threadMessage({
            message_id: "om_test_text",
            create_time: "1700000001000",
            body: { content: JSON.stringify({ text: "hello from thread" }) },
          }),
          threadMessage({
            message_id: "om_test_image",
            msg_type: "image",
            create_time: "1700000002000",
            body: { content: JSON.stringify({ image_key: "img_only_1" }) },
          }),
          threadMessage({
            message_id: "om_test_post",
            msg_type: "post",
            create_time: "1700000003000",
            body: { content: JSON.stringify(directPost) },
          }),
        ],
      },
      {
        has_more: false,
        page_token: "",
        items: [
          threadMessage({
            message_id: "om_test_locale",
            msg_type: "post",
            create_time: "1700000004000",
            parent_id: "om_test_post",
            body: { content: JSON.stringify(localePost) },
          }),
          threadMessage({
            message_id: "om_test_file",
            msg_type: "file",
            create_time: "1700000005000",
            body: { content: JSON.stringify({ file_key: "file_test_1", file_name: "notes.txt" }) },
          }),
          threadMessage({
            message_id: "om_test_media",
            msg_type: "media",
            create_time: "1700000006000",
            body: { content: JSON.stringify({ file_key: "file_media_1", image_key: "img_media_1" }) },
          }),
        ],
      },
    ];
    let pageIndex = 0;
    const { fetchImpl, calls } = recordingFetch(() => {
      const page = pages[pageIndex] ?? pages[pages.length - 1]!;
      pageIndex += 1;
      return jsonResponse({ code: 0, data: page });
    });
    const runtime = createHttpRuntime(fetchImpl);
    const response = await runtime.app.request("/v1/lark/threads/omt_test_topic/messages?limit=100", {
      headers: authHeaders(),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      thread_id: "omt_test_topic",
      has_more: false,
      messages: [
        {
          message_id: "om_test_text",
          root_id: "om_test_root",
          parent_id: "",
          thread_id: "omt_test_topic",
          chat_id: "oc_test_ops",
          msg_type: "text",
          create_time: "1700000001000",
          sender_id: "ou_test_alice",
          sender_type: "user",
          text: "hello from thread",
          image_keys: [],
          file_keys: [],
        },
        {
          message_id: "om_test_image",
          root_id: "om_test_root",
          parent_id: "",
          thread_id: "omt_test_topic",
          chat_id: "oc_test_ops",
          msg_type: "image",
          create_time: "1700000002000",
          sender_id: "ou_test_alice",
          sender_type: "user",
          text: "",
          image_keys: ["img_only_1"],
          file_keys: [],
        },
        {
          message_id: "om_test_post",
          root_id: "om_test_root",
          parent_id: "",
          thread_id: "omt_test_topic",
          chat_id: "oc_test_ops",
          msg_type: "post",
          create_time: "1700000003000",
          sender_id: "ou_test_alice",
          sender_type: "user",
          text: "Launch see notes @Ada",
          image_keys: ["img_direct_1", "img_direct_2"],
          file_keys: [],
        },
        {
          message_id: "om_test_locale",
          root_id: "om_test_root",
          parent_id: "om_test_post",
          thread_id: "omt_test_topic",
          chat_id: "oc_test_ops",
          msg_type: "post",
          create_time: "1700000004000",
          sender_id: "ou_test_alice",
          sender_type: "user",
          text: "Locale title locale body",
          image_keys: ["img_locale_1"],
          file_keys: [],
        },
        {
          message_id: "om_test_file",
          root_id: "om_test_root",
          parent_id: "",
          thread_id: "omt_test_topic",
          chat_id: "oc_test_ops",
          msg_type: "file",
          create_time: "1700000005000",
          sender_id: "ou_test_alice",
          sender_type: "user",
          text: "",
          image_keys: [],
          file_keys: ["file_test_1"],
        },
        {
          message_id: "om_test_media",
          root_id: "om_test_root",
          parent_id: "",
          thread_id: "omt_test_topic",
          chat_id: "oc_test_ops",
          msg_type: "media",
          create_time: "1700000006000",
          sender_id: "ou_test_alice",
          sender_type: "user",
          text: "",
          image_keys: ["img_media_1"],
          file_keys: ["file_media_1"],
        },
      ],
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toContain("container_id_type=thread");
    expect(calls[0]?.url).toContain("container_id=omt_test_topic");
    expect(calls[0]?.url).toContain("page_size=50");
    expect(calls[0]?.url).toContain("sort_type=ByCreateTimeAsc");
    expect(calls[0]?.url).not.toContain("page_token=");
    expect(calls[1]?.url).toContain("page_token=next_page");
    expect(calls.every((call) => call.authorization === "Bearer t_test")).toBe(true);
    runtime.store.close();
  });

  it("stops at the limit and reports has_more when later pages remain", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({
        code: 0,
        data: {
          has_more: true,
          page_token: "later",
          items: [
            threadMessage({ message_id: "om_test_keep", body: { content: JSON.stringify({ text: "keep" }) } }),
            threadMessage({ message_id: "om_test_drop", body: { content: JSON.stringify({ text: "drop" }) } }),
          ],
        },
      }),
    );
    const runtime = createHttpRuntime(fetchImpl);
    const response = await runtime.app.request("/v1/lark/threads/omt_test_topic/messages?limit=1", {
      headers: authHeaders(),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { has_more: boolean; messages: Array<{ message_id: string }> };
    expect(body.has_more).toBe(true);
    expect(body.messages.map((item) => item.message_id)).toEqual(["om_test_keep"]);
    expect(calls).toHaveLength(1);
    runtime.store.close();
  });

  it("caps limit at 200", async () => {
    let page = 0;
    const { fetchImpl, calls } = recordingFetch(() => {
      page += 1;
      return jsonResponse({
        code: 0,
        data: {
          has_more: true,
          page_token: `page_${page + 1}`,
          items: Array.from({ length: 50 }, (_, index) =>
            threadMessage({
              message_id: `om_test_${page}_${index}`,
              create_time: String(1700000000000 + page * 100 + index),
              body: { content: JSON.stringify({ text: `row ${page} ${index}` }) },
            }),
          ),
        },
      });
    });
    const runtime = createHttpRuntime(fetchImpl);
    const response = await runtime.app.request("/v1/lark/threads/omt_test_topic/messages?limit=1000", {
      headers: authHeaders(),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { has_more: boolean; messages: unknown[] };
    expect(body.messages).toHaveLength(200);
    expect(body.has_more).toBe(true);
    expect(calls).toHaveLength(4);
    runtime.store.close();
  });

  it("returns 403 when a thread message belongs to a chat outside LARK_ALLOWED_CHATS", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({
        code: 0,
        data: {
          has_more: false,
          items: [threadMessage({ chat_id: "oc_test_denied", body: { content: JSON.stringify({ text: "secret" }) } })],
        },
      }),
    );
    const runtime = createHttpRuntime(fetchImpl);
    const response = await runtime.app.request("/v1/lark/threads/omt_test_topic/messages", {
      headers: authHeaders(),
    });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ ok: false, error: "chat_not_allowed" });
    expect(calls).toHaveLength(1);
    runtime.store.close();
  });

  it("allows any chat when LARK_ALLOWED_CHATS is empty", async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({
        code: 0,
        data: {
          has_more: false,
          items: [threadMessage({ chat_id: "oc_test_other", body: { content: JSON.stringify({ text: "open" }) } })],
        },
      }),
    );
    const runtime = createHttpRuntime(fetchImpl, { LARK_ALLOWED_CHATS: "" });
    const response = await runtime.app.request("/v1/lark/threads/omt_test_topic/messages", {
      headers: authHeaders(),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { messages: Array<{ chat_id: string; text: string }> };
    expect(body.messages[0]).toMatchObject({ chat_id: "oc_test_other", text: "open" });
    runtime.store.close();
  });

  it("returns 400 for an invalid limit or thread id", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const limit = await runtime.app.request("/v1/lark/threads/omt_test_topic/messages?limit=0", {
      headers: authHeaders(),
    });
    expect(limit.status).toBe(400);
    await expect(limit.json()).resolves.toMatchObject({ error: "invalid_limit" });

    const thread = await runtime.app.request("/v1/lark/threads/bad..id/messages", {
      headers: authHeaders(),
    });
    expect(thread.status).toBe(400);
    await expect(thread.json()).resolves.toMatchObject({ error: "invalid_thread_id" });
    expect(parseThreadLimit(undefined)).toBe(100);
    expect(parseThreadLimit("1000")).toBe(200);
    expect(parseThreadLimit("nope")).toBeUndefined();
    runtime.store.close();
  });

  it("returns the upstream status when Lark rejects the thread read", async () => {
    const { fetchImpl } = recordingFetch(() => jsonResponse({ code: 230002, msg: "not found" }, 400));
    const runtime = createHttpRuntime(fetchImpl);
    const response = await runtime.app.request("/v1/lark/threads/omt_test_topic/messages", {
      headers: authHeaders(),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ ok: false, error: "lark_api_failed", lark_code: 230002 });
    runtime.store.close();
  });
});

describe("GET /v1/lark/messages/:messageId/resources/:fileKey auth", () => {
  it("returns 503 when BRIDGE_PROACTIVE_TOKEN is unset", async () => {
    const runtime = createTestRuntime();
    const response = await runtime.app.request("/v1/lark/messages/om_test_1/resources/img_test_1");
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: "proactive_api_disabled" });
    runtime.store.close();
  });

  it("returns 401 for a missing or invalid Bearer token", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const missing = await runtime.app.request("/v1/lark/messages/om_test_1/resources/img_test_1");
    expect(missing.status).toBe(401);
    await expect(missing.json()).resolves.toMatchObject({ error: "unauthorized" });

    const bad = await runtime.app.request("/v1/lark/messages/om_test_1/resources/img_test_1", {
      headers: { authorization: "Bearer wrong_token" },
    });
    expect(bad.status).toBe(401);
    await expect(bad.json()).resolves.toMatchObject({ error: "unauthorized" });
    runtime.store.close();
  });
});

describe("GET /v1/lark/messages/:messageId/resources/:fileKey", () => {
  it("returns 400 for an invalid type and does not call Lark", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ code: 0 }));
    const runtime = createHttpRuntime(fetchImpl);
    const response = await runtime.app.request("/v1/lark/messages/om_test_1/resources/img_test_1?type=video", {
      headers: authHeaders(),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ ok: false, error: "invalid_type" });
    expect(calls).toHaveLength(0);
    runtime.store.close();
  });

  it("rejects path tokens that contain slashes or traversal", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const slash = await runtime.app.request("/v1/lark/messages/om%2Ftest/resources/img_test_1", {
      headers: authHeaders(),
    });
    expect(slash.status).toBe(400);
    await expect(slash.json()).resolves.toMatchObject({ error: "invalid_resource" });

    const dots = await runtime.app.request("/v1/lark/messages/om_test_1/resources/img..secret", {
      headers: authHeaders(),
    });
    expect(dots.status).toBe(400);
    await expect(dots.json()).resolves.toMatchObject({ error: "invalid_resource" });
    expect(isSafePathToken("..")).toBe(false);
    expect(isSafePathToken("om/test")).toBe(false);
    expect(isSafePathToken("om_test_1")).toBe(true);
    runtime.store.close();
  });

  it("downloads a binary image with the upstream content type", async () => {
    const { fetchImpl, calls } = recordingFetch(() => new Response(PNG_1X1, { status: 200, headers: { "content-type": "image/png" } }));
    const runtime = createHttpRuntime(fetchImpl);
    const response = await runtime.app.request("/v1/lark/messages/om_test_1/resources/img_test_1", {
      headers: authHeaders(),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("image/png");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG_1X1);
    expect(calls[0]?.url).toBe(
      "https://open.example.invalid/open-apis/im/v1/messages/om_test_1/resources/img_test_1?type=image",
    );
    expect(calls[0]?.authorization).toBe("Bearer t_test");
    runtime.store.close();
  });

  it("defaults type to image and accepts type=file", async () => {
    const { fetchImpl, calls } = recordingFetch(
      (call) =>
        new Response(Buffer.from("file-bytes"), {
          status: 200,
          headers: { "content-type": call.url.includes("type=file") ? "application/pdf" : "image/jpeg" },
        }),
    );
    const runtime = createHttpRuntime(fetchImpl);
    const image = await runtime.app.request("/v1/lark/messages/om_test_1/resources/img_test_1", {
      headers: authHeaders(),
    });
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toContain("image/jpeg");

    const file = await runtime.app.request("/v1/lark/messages/om_test_1/resources/file_test_1?type=file", {
      headers: authHeaders(),
    });
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toContain("application/pdf");
    expect(Buffer.from(await file.arrayBuffer()).toString("utf8")).toBe("file-bytes");
    expect(calls[1]?.url).toContain("/resources/file_test_1?type=file");
    runtime.store.close();
  });

  it("falls back to application/octet-stream when the upstream content type is missing", async () => {
    const { fetchImpl } = recordingFetch(() => new Response(Buffer.from("raw"), { status: 200 }));
    const runtime = createHttpRuntime(fetchImpl);
    const response = await runtime.app.request("/v1/lark/messages/om_test_1/resources/img_test_1?type=image", {
      headers: authHeaders(),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/octet-stream");
    runtime.store.close();
  });

  it("returns a structured error when Lark rejects the download", async () => {
    const { fetchImpl } = recordingFetch((call) => {
      if (call.url.includes("missing_key")) return jsonResponse({ code: 234003, msg: "not found" }, 404);
      return jsonResponse({ code: 234001, msg: "upstream failed" }, 500);
    });
    const runtime = createHttpRuntime(fetchImpl);
    const clientError = await runtime.app.request("/v1/lark/messages/om_test_1/resources/missing_key", {
      headers: authHeaders(),
    });
    expect(clientError.status).toBe(404);
    await expect(clientError.json()).resolves.toEqual({ ok: false, error: "lark_api_failed", lark_code: 234003 });

    const upstream = await runtime.app.request("/v1/lark/messages/om_test_1/resources/img_test_1", {
      headers: authHeaders(),
    });
    expect(upstream.status).toBe(502);
    await expect(upstream.json()).resolves.toEqual({ ok: false, error: "lark_api_failed", lark_code: 234001 });
    runtime.store.close();
  });

  it("returns 413 when the resource exceeds the size limit", async () => {
    const { fetchImpl } = recordingFetch(
      () =>
        new Response(PNG_1X1, {
          status: 200,
          headers: { "content-type": "image/png", "content-length": String(MAX_RESOURCE_BYTES + 1) },
        }),
    );
    const runtime = createHttpRuntime(fetchImpl);
    const response = await runtime.app.request("/v1/lark/messages/om_test_1/resources/img_test_1", {
      headers: authHeaders(),
    });
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ ok: false, error: "payload_too_large" });
    runtime.store.close();
  });
});
