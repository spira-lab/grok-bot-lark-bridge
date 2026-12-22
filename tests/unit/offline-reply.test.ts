import { describe, expect, it, vi } from "vitest";
import type { NormalizedMessage } from "../../src/lark/types.js";
import { createTestRuntime, larkMessageEvent } from "../helpers.js";
import { normalizeMessageEvent } from "../../src/lark/normalize.js";

const TEXT = "The bot is paused.";

function message(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  const base = normalizeMessageEvent(larkMessageEvent() as never, "ou_test_bot");
  if (!base) throw new Error("expected a normalized message");
  return { ...base, ...overrides };
}

function setup(env: Record<string, string>) {
  const fetchImpl = vi.fn(async () => new Response("{}", { status: 202 }));
  return { fetchImpl, runtime: createTestRuntime(env, fetchImpl as unknown as typeof fetch) };
}

describe("offline reply", () => {
  it("answers a DM with the fixed text and does not trigger Grok Bot", async () => {
    const { runtime, fetchImpl } = setup({ OFFLINE_REPLY_TEXT: TEXT });
    await runtime.runs.handleMessage(message());
    expect(runtime.lark.replies).toEqual([{ messageId: "om_test_1", text: TEXT, replyInThread: false }]);
    expect(runtime.lark.reactions).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
    runtime.store.close();
  });

  it("answers group mentions in their thread and stays quiet on other group messages", async () => {
    const { runtime, fetchImpl } = setup({ OFFLINE_REPLY_TEXT: TEXT, LARK_REQUIRE_MENTION: "false" });
    const group = { chatType: "group" as const, chatId: "oc_test_ops" };
    await runtime.runs.handleMessage(message({ ...group, mentionedBot: false }));
    expect(runtime.lark.replies).toEqual([]);
    await runtime.runs.handleMessage(message({ ...group, mentionedBot: true, threadId: "omt_test" }));
    expect(runtime.lark.replies).toEqual([{ messageId: "om_test_1", text: TEXT, replyInThread: true }]);
    expect(fetchImpl).not.toHaveBeenCalled();
    runtime.store.close();
  });

  it("does not answer senders outside the allowlist", async () => {
    const { runtime } = setup({ OFFLINE_REPLY_TEXT: TEXT });
    await runtime.runs.handleMessage(message({ senderOpenId: "ou_stranger" }));
    expect(runtime.lark.replies).toEqual([]);
    runtime.store.close();
  });

  it("triggers Grok Bot as usual when the text is empty", async () => {
    const { runtime, fetchImpl } = setup({ OFFLINE_REPLY_TEXT: "" });
    await runtime.runs.handleMessage(message());
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(runtime.lark.replies).toEqual([]);
    runtime.store.close();
  });
});
