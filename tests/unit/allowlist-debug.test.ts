import { describe, expect, it, vi } from "vitest";
import { createTestRuntime, larkMessageEvent } from "../helpers.js";

describe("allowlist debug identifiers", () => {
  it("logs senderOpenId at debug level when a DM is denied", async () => {
    const runtime = createTestRuntime({
      LARK_ALLOWED_USERS: "",
    });
    const debug = vi.spyOn(runtime.logger, "debug");
    const info = vi.spyOn(runtime.logger, "info");

    const event = larkMessageEvent();
    event.event.sender.sender_id.open_id = "ou_test_stranger";
    await runtime.app.request("/lark/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });

    const started = Date.now();
    while (debug.mock.calls.length < 1 && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(info.mock.calls.some((call) => call[1] === "Lark event denied by allowlist")).toBe(true);
    expect(info.mock.calls.some((call) => JSON.stringify(call[0]).includes("ou_test_stranger"))).toBe(false);
    expect(debug.mock.calls.some((call) => {
      const payload = call[0] as { senderOpenId?: string };
      return payload.senderOpenId === "ou_test_stranger";
    })).toBe(true);
    runtime.store.close();
  });
});
