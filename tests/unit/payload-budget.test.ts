import { describe, expect, it } from "vitest";
import { buildTriggerPayload, shrinkPayload } from "../../src/grokbot/payload.js";

describe("trigger payload size budget", () => {
  it("drops oldest group context messages before history turns to stay within the byte budget", () => {
    const payload = buildTriggerPayload({
      runId: "01RUNBUDGET",
      attempt: 1,
      scopeId: "lbs_budget",
      sourceKind: "im_group",
      chatLabel: "group",
      actorId: "u_testactor",
      mentionedBot: false,
      chatType: "group",
      threadId: null,
      text: "latest question",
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
        messages: Array.from({ length: 12 }, (_, index) => ({
          sender_id: `u_sender${index}`,
          sender_type: "user",
          text: `context-message-${index}-${"x".repeat(180)}`,
          at: index,
        })),
      },
      callbackUrl: "http://127.0.0.1:8080/v1/runs/01RUNBUDGET/events",
      token: "lbcap.v1.test.token",
      expiresAt: 1_800_000_000,
    });

    const full = JSON.stringify(payload);
    expect(Buffer.byteLength(full)).toBeGreaterThan(1800);

    const shrunk = shrinkPayload(payload, 1800);
    expect(Buffer.byteLength(shrunk)).toBeLessThanOrEqual(1800);
    const parsed = JSON.parse(shrunk) as {
      context_messages: { messages: Array<{ text: string }>; truncated: boolean };
      history: { turns: Array<{ text: string }>; truncated: boolean };
      message: { text: string };
    };
    expect(parsed.context_messages.truncated).toBe(true);
    expect(parsed.context_messages.messages.length).toBeLessThan(12);
    if (parsed.context_messages.messages.length > 0) {
      expect(parsed.context_messages.messages.at(-1)?.text.startsWith("context-message-11-")).toBe(true);
    }
    expect(parsed.message.text).toBe("latest question");
  });
});
