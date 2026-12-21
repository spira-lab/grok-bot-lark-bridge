import { describe, expect, it } from "vitest";
import { parseAckReactionEmoji } from "../../src/config.js";
import { shouldAckWithReaction } from "../../src/runs/manager.js";
import { createTestRuntime, larkMessageEvent } from "../helpers.js";

async function waitForReply(runtime: ReturnType<typeof createTestRuntime>): Promise<void> {
  const started = Date.now();
  while (runtime.lark.replies.length < 1 && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function groupEvent(overrides: Record<string, unknown> = {}, senderOpenId = "ou_test_alice") {
  const event = larkMessageEvent({
    message_id: "om_test_group_1",
    chat_id: "oc_test_ops",
    chat_type: "group",
    content: JSON.stringify({ text: "standup notes" }),
    mentions: [],
    ...overrides,
  });
  event.header.event_id = String(overrides.event_id ?? "evt_group_1");
  event.event.sender.sender_id.open_id = senderOpenId;
  return event;
}

describe("Lark ack reaction", () => {
  it("defaults to OnIt and maps EYES to OnIt", () => {
    expect(parseAckReactionEmoji({})).toBe("OnIt");
    expect(parseAckReactionEmoji({ LARK_ACK_REACTION_EMOJI: "EYES" })).toBe("OnIt");
    expect(parseAckReactionEmoji({ LARK_ACK_REACTION_EMOJI: "THUMBSUP" })).toBe("THUMBSUP");
    expect(parseAckReactionEmoji({ LARK_ACK_REACTION_EMOJI: "off" })).toBeNull();
    expect(parseAckReactionEmoji({ LARK_ACK_REACTION_EMOJI: "" })).toBeNull();
  });

  it("acks DMs and @bot mentions, and stays quiet on unmentioned group messages", () => {
    expect(shouldAckWithReaction({ chatType: "p2p", mentionedBot: true })).toBe(true);
    expect(shouldAckWithReaction({ chatType: "group", mentionedBot: true })).toBe(true);
    expect(shouldAckWithReaction({ chatType: "group", mentionedBot: false })).toBe(false);
  });

  it("adds a reaction instead of a text ack and still replies with the final answer", async () => {
    const runtime = createTestRuntime({
      GROKBOT_WEBHOOK_URL: "",
    });
    const response = await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(larkMessageEvent()),
    });
    expect(response.status).toBe(200);
    await waitForReply(runtime);

    expect(runtime.lark.reactions).toEqual([{ messageId: "om_test_1", emojiType: "OnIt" }]);
    expect(runtime.lark.replies.some((reply) => reply.text.includes("Got it"))).toBe(false);
    runtime.store.close();
  });

  it("continues the run when the reaction API fails", async () => {
    const runtime = createTestRuntime({
      GROKBOT_WEBHOOK_URL: "",
    });
    runtime.lark.failReaction = true;

    const response = await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(larkMessageEvent()),
    });
    expect(response.status).toBe(200);
    await waitForReply(runtime);

    expect(runtime.lark.reactions).toEqual([]);
    expect(runtime.lark.replies.some((reply) => reply.text.includes("Grok Bot is not configured"))).toBe(true);
    runtime.store.close();
  });

  it("skips the reaction when LARK_ACK_REACTION_EMOJI=off", async () => {
    const runtime = createTestRuntime({
      GROKBOT_WEBHOOK_URL: "",
      LARK_ACK_REACTION_EMOJI: "off",
    });
    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(larkMessageEvent()),
    });
    await waitForReply(runtime);

    expect(runtime.lark.reactions).toEqual([]);
    runtime.store.close();
  });

  it("adds an upfront ack when a non-admin @mentions the bot in a group", async () => {
    const runtime = createTestRuntime({ GROKBOT_WEBHOOK_URL: "" });
    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        groupEvent({
          content: JSON.stringify({ text: "@_user_1 please summarize" }),
          mentions: [{ key: "@_user_1", name: "bot", id: { open_id: "ou_test_bot" } }],
        }),
      ),
    });
    await waitForReply(runtime);
    expect(runtime.lark.reactions).toEqual([{ messageId: "om_test_group_1", emojiType: "OnIt" }]);
    runtime.store.close();
  });

  it("adds an upfront ack when an admin @mentions the bot in a group", async () => {
    const runtime = createTestRuntime({ GROKBOT_WEBHOOK_URL: "" });
    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        groupEvent(
          {
            content: JSON.stringify({ text: "@_user_1 please summarize" }),
            mentions: [{ key: "@_user_1", name: "bot", id: { open_id: "ou_test_bot" } }],
          },
          "ou_test_admin",
        ),
      ),
    });
    await waitForReply(runtime);
    expect(runtime.lark.reactions).toEqual([{ messageId: "om_test_group_1", emojiType: "OnIt" }]);
    runtime.store.close();
  });

  it("does not add an upfront ack for an unmentioned group message from a non-admin", async () => {
    const runtime = createTestRuntime({
      GROKBOT_WEBHOOK_URL: "",
      LARK_REQUIRE_MENTION: "false",
    });
    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(groupEvent()),
    });
    await waitForReply(runtime);
    expect(runtime.lark.reactions).toEqual([]);
    expect(runtime.lark.replies.some((reply) => reply.text.includes("Grok Bot is not configured"))).toBe(true);
    runtime.store.close();
  });

  it("does not add an upfront ack for an unmentioned group message from an admin", async () => {
    const runtime = createTestRuntime({ GROKBOT_WEBHOOK_URL: "" });
    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(groupEvent({}, "ou_test_admin")),
    });
    await waitForReply(runtime);
    expect(runtime.lark.reactions).toEqual([]);
    expect(runtime.lark.replies.some((reply) => reply.text.includes("Grok Bot is not configured"))).toBe(true);
    runtime.store.close();
  });
});
