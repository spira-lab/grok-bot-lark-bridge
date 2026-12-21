import { createHmac } from "node:crypto";
import { timingSafeEqualHex, timingSafeEqualString } from "../core/timing.js";

export type StripeSignature = {
  timestamp: number;
  signatures: string[];
};

export function hmacSha256Hex(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function signStripeStyle(secret: string, rawBody: string, timestampSec: number, nextSecret?: string): string {
  const signed = `${timestampSec}.${rawBody}`;
  const parts = [`t=${timestampSec}`, `v1=${hmacSha256Hex(secret, signed)}`];
  if (nextSecret) {
    parts.push(`v1=${hmacSha256Hex(nextSecret, signed)}`);
  }
  return parts.join(",");
}

export function parseStripeStyle(header: string | undefined): StripeSignature | undefined {
  if (!header) return undefined;
  const items = header.split(",").map((part) => part.trim());
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const item of items) {
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    const key = item.slice(0, eq);
    const value = item.slice(eq + 1);
    if (key === "t") {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed)) timestamp = parsed;
    } else if (key === "v1" && value) {
      signatures.push(value);
    }
  }
  if (timestamp === undefined || signatures.length === 0) return undefined;
  return { timestamp, signatures };
}

export function verifyStripeStyle(
  secrets: string[],
  rawBody: string,
  header: string | undefined,
  nowSec: number,
  toleranceSec = 300,
): boolean {
  const parsed = parseStripeStyle(header);
  if (!parsed) return false;
  if (Math.abs(nowSec - parsed.timestamp) > toleranceSec) return false;
  const signed = `${parsed.timestamp}.${rawBody}`;
  const expected = secrets.filter(Boolean).map((secret) => hmacSha256Hex(secret, signed));
  if (expected.length === 0) return false;
  return parsed.signatures.some((candidate) => expected.some((value) => timingSafeEqualHex(candidate, value)));
}

export function signNotify(secret: string, timestamp: string, nonce: string, rawBody: string): string {
  return hmacSha256Hex(secret, `${timestamp}.${nonce}.${rawBody}`);
}

export function verifyNotifySignature(
  secrets: string[],
  timestamp: string,
  nonce: string,
  rawBody: string,
  header: string | undefined,
): boolean {
  if (!header) return false;
  const presented = header.startsWith("v1=") ? header.slice(3) : header;
  const expected = secrets.filter(Boolean).map((secret) => signNotify(secret, timestamp, nonce, rawBody));
  return expected.some((value) => timingSafeEqualHex(presented, value));
}

export function parseBearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim();
}

export { timingSafeEqualString };
