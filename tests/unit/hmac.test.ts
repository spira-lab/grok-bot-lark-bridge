import { describe, expect, it } from "vitest";
import {
  parseStripeStyle,
  signNotify,
  signStripeStyle,
  verifyNotifySignature,
  verifyStripeStyle,
} from "../../src/auth/hmac.js";

describe("Stripe-style HMAC", () => {
  it("signs and verifies t=,v1= headers", () => {
    const body = JSON.stringify({ run_id: "01TEST", hello: "world" });
    const header = signStripeStyle("sender_secret", body, 1_766_300_000);
    expect(header).toMatch(/^t=1766300000,v1=[0-9a-f]{64}$/);
    expect(parseStripeStyle(header)?.timestamp).toBe(1_766_300_000);
    expect(verifyStripeStyle(["sender_secret"], body, header, 1_766_300_000)).toBe(true);
  });

  it("accepts a rotated next secret", () => {
    const body = "{\"ok\":true}";
    const header = signStripeStyle("current", body, 1000, "next");
    expect(verifyStripeStyle(["next"], body, header, 1000)).toBe(true);
    expect(verifyStripeStyle(["other"], body, header, 1000)).toBe(false);
  });

  it("rejects tampered bodies and stale timestamps", () => {
    const header = signStripeStyle("sender_secret", "{\"a\":1}", 1000);
    expect(verifyStripeStyle(["sender_secret"], "{\"a\":2}", header, 1000)).toBe(false);
    expect(verifyStripeStyle(["sender_secret"], "{\"a\":1}", header, 2000, 300)).toBe(false);
  });
});

describe("notify HMAC", () => {
  it("binds timestamp, nonce, and body", () => {
    const body = "{\"alias\":\"ops-digest\",\"markdown\":\"hi\"}";
    const signature = `v1=${signNotify("callback_secret", "1000", "nonce-1", body)}`;
    expect(verifyNotifySignature(["callback_secret"], "1000", "nonce-1", body, signature)).toBe(true);
    expect(verifyNotifySignature(["callback_secret"], "1000", "nonce-2", body, signature)).toBe(false);
  });
});
