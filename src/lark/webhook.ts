import { timingSafeEqualString } from "../core/timing.js";
import type { BridgeConfig } from "../config.js";
import { decryptLarkPayload, verifyLarkSignature } from "./crypto.js";
import type { LarkEventEnvelope } from "./types.js";

export type WebhookHeaders = {
  timestamp?: string;
  nonce?: string;
  signature?: string;
};

export type ParsedWebhook =
  | { kind: "challenge"; challenge: string }
  | { kind: "event"; envelope: LarkEventEnvelope }
  | { kind: "invalid"; status: number; code: string };

export function parseLarkWebhook(config: BridgeConfig, rawBody: string, headers: WebhookHeaders, nowMs: number): ParsedWebhook {
  if (!config.larkVerificationToken) {
    return { kind: "invalid", status: 503, code: "lark_not_configured" };
  }

  if (config.larkEncryptKey) {
    const ok = verifyLarkSignature(
      headers.timestamp,
      headers.nonce,
      config.larkEncryptKey,
      rawBody,
      headers.signature,
      nowMs,
    );
    if (!ok) return { kind: "invalid", status: 401, code: "bad_signature" };
  }

  let envelope: LarkEventEnvelope;
  try {
    envelope = JSON.parse(rawBody) as LarkEventEnvelope;
  } catch {
    return { kind: "invalid", status: 400, code: "invalid_json" };
  }

  if (envelope.encrypt) {
    if (!config.larkEncryptKey) {
      return { kind: "invalid", status: 400, code: "encrypt_key_required" };
    }
    try {
      envelope = JSON.parse(decryptLarkPayload(envelope.encrypt, config.larkEncryptKey)) as LarkEventEnvelope;
    } catch {
      return { kind: "invalid", status: 400, code: "decrypt_failed" };
    }
  }

  const token = envelope.token ?? envelope.header?.token;
  if (!token || !timingSafeEqualString(token, config.larkVerificationToken)) {
    return { kind: "invalid", status: 401, code: "bad_verification_token" };
  }

  if (envelope.type === "url_verification" || envelope.challenge) {
    if (!envelope.challenge) return { kind: "invalid", status: 400, code: "missing_challenge" };
    return { kind: "challenge", challenge: envelope.challenge };
  }

  return { kind: "event", envelope };
}
