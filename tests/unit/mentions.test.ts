import { describe, expect, it } from "vitest";
import { MAX_MENTION_USER_IDS, parseMentionUserIds } from "../../src/lark/mentions.js";

describe("parseMentionUserIds", () => {
  it("returns an empty list when the field is omitted", () => {
    expect(parseMentionUserIds(undefined)).toEqual({ ok: true, ids: [] });
  });

  it("trims, drops empty strings, and deduplicates while keeping order", () => {
    expect(parseMentionUserIds([" ou_test_alice ", "", "ou_test_bob", "ou_test_alice", "  "])).toEqual({
      ok: true,
      ids: ["ou_test_alice", "ou_test_bob"],
    });
  });

  it("accepts the explicit all token", () => {
    expect(parseMentionUserIds(["all", "ou_test_alice"])).toEqual({
      ok: true,
      ids: ["all", "ou_test_alice"],
    });
  });

  it("rejects ids that are not open_ids or all", () => {
    expect(parseMentionUserIds(["user_test_alice"])).toEqual({ ok: false });
  });

  it("rejects more than the unique-id cap", () => {
    const ids = Array.from({ length: MAX_MENTION_USER_IDS + 1 }, (_, index) => `ou_test_user_${index}`);
    expect(parseMentionUserIds(ids)).toEqual({ ok: false });
  });
});
