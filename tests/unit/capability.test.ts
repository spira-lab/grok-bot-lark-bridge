import { describe, expect, it } from "vitest";
import { hashCapabilityToken, mintCapabilityToken, verifyCapabilityToken, verifyStoredTokenHash } from "../../src/auth/capability.js";
import { TEST_TOKEN_KEY } from "../helpers.js";

describe("capability tokens", () => {
  it("mints a versioned token and verifies it in constant time", () => {
    const token = mintCapabilityToken(TEST_TOKEN_KEY, {
      runId: "01RUNTEST",
      scopeId: "lbs_test",
      attempt: 1,
      exp: 2_000_000_000,
    });
    expect(token.startsWith("lbcap.v1.")).toBe(true);
    const claims = verifyCapabilityToken(TEST_TOKEN_KEY, token, "01RUNTEST", 1_700_000_000);
    expect(claims?.runId).toBe("01RUNTEST");
    expect(verifyStoredTokenHash(token, hashCapabilityToken(token))).toBe(true);
  });

  it("rejects the wrong run, expiry, and tampering", () => {
    const token = mintCapabilityToken(TEST_TOKEN_KEY, {
      runId: "01RUNTEST",
      scopeId: "lbs_test",
      attempt: 1,
      exp: 100,
    });
    expect(verifyCapabilityToken(TEST_TOKEN_KEY, token, "01OTHER", 50)).toBeUndefined();
    expect(verifyCapabilityToken(TEST_TOKEN_KEY, token, "01RUNTEST", 200)).toBeUndefined();
    expect(verifyCapabilityToken(TEST_TOKEN_KEY, `${token}x`, "01RUNTEST", 50)).toBeUndefined();
    expect(verifyStoredTokenHash(token, hashCapabilityToken("other"))).toBe(false);
  });
});
