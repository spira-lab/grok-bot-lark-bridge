import { describe, expect, it } from "vitest";
import { hashCapabilityToken, mintCapabilityToken } from "../../src/auth/capability.js";
import { runEventSchema } from "../../src/api/schemas.js";
import { createTestRuntime, TEST_TOKEN_KEY } from "../helpers.js";

describe("no_reply callback", () => {
  it("accepts a no_reply event in the run callback schema", () => {
    expect(runEventSchema.parse({ type: "no_reply", seq: 1 })).toEqual({ type: "no_reply", seq: 1 });
    const withReason = runEventSchema.parse({ type: "no_reply", seq: 2, reason: "teammate chatter" });
    expect(withReason).toEqual({ type: "no_reply", seq: 2, reason: "teammate chatter" });
  });

  it("completes the run without sending a Lark message or storing an assistant turn", async () => {
    const runtime = createTestRuntime();
    const now = Date.now();
    runtime.store.upsertScope("lbs_noreply", "im:oc_test_ops", "oc_test_ops", null, "group", now);
    runtime.store.appendTurn("lbs_noreply", "user", "anyone free for lunch?", now);

    const token = mintCapabilityToken(TEST_TOKEN_KEY, {
      runId: "01RUNNOREPLY",
      scopeId: "lbs_noreply",
      attempt: 1,
      exp: Math.floor(now / 1000) + 600,
    });
    runtime.store.insertRun({
      runId: "01RUNNOREPLY",
      scopeId: "lbs_noreply",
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

    const response = await runtime.app.request("/v1/runs/01RUNNOREPLY/events", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ type: "no_reply", seq: 1, reason: "unrelated teammate chatter" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(runtime.store.getRun("01RUNNOREPLY")?.status).toBe("completed");
    expect(runtime.store.getRun("01RUNNOREPLY")?.error).toBeNull();
    expect(runtime.lark.replies).toEqual([]);
    expect(runtime.lark.sent).toEqual([]);
    expect(runtime.store.listRecentTurns("lbs_noreply", 12)).toEqual([
      { role: "user", text: "anyone free for lunch?", at: now },
    ]);
    runtime.store.close();
  });
});
