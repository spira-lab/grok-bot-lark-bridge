import { describe, expect, it } from "vitest";
import { parseAckReactionEmoji } from "../../src/config.js";
import { createTestRuntime, larkMessageEvent } from "../helpers.js";

describe("Lark ack reaction", () => {
  it("defaults to OnIt and maps EYES to OnIt", () => {
    expect(parseAckReactionEmoji({})).toBe("OnIt");
    expect(parseAckReactionEmoji({ LARK_ACK_REACTION_EMOJI: "EYES" })).toBe("OnIt");
    expect(parseAckReactionEmoji({ LARK_ACK_REACTION_EMOJI: "THUMBSUP" })).toBe("THUMBSUP");
    expect(parseAckReactionEmoji({ LARK_ACK_REACTION_EMOJI: "off" })).toBeNull();
    expect(parseAckReactionEmoji({ LARK_ACK_REACTION_EMOJI: "" })).toBeNull();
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

    const started = Date.now();
    while (runtime.lark.replies.length < 1 && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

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

    const started = Date.now();
    while (runtime.lark.replies.length < 1 && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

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

    const started = Date.now();
    while (runtime.lark.replies.length < 1 && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(runtime.lark.reactions).toEqual([]);
    runtime.store.close();
  });
});
