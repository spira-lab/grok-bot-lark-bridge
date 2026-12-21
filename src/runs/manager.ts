import { createHmac } from "node:crypto";
import type { BridgeConfig } from "../config.js";
import { hashCapabilityToken, mintCapabilityToken } from "../auth/capability.js";
import { ulid } from "../core/ids.js";
import { triggerWithRetry, type FetchLike } from "../grokbot/connector.js";
import { buildTriggerPayload, shrinkPayload } from "../grokbot/payload.js";
import type { LarkClient, NormalizedMessage } from "../lark/types.js";
import { scopeKeyFor } from "../lark/normalize.js";
import type { Logger } from "../logger.js";
import { evaluateAccess } from "../policy/access.js";
import { buildCompactHistory } from "../session/history.js";
import type { SqliteStore } from "../store/sqlite.js";

export type RunManagerDeps = {
  config: BridgeConfig;
  store: SqliteStore;
  lark: LarkClient;
  logger: Logger;
  tokenKey: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export class RunManager {
  private readonly queues = new Map<string, NormalizedMessage[]>();

  constructor(private readonly deps: RunManagerDeps) {}

  async handleMessage(message: NormalizedMessage): Promise<void> {
    const { config, store, logger, lark } = this.deps;
    const now = this.now();

    if (message.createTimeMs && now - message.createTimeMs > config.staleEventMs) {
      logger.info({ eventId: message.eventId }, "dropping stale Lark event");
      return;
    }

    const decision = evaluateAccess(config, message);
    if (!decision.allow) {
      logger.info({ eventId: message.eventId, reason: decision.reason }, "Lark event denied by allowlist");
      logger.debug(
        {
          eventId: message.eventId,
          reason: decision.reason,
          senderOpenId: message.senderOpenId,
          ...(message.chatType === "group" ? { chatId: message.chatId } : {}),
        },
        "allowlist denial identifiers",
      );
      if (decision.hint) {
        try {
          await lark.replyText(message.messageId, decision.hint, Boolean(message.threadId));
        } catch (error) {
          logger.warn({ err: error }, "failed to send allowlist hint");
        }
      }
      return;
    }

    const scopeKey = scopeKeyFor(message);
    let scope = store.getScopeByKey(scopeKey);
    if (!scope) {
      const scopeId = `lbs_${ulid(now).slice(0, 16).toLowerCase()}`;
      store.upsertScope(scopeId, scopeKey, message.chatId, message.threadId, message.chatType, now);
      scope = { scopeId, chatId: message.chatId, threadId: message.threadId };
    }

    store.appendTurn(scope.scopeId, "user", message.text, now);
    await this.ackWithReaction(message);

    const active = store.activeRunForScope(scope.scopeId);
    if (active) {
      const queued = this.queues.get(scope.scopeId) ?? [];
      queued.push(message);
      this.queues.set(scope.scopeId, queued);
      logger.info({ scopeId: scope.scopeId, runId: active.runId }, "queued message behind active run");
      return;
    }

    await this.startRun(scope.scopeId, message);
  }

  async completeRun(runId: string, assistantText: string | undefined, failed: boolean, errorMessage?: string): Promise<void> {
    const run = this.deps.store.getRun(runId);
    if (!run) return;
    this.deps.store.updateRun(runId, {
      status: failed ? "failed" : "completed",
      error: errorMessage ?? null,
    });
    if (assistantText) {
      this.deps.store.appendTurn(run.scopeId, "assistant", assistantText, this.now());
    }
    await this.dequeue(run.scopeId);
  }

  sweep(): void {
    const expired = this.deps.store.expireRuns(this.now());
    for (const run of expired) {
      this.deps.logger.warn({ runId: run.runId }, "run timed out");
      void this.deps.lark
        .replyText(run.messageId ?? "", "Grok Bot timed out before sending a final answer.", Boolean(run.threadId))
        .catch((error: unknown) => this.deps.logger.warn({ err: error }, "failed to send timeout reply"));
      void this.dequeue(run.scopeId);
    }
    this.deps.store.sweepHistory(this.now(), this.deps.config.historyRetentionDays, this.deps.config.historyMaxTurnsStored);
  }

  private async dequeue(scopeId: string): Promise<void> {
    const queued = this.queues.get(scopeId);
    const next = queued?.shift();
    if (!queued || queued.length === 0) this.queues.delete(scopeId);
    if (next) await this.startRun(scopeId, next);
  }

  private async startRun(scopeId: string, message: NormalizedMessage): Promise<void> {
    const { config, store, logger, lark, tokenKey } = this.deps;
    const now = this.now();
    const runId = ulid(now);
    const attempt = 1;
    const expiresAt = now + config.runTtlMs;
    const token = mintCapabilityToken(tokenKey, {
      runId,
      scopeId,
      attempt,
      exp: Math.floor((expiresAt + 60_000) / 1000),
    });

    store.insertRun({
      runId,
      scopeId,
      attempt,
      status: "queued",
      chatId: message.chatId,
      messageId: message.messageId,
      threadId: message.threadId,
      tokenHash: hashCapabilityToken(token),
      lastSeq: 0,
      createdAt: now,
      expiresAt,
      error: null,
    });

    if (!config.grokbotWebhookUrl) {
      store.updateRun(runId, { status: "failed", error: "grokbot_not_configured" });
      await lark.replyText(message.messageId, "Grok Bot is not configured on this bridge yet.", Boolean(message.threadId));
      return;
    }

    const history = buildCompactHistory(
      store,
      config,
      scopeId,
      `${message.chatType === "p2p" ? "dm" : message.threadId ? "group topic" : "group"}; ${store.countTurns(scopeId)} stored turns`,
    );
    // The current user turn is already stored; history for the model should exclude the latest user message
    // because it is also sent as `message`.
    if (history.turns.at(-1)?.role === "user" && history.turns.at(-1)?.text === message.text) {
      history.turns.pop();
    }

    const payload = buildTriggerPayload({
      runId,
      attempt,
      scopeId,
      sourceKind: message.chatType === "p2p" ? "im_dm" : message.threadId ? "im_topic" : "im_group",
      chatLabel: message.chatType === "p2p" ? "dm" : "group",
      actorId: pseudonymize(config, tokenKey, message.senderOpenId),
      text: message.text,
      history,
      callbackUrl: `${config.publicUrl}/v1/runs/${runId}/events`,
      token,
      expiresAt: Math.floor((expiresAt + 60_000) / 1000),
    });
    const rawBody = shrinkPayload(payload, config.maxTriggerBytes);

    store.updateRun(runId, { status: "triggering" });
    const result = await triggerWithRetry(
      config,
      logger,
      rawBody,
      runId,
      attempt,
      this.deps.fetchImpl ?? fetch,
      this.deps.sleep,
    );

    if (!result.ok) {
      store.updateRun(runId, { status: "failed", error: `trigger_${result.status}` });
      try {
        await lark.replyText(message.messageId, "Could not reach Grok Bot. Please try again.", Boolean(message.threadId));
      } catch (error) {
        logger.warn({ err: error, runId }, "failed to send trigger failure reply");
      }
      await this.dequeue(scopeId);
      return;
    }

    store.updateRun(runId, { status: "running" });
    logger.info({ runId, scopeId }, "Grok Bot webhook trigger accepted");
  }

  private async ackWithReaction(message: NormalizedMessage): Promise<void> {
    const emoji = this.deps.config.ackReactionEmoji;
    if (!emoji) return;
    try {
      await this.deps.lark.addReaction(message.messageId, emoji);
    } catch (error) {
      this.deps.logger.warn({ err: error, messageId: message.messageId }, "failed to add Lark ack reaction");
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

function pseudonymize(config: BridgeConfig, tokenKey: string, openId: string): string {
  if (!config.pseudonymizeUsers) return openId;
  const digest = createHmac("sha256", tokenKey).update(openId).digest("hex").slice(0, 16);
  return `u_${digest}`;
}
