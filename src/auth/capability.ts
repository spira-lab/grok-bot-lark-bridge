import { createHmac } from "node:crypto";
import { randomToken, sha256Hex } from "../core/ids.js";
import { timingSafeEqualString } from "../core/timing.js";

export type CapabilityClaims = {
  runId: string;
  scopeId: string;
  attempt: number;
  exp: number;
  nonce: string;
  kv: number;
};

const PREFIX = "lbcap.v1";

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function signPayload(tokenKey: string, payloadB64: string): string {
  return createHmac("sha256", tokenKey).update(`${PREFIX}.${payloadB64}`).digest("base64url");
}

export function mintCapabilityToken(tokenKey: string, claims: Omit<CapabilityClaims, "nonce" | "kv"> & { nonce?: string; kv?: number }): string {
  const payload: CapabilityClaims = {
    runId: claims.runId,
    scopeId: claims.scopeId,
    attempt: claims.attempt,
    exp: claims.exp,
    nonce: claims.nonce ?? randomToken(16),
    kv: claims.kv ?? 1,
  };
  const payloadB64 = b64urlJson(payload);
  const signature = signPayload(tokenKey, payloadB64);
  return `${PREFIX}.${payloadB64}.${signature}`;
}

export function hashCapabilityToken(token: string): string {
  return sha256Hex(token);
}

export function verifyCapabilityToken(
  tokenKey: string,
  token: string,
  expectedRunId: string,
  nowSec: number,
): CapabilityClaims | undefined {
  const parts = token.split(".");
  if (parts.length !== 4) return undefined;
  const [p0, p1, payloadB64, signature] = parts;
  if (`${p0}.${p1}` !== PREFIX || !payloadB64 || !signature) return undefined;

  const expectedSig = signPayload(tokenKey, payloadB64);
  if (!timingSafeEqualString(signature, expectedSig)) return undefined;

  let claims: CapabilityClaims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as CapabilityClaims;
  } catch {
    return undefined;
  }

  if (claims.runId !== expectedRunId) return undefined;
  if (!Number.isFinite(claims.exp) || claims.exp < nowSec) return undefined;
  if (!claims.scopeId || !Number.isFinite(claims.attempt)) return undefined;
  return claims;
}

export function verifyStoredTokenHash(token: string, storedHash: string): boolean {
  return timingSafeEqualString(hashCapabilityToken(token), storedHash);
}
