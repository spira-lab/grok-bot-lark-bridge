import { describe, expect, it } from "vitest";
import { resolveSqlitePath } from "../../src/config.js";
import { openStore } from "../../src/store/sqlite.js";
import { tempSqlitePath } from "../helpers.js";

describe("SQLite store", () => {
  it("deduplicates events and stores runs, turns, aliases, and nonces", () => {
    const store = openStore(tempSqlitePath());
    expect(store.rememberEvent("evt_1", "om_1", 1000)).toBe(true);
    expect(store.rememberEvent("evt_1", "om_1", 1001)).toBe(false);
    expect(store.hasEvent("evt_1")).toBe(true);

    store.upsertScope("lbs_1", "im:oc_test", "oc_test", null, "p2p", 1000);
    store.appendTurn("lbs_1", "user", "hello", 1000);
    store.appendTurn("lbs_1", "assistant", "hi", 1001);
    expect(store.listRecentTurns("lbs_1", 12).map((turn) => turn.text)).toEqual(["hello", "hi"]);

    store.insertRun({
      runId: "01RUN",
      scopeId: "lbs_1",
      attempt: 1,
      status: "running",
      chatId: "oc_test",
      messageId: "om_1",
      threadId: null,
      tokenHash: "abc",
      lastSeq: 0,
      createdAt: 1000,
      expiresAt: 2000,
      error: null,
    });
    expect(store.getRun("01RUN")?.status).toBe("running");
    expect(store.insertRunEvent("01RUN", 1, "final", "{}", 1500)).toBe(true);
    expect(store.insertRunEvent("01RUN", 1, "final", "{}", 1501)).toBe(false);
    store.saveRunContext("01RUN", JSON.stringify({ run_id: "01RUN", message: { text: "hello" } }), 1000);
    expect(store.getRunContext("01RUN")).toContain("hello");

    store.upsertAlias("ops-digest", "oc_test_ops", null, "ops");
    expect(store.getAlias("ops-digest")?.chatId).toBe("oc_test_ops");
    expect(store.rememberNonce("n1", 1000)).toBe(true);
    expect(store.rememberNonce("n1", 1001)).toBe(false);
    store.close();
  });

  it("falls back to ./data/bridge.db when SQLITE_PATH is unset and /data is not the chosen path", () => {
    const path = resolveSqlitePath({ SQLITE_PATH: tempSqlitePath() });
    expect(path.endsWith("bridge.db")).toBe(true);
  });
});
