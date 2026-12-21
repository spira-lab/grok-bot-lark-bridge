import { describe, expect, it } from "vitest";
import { createTestRuntime } from "../helpers.js";

describe("GET /healthz", () => {
  it("always returns 200 even when Lark and Grok Bot are unconfigured", async () => {
    const { app, store } = createTestRuntime({
      LARK_APP_ID: "",
      LARK_APP_SECRET: "",
      LARK_VERIFICATION_TOKEN: "",
      GROKBOT_WEBHOOK_URL: "",
      GROKBOT_SENDER_SECRET: "",
    });

    const response = await app.request("/healthz");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      service: "grok-bot-lark-bridge",
      version: "0.1.0",
      configured: { lark: false, grokbot: false },
    });
    store.close();
  });

  it("reports configured=true when secrets are present", async () => {
    const { app, store } = createTestRuntime();
    const response = await app.request("/healthz");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { configured: { lark: boolean; grokbot: boolean } };
    expect(body.configured).toEqual({ lark: true, grokbot: true });
    store.close();
  });
});
