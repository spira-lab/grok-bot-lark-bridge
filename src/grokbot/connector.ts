import type { BridgeConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { signStripeStyle } from "../auth/hmac.js";

export type TriggerResult = { ok: true; status: number } | { ok: false; status: number; retryable: boolean };

export type FetchLike = typeof fetch;

export async function triggerGrokbot(
  config: BridgeConfig,
  logger: Logger,
  rawBody: string,
  runId: string,
  attempt: number,
  fetchImpl: FetchLike = fetch,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<TriggerResult> {
  if (!config.grokbotWebhookUrl) {
    return { ok: false, status: 503, retryable: false };
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "idempotency-key": `${runId}:${attempt}`,
  };

  if (config.grokbotAuth === "sender_key") {
    if (!config.grokbotSenderKey) return { ok: false, status: 503, retryable: false };
    headers.authorization = `Bearer ${config.grokbotSenderKey}`;
  } else {
    if (!config.grokbotSenderSecret) return { ok: false, status: 503, retryable: false };
    headers[config.grokbotSignatureHeader] = signStripeStyle(
      config.grokbotSenderSecret,
      rawBody,
      nowSec,
      config.grokbotSenderSecretNext || undefined,
    );
  }

  try {
    const response = await fetchImpl(config.grokbotWebhookUrl, {
      method: "POST",
      headers,
      body: rawBody,
    });
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, status: response.status };
    }
    const retryable = response.status >= 500 || response.status === 429 || response.status === 408;
    logger.warn({ status: response.status, runId, attempt }, "Grok Bot webhook trigger rejected");
    return { ok: false, status: response.status, retryable };
  } catch (error) {
    logger.warn({ err: error, runId, attempt }, "Grok Bot webhook trigger failed");
    return { ok: false, status: 0, retryable: true };
  }
}

export async function triggerWithRetry(
  config: BridgeConfig,
  logger: Logger,
  rawBody: string,
  runId: string,
  attempt: number,
  fetchImpl: FetchLike = fetch,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<TriggerResult> {
  const delays = [0, 500, 2000, 6000];
  let last: TriggerResult = { ok: false, status: 0, retryable: true };
  for (let i = 0; i < delays.length; i += 1) {
    if (delays[i]! > 0) await sleep(delays[i]!);
    last = await triggerGrokbot(config, logger, rawBody, runId, attempt, fetchImpl);
    if (last.ok || !last.retryable) return last;
  }
  return last;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
