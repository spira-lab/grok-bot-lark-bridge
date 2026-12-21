import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import { verifyStripeStyle } from "../../src/auth/hmac.js";
import { signNotify } from "../../src/auth/hmac.js";
import { createTestRuntime, larkMessageEvent } from "../helpers.js";

async function listen(server: ReturnType<typeof createServer> | ReturnType<typeof serve>): Promise<number> {
  if ("listening" in server && server.listening) {
    const address = server.address();
    if (address && typeof address === "object") return address.port;
  }
  await new Promise<void>((resolve) => {
    if ("once" in server) server.once("listening", () => resolve());
  });
  const address = "address" in server ? server.address() : undefined;
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

describe("end-to-end fake Lark ↔ fake Grok Bot", () => {
  it("acks a Lark DM, triggers Grok Bot, and posts the callback reply", async () => {
    let triggerBody = "";
    let triggerHeader = "";
    const grok = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        triggerBody = Buffer.concat(chunks).toString("utf8");
        triggerHeader = String(req.headers["x-bridge-signature"] ?? "");
        res.writeHead(204);
        res.end();
      });
    });
    grok.listen(0, "127.0.0.1");
    const grokPort = await listen(grok);

    const runtime = createTestRuntime({
      GROKBOT_WEBHOOK_URL: `http://127.0.0.1:${grokPort}/hook`,
    });

    const bridge = serve({ fetch: runtime.app.fetch, hostname: "127.0.0.1", port: 0 });
    const bridgePort = await listen(bridge);
    runtime.config.publicUrl = `http://127.0.0.1:${bridgePort}`;

    const ack = await fetch(`http://127.0.0.1:${bridgePort}/lark/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(larkMessageEvent()),
    });
    expect(ack.status).toBe(200);

    const started = Date.now();
    while (!triggerBody && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(triggerBody).toBeTruthy();
    expect(verifyStripeStyle(["grokbot_sender_secret_test"], triggerBody, triggerHeader, Math.floor(Date.now() / 1000))).toBe(
      true,
    );

    const payload = JSON.parse(triggerBody) as {
      run_id: string;
      chat_id: string;
      message_id: string;
      callback: { url: string; token: string };
      message: { text: string };
      actor: { id: string };
    };
    expect(payload.message.text).toBe("hello grok");
    expect(payload.actor.id.startsWith("u_")).toBe(true);
    expect(payload.chat_id).toBe("oc_test_dm");
    expect(payload.message_id).toBe("om_test_1");
    expect(payload.callback.url).toContain(`/v1/runs/${payload.run_id}/events`);

    const callback = await fetch(payload.callback.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${payload.callback.token}`,
      },
      body: JSON.stringify({ type: "final", seq: 1, markdown: "Hello from Grok Bot" }),
    });
    expect(callback.status).toBe(200);

    const replyStarted = Date.now();
    while (runtime.lark.replies.length < 1 && Date.now() - replyStarted < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(runtime.lark.reactions).toEqual([{ messageId: "om_test_1", emojiType: "OnIt" }]);
    expect(runtime.lark.replies).toEqual([
      { messageId: "om_test_1", text: "Hello from Grok Bot", replyInThread: false },
    ]);
    expect(runtime.lark.replies.some((reply) => reply.text.includes("Got it"))).toBe(false);

    bridge.close();
    grok.close();
    runtime.store.close();
  });

  it("delivers a signed proactive notify to a destination alias", async () => {
    const runtime = createTestRuntime();
    const bridge = serve({ fetch: runtime.app.fetch, hostname: "127.0.0.1", port: 0 });
    const bridgePort = await listen(bridge);
    const body = JSON.stringify({ alias: "ops-digest", markdown: "nightly digest" });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = "notify-nonce-1";
    const signature = `v1=${signNotify("grokbot_callback_secret_test", timestamp, nonce, body)}`;

    const response = await fetch(`http://127.0.0.1:${bridgePort}/v1/notify`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bridge-timestamp": timestamp,
        "x-bridge-nonce": nonce,
        "x-bridge-signature": signature,
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(runtime.lark.sent).toEqual([{ chatId: "oc_test_ops", text: "nightly digest", threadId: null }]);

    const replay = await fetch(`http://127.0.0.1:${bridgePort}/v1/notify`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bridge-timestamp": timestamp,
        "x-bridge-nonce": nonce,
        "x-bridge-signature": signature,
      },
      body,
    });
    expect(replay.status).toBe(401);

    bridge.close();
    runtime.store.close();
  });
});
