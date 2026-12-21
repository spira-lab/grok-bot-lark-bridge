import { describe, expect, it } from "vitest";
import { MAX_IMAGE_BYTES } from "../../src/api/proactive.js";
import { HttpLarkClient } from "../../src/lark/client.js";
import { createLogger } from "../../src/logger.js";
import { createTestRuntime, larkMessageEvent } from "../helpers.js";

const PROACTIVE_TOKEN = "proactive_test_token_value";
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function authHeaders(token = PROACTIVE_TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate() && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("proactive Lark API auth", () => {
  it("returns 503 when BRIDGE_PROACTIVE_TOKEN is unset", async () => {
    const runtime = createTestRuntime();
    const images = await runtime.app.request("/v1/lark/images", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ content_base64: PNG_1X1.toString("base64") }),
    });
    expect(images.status).toBe(503);
    await expect(images.json()).resolves.toMatchObject({ error: "proactive_api_disabled" });

    const messages = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ chat_id: "oc_test_ops", markdown: "hello" }),
    });
    expect(messages.status).toBe(503);
    await expect(messages.json()).resolves.toMatchObject({ error: "proactive_api_disabled" });
    runtime.store.close();
  });

  it("returns 401 for missing or invalid Bearer tokens", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });

    const missing = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: "oc_test_ops", markdown: "hello" }),
    });
    expect(missing.status).toBe(401);

    const bad = await runtime.app.request("/v1/lark/images", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong_token" },
      body: JSON.stringify({ content_base64: PNG_1X1.toString("base64") }),
    });
    expect(bad.status).toBe(401);
    runtime.store.close();
  });
});

describe("POST /v1/lark/images", () => {
  it("uploads a JSON base64 image and returns image_key", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const response = await runtime.app.request("/v1/lark/images", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({
        content_base64: PNG_1X1.toString("base64"),
        filename: "screenshot.png",
        content_type: "image/png",
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ image_key: "img_test_1" });
    expect(runtime.lark.uploads).toHaveLength(1);
    expect(runtime.lark.uploads[0]).toMatchObject({
      filename: "screenshot.png",
      contentType: "image/png",
      size: PNG_1X1.byteLength,
    });
    runtime.store.close();
  });

  it("uploads a raw binary image with an optional filename query", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const response = await runtime.app.request("/v1/lark/images?filename=chart.webp", {
      method: "POST",
      headers: { "content-type": "image/webp", ...authHeaders() },
      body: PNG_1X1,
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ image_key: "img_test_1" });
    expect(runtime.lark.uploads[0]).toMatchObject({
      filename: "chart.webp",
      contentType: "image/webp",
      size: PNG_1X1.byteLength,
    });
    runtime.store.close();
  });

  it("returns 413 when the image exceeds the size limit", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const oversized = Buffer.alloc(MAX_IMAGE_BYTES + 1, 1);
    const raw = await runtime.app.request("/v1/lark/images", {
      method: "POST",
      headers: { "content-type": "image/png", ...authHeaders() },
      body: oversized,
    });
    expect(raw.status).toBe(413);

    const json = await runtime.app.request("/v1/lark/images", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ content_base64: oversized.toString("base64") }),
    });
    expect(json.status).toBe(413);
    expect(runtime.lark.uploads).toHaveLength(0);
    runtime.store.close();
  });
});

describe("POST /v1/lark/messages", () => {
  it("returns 403 when chat_id is not in LARK_ALLOWED_CHATS", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const response = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ chat_id: "oc_test_denied", markdown: "nope" }),
    });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: "chat_not_allowed" });
    expect(runtime.lark.sent).toHaveLength(0);
    runtime.store.close();
  });

  it("replies with markdown in thread", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    runtime.store.insertRun({
      runId: "01RUNPROACTIVE",
      scopeId: "lbs_proactive",
      attempt: 1,
      status: "completed",
      chatId: "oc_test_ops",
      messageId: "om_test_origin",
      threadId: "omt_test_thread",
      tokenHash: "deadbeef",
      lastSeq: 1,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      error: null,
    });

    const response = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({
        reply_to_message_id: "om_test_origin",
        markdown: "Follow-up summary",
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; message_ids: string[] };
    expect(body.ok).toBe(true);
    expect(body.message_ids).toEqual(["om_mem_1"]);
    expect(runtime.lark.replies).toEqual([
      { messageId: "om_test_origin", text: "Follow-up summary", replyInThread: true },
    ]);
    runtime.store.close();
  });

  it("replies with image_keys in thread", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const response = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({
        chat_id: "oc_test_ops",
        reply_to_message_id: "om_test_origin",
        image_keys: ["img_test_a", "img_test_b"],
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { message_ids: string[] };
    expect(body.message_ids).toEqual(["om_mem_1", "om_mem_2"]);
    expect(runtime.lark.imageReplies).toEqual([
      { messageId: "om_test_origin", imageKey: "img_test_a", replyInThread: true },
      { messageId: "om_test_origin", imageKey: "img_test_b", replyInThread: true },
    ]);
    runtime.store.close();
  });

  it("sends combined markdown and image_keys to a chat", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const response = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({
        chat_id: "oc_test_ops",
        markdown: "Here is the screenshot.",
        image_keys: ["img_test_shot"],
        reply_in_thread: true,
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; message_ids: string[] };
    expect(body.ok).toBe(true);
    expect(body.message_ids).toEqual(["om_mem_1", "om_mem_2"]);
    expect(runtime.lark.sent).toEqual([{ chatId: "oc_test_ops", text: "Here is the screenshot.", threadId: undefined }]);
    expect(runtime.lark.imageReplies).toEqual([
      { messageId: "om_mem_1", imageKey: "img_test_shot", replyInThread: true },
    ]);
    runtime.store.close();
  });

  it("sends markdown to chat_id", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const response = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ chat_id: "oc_test_ops", markdown: "Async result" }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, message_ids: ["om_mem_1"] });
    expect(runtime.lark.sent).toEqual([{ chatId: "oc_test_ops", text: "Async result", threadId: undefined }]);
    runtime.store.close();
  });

  it("rejects requests that omit both target and content", async () => {
    const runtime = createTestRuntime({ BRIDGE_PROACTIVE_TOKEN: PROACTIVE_TOKEN });
    const missingTarget = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ markdown: "hello" }),
    });
    expect(missingTarget.status).toBe(400);

    const missingContent = await runtime.app.request("/v1/lark/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ chat_id: "oc_test_ops" }),
    });
    expect(missingContent.status).toBe(400);
    runtime.store.close();
  });
});

describe("webhook routing ids", () => {
  it("includes chat_id and message_id in the webhook trigger JSON and run context", async () => {
    const bodies: string[] = [];
    const runtime = createTestRuntime({ LARK_REQUIRE_MENTION: "false" }, async (_input, init) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    });

    const event = larkMessageEvent({
      message_id: "om_test_route_1",
      chat_id: "oc_test_ops",
      chat_type: "group",
      thread_id: "omt_test_thread",
      root_id: "om_test_root",
      content: JSON.stringify({ text: "please follow up later" }),
      mentions: [],
    });
    event.header.event_id = "evt_route_ids";

    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    await waitFor(() => bodies.length > 0);
    expect(bodies[0]).toBeTruthy();

    const preview = JSON.parse(bodies[0] ?? "{}") as {
      run_id: string;
      chat_id: string;
      message_id: string;
      root_id?: string;
      thread_id: string | null;
      callback: { token: string };
    };
    expect(preview.chat_id).toBe("oc_test_ops");
    expect(preview.message_id).toBe("om_test_route_1");
    expect(preview.root_id).toBe("om_test_root");
    expect(preview.thread_id).toBe("omt_test_thread");
    const raw = bodies[0] ?? "";
    expect(raw.indexOf('"thread_id"')).toBeLessThan(raw.indexOf('"chat_id"'));
    expect(raw.indexOf('"chat_id"')).toBeLessThan(raw.indexOf('"callback"'));
    expect(raw.indexOf('"message_id"')).toBeLessThan(raw.indexOf('"callback"'));
    expect(raw.indexOf('"root_id"')).toBeLessThan(raw.indexOf('"callback"'));
    expect(raw.indexOf('"callback"')).toBeLessThan(raw.indexOf('"message"'));
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(3500);

    const contextResponse = await runtime.app.request(`/v1/runs/${preview.run_id}/context`, {
      headers: { authorization: `Bearer ${preview.callback.token}` },
    });
    expect(contextResponse.status).toBe(200);
    const context = (await contextResponse.json()) as {
      chat_id: string;
      message_id: string;
      root_id?: string;
    };
    expect(context.chat_id).toBe("oc_test_ops");
    expect(context.message_id).toBe("om_test_route_1");
    expect(context.root_id).toBe("om_test_root");
    runtime.store.close();
  });
});

describe("HttpLarkClient image upload", () => {
  it("posts multipart form data to Lark and returns image_key", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, body: init?.body });
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-test", expire: 7200 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ code: 0, data: { image_key: "img_uploaded" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = new HttpLarkClient(
      "https://open.larksuite.com",
      "cli_test_app",
      "lark_app_secret_test",
      createLogger("silent"),
      fetchImpl,
    );
    const imageKey = await client.uploadImage({
      bytes: PNG_1X1,
      filename: "screenshot.png",
      contentType: "image/png",
    });
    expect(imageKey).toBe("img_uploaded");
    const upload = calls.find((call) => call.url.endsWith("/open-apis/im/v1/images"));
    expect(upload).toBeTruthy();
    expect(upload?.body).toBeInstanceOf(FormData);
    const form = upload?.body as FormData;
    expect(form.get("image_type")).toBe("message");
    expect(form.get("image")).toBeTruthy();
  });
});
