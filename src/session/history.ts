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
  const recent = store.listRecentTurns(scopeId, config.historyMaxTurns);
  const selected: TurnRecord[] = [];
  let used = 0;
  let truncated = recent.length >= config.historyMaxTurns;

  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const turn = recent[i]!;
    const clipped = clip(turn.text, 800);
    const cost = clipped.length;
    if (selected.length > 0 && used + cost > config.historyCharBudget) {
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
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}
