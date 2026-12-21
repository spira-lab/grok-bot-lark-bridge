import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type RunStatus = "queued" | "triggering" | "running" | "completed" | "failed" | "timed_out";

export type RunRecord = {
  runId: string;
  scopeId: string;
  attempt: number;
  status: RunStatus;
  chatId: string | null;
  messageId: string | null;
  threadId: string | null;
  tokenHash: string;
  lastSeq: number;
  createdAt: number;
  expiresAt: number;
  error: string | null;
};

export type TurnRecord = {
  role: "user" | "assistant";
  text: string;
  at: number;
};

export type AliasRecord = {
  alias: string;
  chatId: string;
  threadId: string | null;
  label: string | null;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events_seen (
  event_id TEXT PRIMARY KEY,
  message_id TEXT,
  seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scopes (
  scope_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL UNIQUE,
  chat_id TEXT,
  thread_id TEXT,
  chat_type TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_id TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  chat_id TEXT,
  message_id TEXT,
  thread_id TEXT,
  token_hash TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  error TEXT
);

CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS run_contexts (
  run_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS aliases (
  alias TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  thread_id TEXT,
  label TEXT
);

CREATE TABLE IF NOT EXISTS notify_nonces (
  nonce TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_turns_scope_at ON turns(scope_id, at);
CREATE INDEX IF NOT EXISTS idx_events_seen_at ON events_seen(seen_at);
CREATE INDEX IF NOT EXISTS idx_runs_scope_status ON runs(scope_id, status);
CREATE INDEX IF NOT EXISTS idx_runs_message_id ON runs(message_id);
CREATE INDEX IF NOT EXISTS idx_notify_nonces_seen ON notify_nonces(seen_at);
`;

export class SqliteStore {
  readonly db: Database.Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  ping(): boolean {
    const row = this.db.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  rememberEvent(eventId: string, messageId: string | null, now: number, ttlMs = 24 * 60 * 60 * 1000): boolean {
    this.db.prepare("DELETE FROM events_seen WHERE seen_at < ?").run(now - ttlMs);
    const result = this.db
      .prepare("INSERT OR IGNORE INTO events_seen(event_id, message_id, seen_at) VALUES (?, ?, ?)")
      .run(eventId, messageId, now);
    if (result.changes === 0) return false;
    if (messageId) {
      const existing = this.db
        .prepare("SELECT event_id FROM events_seen WHERE message_id = ? AND event_id != ?")
        .get(messageId, eventId) as { event_id: string } | undefined;
      if (existing) return false;
    }
    return true;
  }

  hasEvent(eventId: string): boolean {
    const row = this.db.prepare("SELECT event_id FROM events_seen WHERE event_id = ?").get(eventId);
    return Boolean(row);
  }

  upsertScope(scopeId: string, scopeKey: string, chatId: string | null, threadId: string | null, chatType: string | null, now: number): void {
    this.db
      .prepare(
        `INSERT INTO scopes(scope_id, scope_key, chat_id, thread_id, chat_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET chat_id = excluded.chat_id, thread_id = excluded.thread_id`,
      )
      .run(scopeId, scopeKey, chatId, threadId, chatType, now);
  }

  getScopeByKey(scopeKey: string): { scopeId: string; chatId: string | null; threadId: string | null } | undefined {
    const row = this.db
      .prepare("SELECT scope_id AS scopeId, chat_id AS chatId, thread_id AS threadId FROM scopes WHERE scope_key = ?")
      .get(scopeKey) as { scopeId: string; chatId: string | null; threadId: string | null } | undefined;
    return row;
  }

  appendTurn(scopeId: string, role: "user" | "assistant", text: string, at: number): void {
    this.db.prepare("INSERT INTO turns(scope_id, role, text, at) VALUES (?, ?, ?, ?)").run(scopeId, role, text, at);
  }

  listRecentTurns(scopeId: string, limit: number): TurnRecord[] {
    const rows = this.db
      .prepare("SELECT role, text, at FROM turns WHERE scope_id = ? ORDER BY at DESC, id DESC LIMIT ?")
      .all(scopeId, limit) as TurnRecord[];
    return rows.reverse();
  }

  countTurns(scopeId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE scope_id = ?").get(scopeId) as { n: number };
    return row.n;
  }

  sweepHistory(now: number, retentionDays: number, maxTurns: number): void {
    const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
    this.db.prepare("DELETE FROM turns WHERE at < ?").run(cutoff);
    const scopes = this.db.prepare("SELECT DISTINCT scope_id AS scopeId FROM turns").all() as { scopeId: string }[];
    const trim = this.db.prepare(
      `DELETE FROM turns WHERE id IN (
         SELECT id FROM turns WHERE scope_id = ? ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?
       )`,
    );
    for (const scope of scopes) {
      trim.run(scope.scopeId, maxTurns);
    }
  }

  insertRun(run: RunRecord): void {
    this.db
      .prepare(
        `INSERT INTO runs(run_id, scope_id, attempt, status, chat_id, message_id, thread_id, token_hash, last_seq, created_at, expires_at, error)
         VALUES (@runId, @scopeId, @attempt, @status, @chatId, @messageId, @threadId, @tokenHash, @lastSeq, @createdAt, @expiresAt, @error)`,
      )
      .run(run);
  }

  getChatIdByMessageId(messageId: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT chat_id AS chatId FROM runs
         WHERE message_id = ? AND chat_id IS NOT NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(messageId) as { chatId: string } | undefined;
    return row?.chatId;
  }

  getRun(runId: string): RunRecord | undefined {
    return this.db
      .prepare(
        `SELECT run_id AS runId, scope_id AS scopeId, attempt, status, chat_id AS chatId, message_id AS messageId,
                thread_id AS threadId, token_hash AS tokenHash, last_seq AS lastSeq, created_at AS createdAt,
                expires_at AS expiresAt, error
         FROM runs WHERE run_id = ?`,
      )
      .get(runId) as RunRecord | undefined;
  }

  updateRun(runId: string, patch: Partial<Pick<RunRecord, "status" | "attempt" | "tokenHash" | "lastSeq" | "error" | "expiresAt">>): void {
    const current = this.getRun(runId);
    if (!current) return;
    this.db
      .prepare(
        `UPDATE runs SET status = ?, attempt = ?, token_hash = ?, last_seq = ?, error = ?, expires_at = ? WHERE run_id = ?`,
      )
      .run(
        patch.status ?? current.status,
        patch.attempt ?? current.attempt,
        patch.tokenHash ?? current.tokenHash,
        patch.lastSeq ?? current.lastSeq,
        patch.error === undefined ? current.error : patch.error,
        patch.expiresAt ?? current.expiresAt,
        runId,
      );
  }

  activeRunForScope(scopeId: string): RunRecord | undefined {
    return this.db
      .prepare(
        `SELECT run_id AS runId, scope_id AS scopeId, attempt, status, chat_id AS chatId, message_id AS messageId,
                thread_id AS threadId, token_hash AS tokenHash, last_seq AS lastSeq, created_at AS createdAt,
                expires_at AS expiresAt, error
         FROM runs WHERE scope_id = ? AND status IN ('queued', 'triggering', 'running')
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(scopeId) as RunRecord | undefined;
  }

  expireRuns(now: number): RunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT run_id AS runId, scope_id AS scopeId, attempt, status, chat_id AS chatId, message_id AS messageId,
                thread_id AS threadId, token_hash AS tokenHash, last_seq AS lastSeq, created_at AS createdAt,
                expires_at AS expiresAt, error
         FROM runs WHERE expires_at < ? AND status IN ('queued', 'triggering', 'running')`,
      )
      .all(now) as RunRecord[];
    const update = this.db.prepare("UPDATE runs SET status = 'timed_out' WHERE run_id = ?");
    for (const row of rows) update.run(row.runId);
    return rows;
  }

  insertRunEvent(runId: string, seq: number, type: string, payload: string, now: number): boolean {
    const result = this.db
      .prepare("INSERT OR IGNORE INTO run_events(run_id, seq, type, payload, received_at) VALUES (?, ?, ?, ?, ?)")
      .run(runId, seq, type, payload, now);
    return result.changes > 0;
  }

  saveRunContext(runId: string, payload: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO run_contexts(run_id, payload, created_at) VALUES (?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at`,
      )
      .run(runId, payload, now);
  }

  getRunContext(runId: string): string | undefined {
    const row = this.db.prepare("SELECT payload FROM run_contexts WHERE run_id = ?").get(runId) as
      | { payload: string }
      | undefined;
    return row?.payload;
  }

  sweepRunContexts(now: number, retentionDays: number): void {
    const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
    this.db.prepare("DELETE FROM run_contexts WHERE created_at < ?").run(cutoff);
  }

  upsertAlias(alias: string, chatId: string, threadId: string | null, label: string | null): void {
    this.db
      .prepare(
        `INSERT INTO aliases(alias, chat_id, thread_id, label) VALUES (?, ?, ?, ?)
         ON CONFLICT(alias) DO UPDATE SET chat_id = excluded.chat_id, thread_id = excluded.thread_id, label = excluded.label`,
      )
      .run(alias, chatId, threadId, label);
  }

  getAlias(alias: string): AliasRecord | undefined {
    return this.db
      .prepare("SELECT alias, chat_id AS chatId, thread_id AS threadId, label FROM aliases WHERE alias = ?")
      .get(alias) as AliasRecord | undefined;
  }

  rememberNonce(nonce: string, now: number, ttlMs = 10 * 60 * 1000): boolean {
    this.db.prepare("DELETE FROM notify_nonces WHERE seen_at < ?").run(now - ttlMs);
    const result = this.db.prepare("INSERT OR IGNORE INTO notify_nonces(nonce, seen_at) VALUES (?, ?)").run(nonce, now);
    return result.changes > 0;
  }
}

export function openStore(path: string): SqliteStore {
  return new SqliteStore(path);
}
