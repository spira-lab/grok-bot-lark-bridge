import { Hono } from "hono";
import { parseBearer, verifyNotifySignature } from "./auth/hmac.js";
import { verifyCapabilityToken, verifyStoredTokenHash } from "./auth/capability.js";
import { registerLarkReadRoutes } from "./api/lark-read.js";
import { registerProactiveRoutes } from "./api/proactive.js";
import { notifySchema, runEventSchema } from "./api/schemas.js";
import { parseMentionUserIds } from "./lark/mentions.js";
import { isGrokbotConfigured, isLarkConfigured, isNotifyConfigured, type BridgeConfig } from "./config.js";
import type { LarkClient } from "./lark/types.js";
import { normalizeMessageEvent } from "./lark/normalize.js";
import { parseLarkWebhook } from "./lark/webhook.js";
import type { Logger } from "./logger.js";
import type { RunManager } from "./runs/manager.js";
import type { RunRecord, SqliteStore } from "./store/sqlite.js";
import { SERVICE_NAME, VERSION } from "./version.js";

export type AppDeps = {
  config: BridgeConfig;
  store: SqliteStore;
  logger: Logger;
  lark: LarkClient;
  runs: RunManager;
  tokenKey: string;
  now?: () => number;
};

const MAX_BODY_BYTES = 256 * 1024;

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const now = () => deps.now?.() ?? Date.now();

  app.get("/healthz", (c) =>
    c.json({
      ok: true,
      service: SERVICE_NAME,
      version: VERSION,
      configured: {
        lark: isLarkConfigured(deps.config),
        grokbot: isGrokbotConfigured(deps.config),
      },
    }),
  );

  app.get("/readyz", (c) => {
    if (!deps.store.ping()) {
      return c.json({ ok: false }, 503);
    }
    return c.json({ ok: true });
  });

  app.post("/lark/events", async (c) => {
    if (deps.config.larkIngress === "off") {
      return c.json({ ok: false, error: "lark_ingress_disabled" }, 503);
    }
    if (!deps.config.larkVerificationToken) {
      return c.json({ ok: false, error: "lark_not_configured" }, 503);
    }

    const rawBody = await readBody(c.req.raw);
    if (rawBody === undefined) return c.json({ ok: false, error: "payload_too_large" }, 413);

    const parsed = parseLarkWebhook(
      deps.config,
      rawBody,
      {
        timestamp: c.req.header("x-lark-request-timestamp"),
        nonce: c.req.header("x-lark-request-nonce"),
        signature: c.req.header("x-lark-signature"),
      },
      now(),
    );

    if (parsed.kind === "invalid") {
      return c.json({ ok: false, error: parsed.code }, parsed.status as 400 | 401 | 503);
    }
    if (parsed.kind === "challenge") {
      return c.json({ challenge: parsed.challenge });
    }

    const envelope = parsed.envelope;
    const eventId = envelope.header?.event_id;
    const messageId =
      typeof envelope.event?.message === "object" && envelope.event.message && "message_id" in envelope.event.message
        ? String((envelope.event.message as { message_id?: string }).message_id ?? "")
        : undefined;

    if (eventId) {
      const fresh = deps.store.rememberEvent(eventId, messageId || null, now());
      if (!fresh) {
        deps.logger.info({ eventId }, "duplicate Lark event ignored");
        return c.json({ ok: true, duplicate: true });
      }
    }

    const normalized = normalizeMessageEvent(envelope, deps.config.larkBotOpenId);
    if (normalized) {
      void deps.runs.handleMessage(normalized).catch((error: unknown) => {
        deps.logger.error({ err: error, eventId }, "failed to process Lark message");
      });
    } else {
      deps.logger.info({ eventType: envelope.header?.event_type }, "ignored unsupported Lark event");
    }

    return c.json({ ok: true });
  });

  app.get("/v1/runs/:id/context", async (c) => {
    const runId = c.req.param("id");
    const auth = authorizeRunCapability(deps, runId, c.req.header("authorization"), now());
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status);

    const stored = deps.store.getRunContext(runId);
    if (!stored) return c.json({ ok: false, error: "context_not_found" }, 404);

    try {
      return c.json(JSON.parse(stored) as unknown);
    } catch {
      return c.json({ ok: false, error: "invalid_context" }, 500);
    }
  });

  app.post("/v1/runs/:id/events", async (c) => {
    const runId = c.req.param("id");
    const token = parseBearer(c.req.header("authorization"));
    if (!token) return c.json({ ok: false, error: "missing_token" }, 401);

    const rawBody = await readBody(c.req.raw);
    if (rawBody === undefined) return c.json({ ok: false, error: "payload_too_large" }, 413);

    const auth = authorizeRunCapability(deps, runId, c.req.header("authorization"), now());
    if (!auth.ok) return c.json({ ok: false, error: auth.error }, auth.status);
    const run = auth.run;

    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, error: "invalid_json" }, 400);
    }
    const parsed = runEventSchema.safeParse(json);
    if (!parsed.success) return c.json({ ok: false, error: "invalid_event" }, 400);
    const event = parsed.data;
    const mentions = event.type === "final" ? parseMentionUserIds(event.mention_user_ids) : { ok: true as const, ids: [] };
    if (!mentions.ok) return c.json({ ok: false, error: "invalid_event" }, 400);

    const inserted = deps.store.insertRunEvent(runId, event.seq, event.type, rawBody, now());
    if (!inserted) {
      return c.json({ ok: true, duplicate: true });
    }
    if (event.seq <= run.lastSeq) {
      return c.json({ ok: false, error: "stale_seq" }, 409);
    }
    deps.store.updateRun(runId, { lastSeq: event.seq, status: "running" });

    if (event.type === "progress" || event.type === "delta") {
      return c.json({ ok: true });
    }

    if (event.type === "no_reply") {
      deps.logger.info({ runId, reason: event.reason }, "Grok Bot completed run with no_reply");
      await deps.runs.completeRun(runId, undefined, false);
      return c.json({ ok: true });
    }

    const replyTarget = run.messageId;
    const inThread = Boolean(run.threadId);
    if (event.type === "final") {
      try {
        if (replyTarget) await deps.lark.replyText(replyTarget, event.markdown, inThread, mentions.ids);
        else if (run.chatId) await deps.lark.sendText(run.chatId, event.markdown, undefined, mentions.ids);
      } catch (error) {
        deps.logger.error({ err: error, runId }, "failed to deliver final Lark reply");
      }
      await deps.runs.completeRun(runId, event.markdown, false);
      return c.json({ ok: true });
    }

    try {
      if (replyTarget) {
        await deps.lark.replyText(replyTarget, `Grok Bot error: ${event.message}`, inThread);
      }
    } catch (error) {
      deps.logger.error({ err: error, runId }, "failed to deliver error Lark reply");
    }
    await deps.runs.completeRun(runId, undefined, true, event.message);
    return c.json({ ok: true });
  });

  app.post("/v1/notify", async (c) => {
    if (!isNotifyConfigured(deps.config)) {
      return c.json({ ok: false, error: "notify_not_configured" }, 503);
    }

    const rawBody = await readBody(c.req.raw);
    if (rawBody === undefined) return c.json({ ok: false, error: "payload_too_large" }, 413);

    const timestamp = c.req.header("x-bridge-timestamp");
    const nonce = c.req.header("x-bridge-nonce");
    const signature = c.req.header("x-bridge-signature");
    if (!timestamp || !nonce || !signature) {
      return c.json({ ok: false, error: "missing_signature_headers" }, 401);
    }

    const ts = Number.parseInt(timestamp, 10);
    if (!Number.isFinite(ts) || Math.abs(Math.floor(now() / 1000) - ts) > 300) {
      return c.json({ ok: false, error: "stale_timestamp" }, 401);
    }

    const secrets = [deps.config.grokbotCallbackSecret, deps.config.grokbotCallbackSecretNext];
    if (!verifyNotifySignature(secrets, timestamp, nonce, rawBody, signature)) {
      return c.json({ ok: false, error: "bad_signature" }, 401);
    }
    if (!deps.store.rememberNonce(nonce, now())) {
      return c.json({ ok: false, error: "replayed_nonce" }, 401);
    }

    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, error: "invalid_json" }, 400);
    }
    const parsed = notifySchema.safeParse(json);
    if (!parsed.success) return c.json({ ok: false, error: "invalid_notify" }, 400);

    const alias = deps.store.getAlias(parsed.data.alias);
    if (!alias) return c.json({ ok: false, error: "unknown_alias" }, 404);

    try {
      await deps.lark.sendText(alias.chatId, parsed.data.markdown, alias.threadId);
    } catch (error) {
      deps.logger.error({ err: error, alias: parsed.data.alias }, "failed to deliver notify");
      return c.json({ ok: false, error: "lark_send_failed" }, 502);
    }

    return c.json({ ok: true, alias: parsed.data.alias });
  });

  registerProactiveRoutes(app, deps);
  registerLarkReadRoutes(app, deps);

  app.notFound((c) => c.json({ ok: false, error: "not_found" }, 404));
  app.onError((error, c) => {
    deps.logger.error({ err: error }, "unhandled request error");
    return c.json({ ok: false, error: "internal_error" }, 500);
  });

  return app;
}

type RunAuthResult =
  | { ok: true; run: RunRecord }
  | { ok: false; status: 401 | 404 | 410; error: string };

function authorizeRunCapability(
  deps: AppDeps,
  runId: string,
  authorization: string | undefined,
  nowMs: number,
): RunAuthResult {
  const token = parseBearer(authorization);
  if (!token) return { ok: false, status: 401, error: "missing_token" };

  const run = deps.store.getRun(runId);
  if (!run) return { ok: false, status: 404, error: "unknown_run" };

  const claims = verifyCapabilityToken(deps.tokenKey, token, runId, Math.floor(nowMs / 1000));
  if (!claims || !verifyStoredTokenHash(token, run.tokenHash)) {
    return { ok: false, status: 401, error: "invalid_token" };
  }
  if (claims.attempt !== run.attempt) {
    return { ok: false, status: 410, error: "superseded_attempt" };
  }
  if (run.status === "completed" || run.status === "failed" || run.status === "timed_out") {
    return { ok: false, status: 410, error: "run_closed" };
  }
  if (run.expiresAt < nowMs) {
    deps.store.updateRun(runId, { status: "timed_out" });
    return { ok: false, status: 410, error: "run_expired" };
  }
  return { ok: true, run };
}

async function readBody(request: Request): Promise<string | undefined> {
  const buffer = Buffer.from(await request.arrayBuffer());
  if (buffer.byteLength > MAX_BODY_BYTES) return undefined;
  return buffer.toString("utf8");
}
