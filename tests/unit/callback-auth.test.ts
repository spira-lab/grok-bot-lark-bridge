import { describe, expect, it } from "vitest";
import { mintCapabilityToken, hashCapabilityToken } from "../../src/auth/capability.js";
import { createTestRuntime, TEST_TOKEN_KEY } from "../helpers.js";

describe("POST /v1/runs/:id/events auth", () => {
  it("rejects missing or invalid capability tokens", async () => {
    const { app, store } = createTestRuntime();
    store.insertRun({
      runId: "01RUNAUTH",
      scopeId: "lbs_auth",
      attempt: 1,
      status: "running",
      chatId: "oc_test_dm",
      messageId: "om_test_1",
      threadId: null,
      tokenHash: "deadbeef",
      lastSeq: 0,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      error: null,
    });

    const missing = await app.request("/v1/runs/01RUNAUTH/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "progress", seq: 1, text: "working" }),
    });
    expect(missing.status).toBe(401);

    const bad = await app.request("/v1/runs/01RUNAUTH/events", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer lbcap.v1.nope.nope" },
      body: JSON.stringify({ type: "progress", seq: 1, text: "working" }),
    });
    expect(bad.status).toBe(401);
    store.close();
  });

  it("accepts a valid per-run token", async () => {
    const { app, store } = createTestRuntime();
    const token = mintCapabilityToken(TEST_TOKEN_KEY, {
      runId: "01RUNAUTH",
      scopeId: "lbs_auth",
      attempt: 1,
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    store.insertRun({
      runId: "01RUNAUTH",
      scopeId: "lbs_auth",
      attempt: 1,
      status: "running",
      chatId: "oc_test_dm",
      messageId: "om_test_1",
      threadId: null,
      tokenHash: hashCapabilityToken(token),
      lastSeq: 0,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      error: null,
    });

    const response = await app.request("/v1/runs/01RUNAUTH/events", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ type: "progress", seq: 1, text: "working" }),
    });
    expect(response.status).toBe(200);
    store.close();
  });
});
