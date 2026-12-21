import type { BridgeConfig } from "../config.js";
import type { SqliteStore, TurnRecord } from "../store/sqlite.js";

export type CompactHistory = {
  note: string;
  turns: TurnRecord[];
  truncated: boolean;
  summary: string;
};

export function buildCompactHistory(
  store: SqliteStore,
  config: BridgeConfig,
  scopeId: string,
  summary: string,
): CompactHistory {
  return buildHistory(store, scopeId, summary, config.historyMaxTurns, config.historyCharBudget, 800);
}

export function buildStoredHistory(
  store: SqliteStore,
  config: BridgeConfig,
  scopeId: string,
  summary: string,
): CompactHistory {
  const maxTurns = Math.max(config.historyMaxTurns, Math.min(config.historyMaxTurnsStored, 50));
  return buildHistory(store, scopeId, summary, maxTurns, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
}

function buildHistory(
  store: SqliteStore,
  scopeId: string,
  summary: string,
  maxTurns: number,
  charBudget: number,
  clipChars: number,
): CompactHistory {
  const recent = store.listRecentTurns(scopeId, maxTurns);
  const selected: TurnRecord[] = [];
  let used = 0;
  let truncated = recent.length >= maxTurns;

  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const turn = recent[i]!;
    const clipped = clip(turn.text, clipChars);
    const cost = clipped.length;
    if (selected.length > 0 && used + cost > charBudget) {
      truncated = true;
      break;
    }
    selected.push({ ...turn, text: clipped });
    used += cost;
  }

  selected.reverse();
  return {
    note: "This run has no memory of the conversation. These are the most recent turns in this Lark scope, oldest first, trimmed to a budget.",
    turns: selected,
    truncated,
    summary,
  };
}

function clip(text: string, max: number): string {
  if (!Number.isFinite(max) || text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}
