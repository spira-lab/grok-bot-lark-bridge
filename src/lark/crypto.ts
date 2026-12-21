import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { timingSafeEqualHex } from "../core/timing.js";

export function larkSignature(timestamp: string, nonce: string, encryptKey: string, rawBody: string): string {
  return createHash("sha256").update(`${timestamp}${nonce}${encryptKey}${rawBody}`).digest("hex");
}

export function verifyLarkSignature(
  timestamp: string | undefined,
  nonce: string | undefined,
  encryptKey: string,
  rawBody: string,
  signature: string | undefined,
  nowMs: number,
  maxSkewMs = 5 * 60 * 1000,
): boolean {
  if (!timestamp || !nonce || !signature || !encryptKey) return false;
  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) return false;
  const tsMs = ts > 1e12 ? ts : ts * 1000;
  if (Math.abs(nowMs - tsMs) > maxSkewMs) return false;
  const expected = larkSignature(timestamp, nonce, encryptKey, rawBody);
  return timingSafeEqualHex(expected, signature);
}

export function decryptLarkPayload(encrypt: string, encryptKey: string): string {
  const key = createHash("sha256").update(encryptKey).digest();
  const buffer = Buffer.from(encrypt, "base64");
  if (buffer.length <= 16) {
    throw new Error("encrypted payload too short");
  }
  const iv = buffer.subarray(0, 16);
  const data = buffer.subarray(16);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function encryptLarkPayload(plain: string, encryptKey: string, iv = Buffer.alloc(16, 7)): string {
  const key = createHash("sha256").update(encryptKey).digest();
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, encrypted]).toString("base64");
}
