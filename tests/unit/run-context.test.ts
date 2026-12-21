import { describe, expect, it } from "vitest";
import { hashCapabilityToken, mintCapabilityToken } from "../../src/auth/capability.js";
import { createTestRuntime, larkMessageEvent, TEST_TOKEN_KEY } from "../helpers.js";

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate() && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("GET /v1/runs/:id/context", () => {
  it("returns the full stored context for a valid Bearer token", async () => {
    const bodies: string[] = [];
    const runtime = createTestRuntime({ LARK_REQUIRE_MENTION: "false" }, async (_input, init) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    });

    const longEarlier = `earlier context ${"detail ".repeat(80)}`.trim();
    runtime.lark.historyMessages = [
      {
        messageId: "om_test_old",
        senderId: "ou_test_alice",
        senderType: "user",
        text: longEarlier,
        createTimeMs: 1,
      },
      {
        messageId: "om_test_group_1",
        senderId: "ou_test_bob",
        senderType: "user",
        text: "please summarize the thread",
        createTimeMs: 2,
      },
    ];

    const event = larkMessageEvent({
      message_id: "om_test_group_1",
      chat_id: "oc_test_ops",
      chat_type: "group",
      content: JSON.stringify({ text: "please summarize the thread" }),
      mentions: [],
    });
    event.header.event_id = "evt_group_full_ctx";

    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    await waitFor(() => bodies.length > 0);
    expect(bodies[0]).toBeTruthy();

    const preview = JSON.parse(bodies[0] ?? "{}") as {
      run_id: string;
      callback: { token: string; context_url: string };
    };
    expect(preview.callback.context_url).toContain(`/v1/runs/${preview.run_id}/context`);

    const response = await runtime.app.request(`/v1/runs/${preview.run_id}/context`, {
      headers: { authorization: `Bearer ${preview.callback.token}` },
    });
    expect(response.status).toBe(200);
    const context = (await response.json()) as {
      run_id: string;
      scope_id: string;
      chat_type: string;
      mentioned_bot: boolean;
      thread_id: string | null;
      chat_id: string;
      message_id: string;
      actor: { id: string };
      message: { text: string };
      context_messages: { messages: Array<{ text: string }> };
      history: { turns: unknown[] };
    };
    expect(context.run_id).toBe(preview.run_id);
    expect(context.chat_type).toBe("group");
    expect(context.mentioned_bot).toBe(false);
    expect(context.thread_id).toBeNull();
    expect(context.chat_id).toBe("oc_test_ops");
    expect(context.message_id).toBe("om_test_group_1");
    expect(context.actor.id.startsWith("u_")).toBe(true);
    expect(context.message.text).toBe("please summarize the thread");
    expect(context.context_messages.messages.map((item) => item.text)).toEqual([longEarlier]);
    expect(Array.isArray(context.history.turns)).toBe(true);
    runtime.store.close();
  });

  it("keeps a large group webhook preview under 3500 bytes and serves the untruncated context", async () => {
    const bodies: string[] = [];
    const runtime = createTestRuntime({ LARK_REQUIRE_MENTION: "false" }, async (_input, init) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    });

    runtime.lark.historyMessages = Array.from({ length: 21 }, (_, index) => ({
      messageId: index === 20 ? "om_test_group_big" : `om_test_old_${index}`,
      senderId: "ou_test_alice",
      senderType: "user",
      text: `group-message-${index}-${"context ".repeat(60)}`.trim(),
      createTimeMs: index + 1,
    }));

    const event = larkMessageEvent({
      message_id: "om_test_group_big",
      chat_id: "oc_test_ops",
      chat_type: "group",
      content: JSON.stringify({ text: runtime.lark.historyMessages.at(-1)?.text }),
      mentions: [],
    });
    event.header.event_id = "evt_group_big_ctx";

    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    await waitFor(() => bodies.length > 0);

    const body = bodies[0] ?? "";
    expect(Buffer.byteLength(body)).toBeGreaterThan(0);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(3500);
    const preview = JSON.parse(body) as {
      run_id: string;
      context_truncated: boolean;
      callback: { token: string; context_url: string };
      context_messages: { messages: Array<{ text: string }> };
    };
    expect(preview.context_truncated).toBe(true);
    expect(preview.callback.token.startsWith("lbcap.v1.")).toBe(true);
    expect(body.includes(preview.callback.token)).toBe(true);
    expect(preview.callback.context_url).toContain(`/v1/runs/${preview.run_id}/context`);
    expect(body.indexOf('"callback"')).toBeLessThan(body.indexOf('"history"'));
    expect(body.indexOf('"token"')).toBeLessThan(body.indexOf('"context_messages"'));
    expect(body.indexOf('"token"')).toBeLessThan(1024);

    const response = await runtime.app.request(`/v1/runs/${preview.run_id}/context`, {
      headers: { authorization: `Bearer ${preview.callback.token}` },
    });
    expect(response.status).toBe(200);
    const context = (await response.json()) as {
      context_messages: { messages: Array<{ text: string }> };
      message: { text: string };
    };
    expect(context.context_messages.messages.length).toBe(20);
    expect(context.context_messages.messages[0]?.text.startsWith("group-message-0-")).toBe(true);
    expect(context.message.text.startsWith("group-message-20-")).toBe(true);
    expect(JSON.stringify(context).length).toBeGreaterThan(body.length);
    runtime.store.close();
  });

  it("rejects missing, invalid, expired, and superseded tokens", async () => {
    const runtime = createTestRuntime();
    const now = Date.now();
    const token = mintCapabilityToken(TEST_TOKEN_KEY, {
      runId: "01RUNCONTEXT",
      scopeId: "lbs_context",
      attempt: 1,
      exp: Math.floor(now / 1000) + 600,
    });
    runtime.store.insertRun({
      runId: "01RUNCONTEXT",
      scopeId: "lbs_context",
      attempt: 1,
      status: "running",
      chatId: "oc_test_ops",
      messageId: "om_test_group_1",
      threadId: null,
      tokenHash: hashCapabilityToken(token),
      lastSeq: 0,
      createdAt: now,
      expiresAt: now + 60_000,
      error: null,
    });
    runtime.store.saveRunContext(
      "01RUNCONTEXT",
      JSON.stringify({
        run_id: "01RUNCONTEXT",
        scope_id: "lbs_context",
        chat_type: "group",
        mentioned_bot: true,
        thread_id: null,
        actor: { id: "u_testactor" },
        message: { text: "hello", format: "plain" },
        context_messages: { note: "context", messages: [], truncated: false },
        history: { note: "history", turns: [], truncated: false, summary: "group" },
      }),
      now,
    );

    const missing = await runtime.app.request("/v1/runs/01RUNCONTEXT/context");
    expect(missing.status).toBe(401);

    const invalid = await runtime.app.request("/v1/runs/01RUNCONTEXT/context", {
      headers: { authorization: "Bearer lbcap.v1.nope.nope" },
    });
    expect(invalid.status).toBe(401);

    const unknown = await runtime.app.request("/v1/runs/01UNKNOWNRUN/context", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(unknown.status).toBe(404);

    const expiredToken = mintCapabilityToken(TEST_TOKEN_KEY, {
      runId: "01RUNCONTEXT",
      scopeId: "lbs_context",
      attempt: 1,
      exp: Math.floor(now / 1000) - 10,
    });
    runtime.store.updateRun("01RUNCONTEXT", { tokenHash: hashCapabilityToken(expiredToken) });
    const expired = await runtime.app.request("/v1/runs/01RUNCONTEXT/context", {
      headers: { authorization: `Bearer ${expiredToken}` },
    });
    expect(expired.status).toBe(401);

    runtime.store.updateRun("01RUNCONTEXT", { tokenHash: hashCapabilityToken(token), attempt: 2 });
    const superseded = await runtime.app.request("/v1/runs/01RUNCONTEXT/context", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(superseded.status).toBe(410);

    runtime.store.updateRun("01RUNCONTEXT", { attempt: 1, expiresAt: now - 1, status: "running" });
    const expiredRun = await runtime.app.request("/v1/runs/01RUNCONTEXT/context", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(expiredRun.status).toBe(410);

    runtime.store.close();
  });
});
