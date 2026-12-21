import { describe, expect, it } from "vitest";
import { encryptLarkPayload, larkSignature } from "../../src/lark/crypto.js";
import { createTestRuntime, larkMessageEvent } from "../helpers.js";

describe("POST /lark/events", () => {
  it("answers the URL verification challenge", async () => {
    const { app, store } = createTestRuntime();
    const response = await app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        challenge: "challenge-token-1",
        token: "lark_verification_token_test",
        type: "url_verification",
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ challenge: "challenge-token-1" });
    store.close();
  });

  it("rejects a bad verification token", async () => {
    const { app, store } = createTestRuntime();
    const response = await app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        challenge: "challenge-token-1",
        token: "wrong",
        type: "url_verification",
      }),
    });
    expect(response.status).toBe(401);
    store.close();
  });

  it("fail-closes when Lark is unconfigured", async () => {
    const { app, store } = createTestRuntime({ LARK_VERIFICATION_TOKEN: "" });
    const response = await app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge: "x", token: "y", type: "url_verification" }),
    });
    expect(response.status).toBe(503);
    const health = await app.request("/healthz");
    expect(health.status).toBe(200);
    store.close();
  });

  it("deduplicates repeated event ids", async () => {
    const { app, store } = createTestRuntime();
    const event = larkMessageEvent();
    const first = await app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    const second = await app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    expect(first.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, duplicate: true });
    store.close();
  });

  it("verifies signatures and decrypts payloads when an encrypt key is set", async () => {
    const encryptKey = "lark_encrypt_key_test";
    const { app, store } = createTestRuntime({ LARK_ENCRYPT_KEY: encryptKey });
    const plain = JSON.stringify({
      challenge: "encrypted-challenge",
      token: "lark_verification_token_test",
      type: "url_verification",
    });
    const rawBody = JSON.stringify({ encrypt: encryptLarkPayload(plain, encryptKey) });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = "nonce-1";
    const signature = larkSignature(timestamp, nonce, encryptKey, rawBody);

    const response = await app.request("/lark/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lark-request-timestamp": timestamp,
        "x-lark-request-nonce": nonce,
        "x-lark-signature": signature,
      },
      body: rawBody,
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ challenge: "encrypted-challenge" });
    store.close();
  });
});
