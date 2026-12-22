export const MAX_MENTION_USER_IDS = 20;

const OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]+$/;

export type MentionUserIdsResult = { ok: true; ids: string[] } | { ok: false };

/** True for a Lark open_id (`ou_...`) or the explicit `@all` token. */
export function isMentionUserId(value: string): boolean {
  return value === "all" || OPEN_ID_PATTERN.test(value);
}

/**
 * Normalize outbound mention ids: trim, drop empties, dedupe, keep first-seen order.
 * Rejects unknown id shapes and more than {@link MAX_MENTION_USER_IDS} unique ids.
 */
export function parseMentionUserIds(values: readonly string[] | undefined): MentionUserIdsResult {
  if (!values || values.length === 0) return { ok: true, ids: [] };

  const seen = new Set<string>();
  const ids: string[] = [];
  for (const value of values) {
    const id = value.trim();
    if (!id) continue;
    if (!isMentionUserId(id)) return { ok: false };
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length > MAX_MENTION_USER_IDS) return { ok: false };
  }
  return { ok: true, ids };
}
