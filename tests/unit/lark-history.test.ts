import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger.js";
import { HttpLarkClient } from "../../src/lark/client.js";
import { chronologicalHistory, extractPostText, parseHistoryItems } from "../../src/lark/history.js";
import { normalizeMessageEvent } from "../../src/lark/normalize.js";
import { selectContextMessages } from "../../src/runs/manager.js";
import { createTestRuntime, larkMessageEvent } from "../helpers.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Lark chat and thread history", () => {
  it("parses text and post content and skips deleted messages", () => {
    const items = parseHistoryItems([
      {
        message_id: "om_test_old",
        msg_type: "text",
        create_time: "1700000000000",
        deleted: false,
        sender: { id: "ou_test_alice", sender_type: "user" },
        body: { content: JSON.stringify({ text: "first" }) },
      },
      {
        message_id: "om_test_deleted",
        msg_type: "text",
        deleted: true,
        sender: { id: "ou_test_bob", sender_type: "user" },
        body: { content: JSON.stringify({ text: "gone" }) },
      },
      {
        message_id: "om_test_post",
        msg_type: "post",
        create_time: "1700000001000",
        sender: { id: "ou_test_bob", sender_type: "user" },
        body: {
          content: JSON.stringify({
            zh_cn: {
              title: "Notes",
              content: [[{ tag: "text", text: "hello " }, { tag: "a", text: "docs", href: "https://example.invalid" }]],
            },
          }),
        },
      },
    ]);

    expect(items.map((item) => item.text)).toEqual(["first", "Notes hello docs"]);
    expect(extractPostText("not-json")).toBe("not-json");
    expect(chronologicalHistory([{ messageId: "b" }, { messageId: "a" }] as never).map((item) => item.messageId)).toEqual([
      "a",
      "b",
    ]);
  });

  it("fetches chat history newest-first and reverses to chronological order", async () => {
    const calls: string[] = [];
    const client = new HttpLarkClient(
      "https://open.example.invalid",
      "cli_test_app",
      "lark_app_secret_test",
      createLogger("silent"),
      async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/tenant_access_token/")) {
          return jsonResponse({ code: 0, tenant_access_token: "t_test", expire: 7200 });
        }
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: "om_test_new",
                msg_type: "text",
                create_time: "1700000002000",
                sender: { id: "ou_test_bob", sender_type: "user" },
                body: { content: JSON.stringify({ text: "second" }) },
              },
              {
                message_id: "om_test_old",
                msg_type: "text",
                create_time: "1700000001000",
                sender: { id: "ou_test_alice", sender_type: "user" },
                body: { content: JSON.stringify({ text: "first" }) },
              },
            ],
          },
        });
      },
    );

    const messages = await client.listRecentMessages({ chatId: "oc_test_ops", threadId: null, limit: 15 });
    expect(calls.some((url) => url.includes("container_id_type=chat") && url.includes("container_id=oc_test_ops"))).toBe(
      true,
    );
    expect(calls.some((url) => url.includes("sort_type=ByCreateTimeDesc"))).toBe(true);
    expect(messages.map((item) => item.text)).toEqual(["first", "second"]);
  });

  it("fetches thread history when a thread id is present", async () => {
    const calls: string[] = [];
    const client = new HttpLarkClient(
      "https://open.example.invalid",
      "cli_test_app",
      "lark_app_secret_test",
      createLogger("silent"),
      async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/tenant_access_token/")) {
          return jsonResponse({ code: 0, tenant_access_token: "t_test", expire: 7200 });
        }
        return jsonResponse({ code: 0, data: { items: [] } });
      },
    );

    await client.listRecentMessages({ chatId: "oc_test_ops", threadId: "omt_test_topic", limit: 10 });
    expect(
      calls.some((url) => url.includes("container_id_type=thread") && url.includes("container_id=omt_test_topic")),
    ).toBe(true);
  });

  it("throws on permission errors so the run manager can fail open", async () => {
    const client = new HttpLarkClient(
      "https://open.example.invalid",
      "cli_test_app",
      "lark_app_secret_test",
      createLogger("silent"),
      async (input) => {
        const url = String(input);
        if (url.includes("/tenant_access_token/")) {
          return jsonResponse({ code: 0, tenant_access_token: "t_test", expire: 7200 });
        }
        return jsonResponse({ code: 99991672, msg: "permission denied" }, 400);
      },
    );

    await expect(client.listRecentMessages({ chatId: "oc_test_ops", threadId: null, limit: 15 })).rejects.toThrow(
      "lark_api_failed",
    );
  });

  it("turns post and image messages into readable context text with image markers", () => {
    const directPost = {
      title: "Launch",
      content: [
        [
          { tag: "text", text: "see " },
          { tag: "a", text: "notes", href: "https://example.invalid/notes" },
          { tag: "at", user_id: "ou_test_alice", user_name: "Ada" },
        ],
        [{ tag: "img", image_key: "img_direct_1" }],
      ],
    };
    const localePost = {
      en_us: {
        title: "English title",
        content: [[{ tag: "text", text: "hello @_user_1" }, { tag: "img", image_key: "img_locale_en" }]],
      },
    };
    const items = parseHistoryItems([
      {
        message_id: "om_test_image",
        msg_type: "image",
        create_time: "1700000001000",
        sender: { id: "ou_test_alice", sender_type: "user" },
        body: { content: JSON.stringify({ image_key: "img_only_1" }) },
      },
      {
        message_id: "om_test_post",
        msg_type: "post",
        create_time: "1700000002000",
        sender: { id: "ou_test_bob", sender_type: "user" },
        body: { content: JSON.stringify(directPost) },
      },
      {
        message_id: "om_test_locale",
        msg_type: "post",
        create_time: "1700000003000",
        sender: { id: "ou_test_bob", sender_type: "user" },
        mentions: [{ key: "@_user_1", name: "Ada" }],
        body: { content: JSON.stringify(localePost) },
      },
    ]);

    expect(items.map((item) => item.text)).toEqual([
      "[image: img_only_1]",
      "Launch see notes @Ada [image: img_direct_1]",
      "English title hello @Ada [image: img_locale_en]",
    ]);
  });

  it("extracts inbound post and image webhook text instead of raw JSON", () => {
    const post = larkMessageEvent({
      message_id: "om_test_post",
      message_type: "post",
      content: JSON.stringify({
        zh_cn: {
          title: "Locale title",
          content: [[{ tag: "text", text: "locale body" }, { tag: "img", image_key: "img_locale_1" }]],
        },
        en_us: {
          title: "Ignored title",
          content: [[{ tag: "img", image_key: "img_locale_en" }]],
        },
      }),
    });
    const image = larkMessageEvent({
      message_id: "om_test_image",
      message_type: "image",
      content: JSON.stringify({ image_key: "img_only_1" }),
    });

    expect(normalizeMessageEvent(post, "ou_test_bot")?.text).toBe("Locale title locale body [image: img_locale_1]");
    expect(normalizeMessageEvent(image, "ou_test_bot")?.text).toBe("[image: img_only_1]");
  });

  it("puts readable post text and image markers on the inbound trigger payload", async () => {
    const bodies: string[] = [];
    const runtime = createTestRuntime({}, async (_input, init) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    });
    const event = larkMessageEvent({
      message_id: "om_test_post_dm",
      message_type: "post",
      content: JSON.stringify({
        title: "Status",
        content: [[{ tag: "text", text: "deploy failed" }, { tag: "img", image_key: "img_inbound_1" }]],
      }),
    });
    event.header.event_id = "evt_post_inbound";

    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });

    const started = Date.now();
    while (bodies.length < 1 && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const payload = JSON.parse(bodies[0] ?? "{}") as { message: { text: string } };
    expect(payload.message.text).toBe("Status deploy failed [image: img_inbound_1]");
    runtime.store.close();
  });

  it("deduplicates the triggering message and pseudonymizes sender ids", () => {
    const selected = selectContextMessages(
      [
        {
          messageId: "om_test_old",
          senderId: "ou_test_alice",
          senderType: "user",
          text: "first",
          createTimeMs: 1,
        },
        {
          messageId: "om_test_group_1",
          senderId: "ou_test_bob",
          senderType: "user",
          text: "trigger",
          createTimeMs: 2,
        },
      ],
      { messageId: "om_test_group_1", text: "trigger" },
      15,
      (senderId) => `mapped_${senderId.slice(-5)}`,
    );
    expect(selected.messages).toEqual([
      { sender_id: "mapped_alice", sender_type: "user", text: "first", at: 1 },
    ]);
  });

  it("includes group context in the Grok Bot payload and falls back when Lark history fails", async () => {
    const bodies: string[] = [];
    const runtime = createTestRuntime(
      { LARK_REQUIRE_MENTION: "false", EGRESS_PSEUDONYMIZE_USERS: "true" },
      async (_input, init) => {
        bodies.push(String(init?.body ?? ""));
        return new Response(null, { status: 204 });
      },
    );
    runtime.lark.historyMessages = [
      {
        messageId: "om_test_old",
        senderId: "ou_test_alice",
        senderType: "user",
        text: "earlier context",
        createTimeMs: 1,
      },
      {
        messageId: "om_test_group_1",
        senderId: "ou_test_bob",
        senderType: "user",
        text: "standup notes",
        createTimeMs: 2,
      },
    ];

    const event = larkMessageEvent({
      message_id: "om_test_group_1",
      chat_id: "oc_test_ops",
      chat_type: "group",
      content: JSON.stringify({ text: "standup notes" }),
      mentions: [],
    });
    event.header.event_id = "evt_group_ctx";
    event.event.sender.sender_id.open_id = "ou_test_alice";

    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });

    const started = Date.now();
    while (bodies.length < 1 && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const payload = JSON.parse(bodies[0] ?? "{}") as {
      mentioned_bot: boolean;
      chat_type: string;
      thread_id: string | null;
      context_messages: { messages: Array<{ text: string; sender_id: string }> };
      callback: { how: string };
      history: { turns: unknown[] };
    };
    expect(payload.mentioned_bot).toBe(false);
    expect(payload.chat_type).toBe("group");
    expect(payload.thread_id).toBeNull();
    expect(payload.context_messages.messages.map((item) => item.text)).toEqual(["earlier context"]);
    expect(payload.context_messages.messages[0]?.sender_id.startsWith("u_")).toBe(true);
    expect(payload.callback.how).toContain("no_reply");
    expect(runtime.lark.historyQueries[0]).toMatchObject({ chatId: "oc_test_ops", threadId: null });
    runtime.store.close();

    const fallbackBodies: string[] = [];
    const fallback = createTestRuntime({ LARK_REQUIRE_MENTION: "false" }, async (_input, init) => {
      fallbackBodies.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    });
    fallback.lark.failHistory = true;
    const fallbackEvent = larkMessageEvent({
      message_id: "om_test_group_2",
      chat_id: "oc_test_ops",
      chat_type: "group",
      content: JSON.stringify({ text: "still here" }),
      mentions: [],
    });
    fallbackEvent.header.event_id = "evt_group_fallback";
    await fallback.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(fallbackEvent),
    });
    const fallbackStarted = Date.now();
    while (fallbackBodies.length < 1 && Date.now() - fallbackStarted < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const fallbackPayload = JSON.parse(fallbackBodies[0] ?? "{}") as {
      context_messages: { messages: unknown[] };
      history: { turns: Array<{ text: string }> };
      message: { text: string };
    };
    expect(fallbackPayload.message.text).toBe("still here");
    expect(fallbackPayload.context_messages.messages).toEqual([]);
    expect(fallback.lark.replies).toEqual([]);
    fallback.store.close();
  });
});
