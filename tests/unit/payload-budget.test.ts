import { describe, expect, it } from "vitest";
import { buildTriggerPayload, previewWebhookPayload, shrinkPayload } from "../../src/grokbot/payload.js";

function samplePayload(overrides: { token?: string; contextCount?: number; messageText?: string } = {}) {
  const contextCount = overrides.contextCount ?? 12;
  return buildTriggerPayload({
    runId: "01RUNBUDGET",
    attempt: 1,
    scopeId: "lbs_budget",
    sourceKind: "im_group",
    chatLabel: "group",
    actorId: "u_testactor",
    mentionedBot: false,
    chatType: "group",
    threadId: null,
    chatId: "oc_test_ops",
    messageId: "om_test_group_1",
    text: overrides.messageText ?? "latest question",
    history: {
      note: "history",
      truncated: false,
      summary: "group",
      turns: [
        { role: "user", text: "sqlite-old", at: 1 },
        { role: "assistant", text: "sqlite-reply", at: 2 },
      ],
    },
    contextMessages: {
      note: "context",
      truncated: false,
      messages: Array.from({ length: contextCount }, (_, index) => ({
        sender_id: `u_sender${index}`,
        sender_type: "user",
        text: `context-message-${index}-${"x".repeat(180)}`,
        at: index,
      })),
    },
    callbackUrl: "http://127.0.0.1:8080/v1/runs/01RUNBUDGET/events",
    contextUrl: "http://127.0.0.1:8080/v1/runs/01RUNBUDGET/context",
    token: overrides.token ?? "lbcap.v1.test.token",
    expiresAt: 1_800_000_000,
  });
}

describe("trigger payload size budget", () => {
  it("serializes callback and callback.token before history and context_messages", () => {
    const body = JSON.stringify(samplePayload());
    const callbackAt = body.indexOf('"callback"');
    const tokenAt = body.indexOf('"token"');
    const historyAt = body.indexOf('"history"');
    const contextAt = body.indexOf('"context_messages"');
    const messageAt = body.indexOf('"message"');

    expect(callbackAt).toBeGreaterThan(-1);
    expect(tokenAt).toBeGreaterThan(callbackAt);
    expect(body.indexOf('"chat_id"')).toBeGreaterThan(-1);
    expect(body.indexOf('"message_id"')).toBeGreaterThan(-1);
    expect(body.indexOf('"chat_id"')).toBeLessThan(callbackAt);
    expect(body.indexOf('"message_id"')).toBeLessThan(callbackAt);
    expect(callbackAt).toBeLessThan(messageAt);
    expect(tokenAt).toBeLessThan(historyAt);
    expect(tokenAt).toBeLessThan(contextAt);
    expect(tokenAt).toBeLessThan(1024);
  });

  it("drops oldest group context messages before history turns to stay within the byte budget", () => {
    const payload = samplePayload();
    const full = JSON.stringify(payload);
    expect(Buffer.byteLength(full)).toBeGreaterThan(1800);

    const shrunk = shrinkPayload(payload, 1800);
    expect(Buffer.byteLength(shrunk)).toBeLessThanOrEqual(1800);
    const parsed = JSON.parse(shrunk) as {
      context_truncated: boolean;
      context_messages: { messages: Array<{ text: string }>; truncated: boolean };
      history: { turns: Array<{ text: string }>; truncated: boolean };
      message: { text: string };
      callback: { token: string; context_url: string };
    };
    expect(parsed.context_truncated).toBe(true);
    expect(parsed.context_messages.truncated).toBe(true);
    expect(parsed.context_messages.messages.length).toBeLessThan(12);
    if (parsed.context_messages.messages.length > 0) {
      expect(parsed.context_messages.messages.at(-1)?.text.startsWith("context-message-11-")).toBe(true);
    }
    expect(parsed.message.text).toBe("latest question");
    expect(parsed.callback.token).toBe("lbcap.v1.test.token");
    expect(parsed.callback.context_url).toContain("/v1/runs/01RUNBUDGET/context");
  });

  it("keeps a large group-chat webhook preview under 3500 bytes with an intact callback token", () => {
    const token = "lbcap.v1.previewtoken.signaturevalue";
    const payload = samplePayload({
      token,
      contextCount: 24,
      messageText: `please summarize ${"group-chat ".repeat(80)}`,
    });
    payload.history.turns = Array.from({ length: 20 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      text: `history-turn-${index}-${"y".repeat(400)}`,
      at: index,
    }));
    payload.context_messages.messages = payload.context_messages.messages.map((item, index) => ({
      ...item,
      text: `context-message-${index}-${"z".repeat(500)}`,
    }));

    const full = JSON.stringify(payload);
    expect(Buffer.byteLength(full)).toBeGreaterThan(10_000);

    const preview = previewWebhookPayload(payload, 3500);
    expect(Buffer.byteLength(preview.body)).toBeLessThanOrEqual(3500);
    expect(preview.contextTruncated).toBe(true);

    const parsed = JSON.parse(preview.body) as {
      context_truncated: boolean;
      callback: { token: string; context_url: string };
    };
    expect(parsed.context_truncated).toBe(true);
    expect(parsed.callback.token).toBe(token);
    expect(preview.body.includes(token)).toBe(true);
    expect(parsed.callback.context_url).toBe("http://127.0.0.1:8080/v1/runs/01RUNBUDGET/context");
    expect(preview.body.indexOf('"token"')).toBeLessThan(preview.body.indexOf('"history"'));
    expect(preview.body.indexOf('"token"')).toBeLessThan(1024);
  });
});
