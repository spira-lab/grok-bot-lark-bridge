import type { CompactHistory } from "../session/history.js";

export type ContextMessage = {
  sender_id: string;
  sender_type: string;
  text: string;
  at: number;
};

export type TriggerContext = {
  note: string;
  messages: ContextMessage[];
  truncated: boolean;
};

export type TriggerPayload = {
  schema: "lark-bridge.trigger.v1";
  run_id: string;
  attempt: number;
  scope_id: string;
  source: {
    kind: "im_dm" | "im_group" | "im_topic";
    lark_chat_label: string;
  };
  chat_type: "p2p" | "group";
  mentioned_bot: boolean;
  thread_id: string | null;
  chat_id: string;
  message_id: string;
  root_id?: string;
  actor: {
    id: string;
    display_name?: string;
  };
  context_truncated: boolean;
  callback: {
    url: string;
    context_url: string;
    token: string;
    expires_at: number;
    how: string;
  };
  message: {
    text: string;
    format: "plain";
  };
  history: CompactHistory;
  context_messages: TriggerContext;
  reply_hints: {
    supports_markdown: true;
    supports_streaming: false;
    max_chars: number;
  };
};

export type RunContextSnapshot = {
  run_id: string;
  scope_id: string;
  chat_type: "p2p" | "group";
  mentioned_bot: boolean;
  thread_id: string | null;
  chat_id: string;
  message_id: string;
  root_id?: string;
  actor: {
    id: string;
    display_name?: string;
  };
  message: {
    text: string;
    format: "plain";
  };
  context_messages: TriggerContext;
  history: CompactHistory;
};

export const CALLBACK_HOW =
  "POST JSON to url with Authorization: Bearer <token>. If context_truncated, GET context_url with the same token. Finish with final, error, or no_reply.";

export function buildTriggerPayload(input: {
  runId: string;
  attempt: number;
  scopeId: string;
  sourceKind: TriggerPayload["source"]["kind"];
  chatLabel: string;
  actorId: string;
  mentionedBot: boolean;
  chatType: "p2p" | "group";
  threadId: string | null;
  chatId: string;
  messageId: string;
  rootId?: string | null;
  text: string;
  history: CompactHistory;
  contextMessages: TriggerContext;
  callbackUrl: string;
  contextUrl: string;
  token: string;
  expiresAt: number;
  contextTruncated?: boolean;
}): TriggerPayload {
  return {
    schema: "lark-bridge.trigger.v1",
    run_id: input.runId,
    attempt: input.attempt,
    scope_id: input.scopeId,
    source: { kind: input.sourceKind, lark_chat_label: input.chatLabel },
    chat_type: input.chatType,
    mentioned_bot: input.mentionedBot,
    thread_id: input.threadId,
    chat_id: input.chatId,
    message_id: input.messageId,
    ...(input.rootId ? { root_id: input.rootId } : {}),
    actor: { id: input.actorId },
    context_truncated: input.contextTruncated ?? false,
    callback: {
      url: input.callbackUrl,
      context_url: input.contextUrl,
      token: input.token,
      expires_at: input.expiresAt,
      how: CALLBACK_HOW,
    },
    message: { text: input.text, format: "plain" },
    history: input.history,
    context_messages: input.contextMessages,
    reply_hints: { supports_markdown: true, supports_streaming: false, max_chars: 30000 },
  };
}

export function buildRunContextSnapshot(input: {
  runId: string;
  scopeId: string;
  chatType: "p2p" | "group";
  mentionedBot: boolean;
  threadId: string | null;
  chatId: string;
  messageId: string;
  rootId?: string | null;
  actorId: string;
  text: string;
  history: CompactHistory;
  contextMessages: TriggerContext;
}): RunContextSnapshot {
  return {
    run_id: input.runId,
    scope_id: input.scopeId,
    chat_type: input.chatType,
    mentioned_bot: input.mentionedBot,
    thread_id: input.threadId,
    chat_id: input.chatId,
    message_id: input.messageId,
    ...(input.rootId ? { root_id: input.rootId } : {}),
    actor: { id: input.actorId },
    message: { text: input.text, format: "plain" },
    context_messages: {
      note: input.contextMessages.note,
      messages: input.contextMessages.messages.map((item) => ({ ...item })),
      truncated: input.contextMessages.truncated,
    },
    history: {
      note: input.history.note,
      turns: input.history.turns.map((turn) => ({ ...turn })),
      truncated: input.history.truncated,
      summary: input.history.summary,
    },
  };
}

export function budgetStoredContext(snapshot: RunContextSnapshot, maxBytes: number): RunContextSnapshot {
  const budgeted = cloneSnapshot(snapshot);
  if (byteLength(JSON.stringify(budgeted)) <= maxBytes) return budgeted;

  while (budgeted.context_messages.messages.length > 0 && byteLength(JSON.stringify(budgeted)) > maxBytes) {
    budgeted.context_messages.messages.shift();
    budgeted.context_messages.truncated = true;
  }
  while (budgeted.history.turns.length > 0 && byteLength(JSON.stringify(budgeted)) > maxBytes) {
    budgeted.history.turns.shift();
    budgeted.history.truncated = true;
  }
  trimMessageText(budgeted.message, () => JSON.stringify(budgeted), maxBytes);
  return budgeted;
}

export function shrinkPayload(payload: TriggerPayload, maxBytes: number): string {
  return previewWebhookPayload(payload, maxBytes).body;
}

export function previewWebhookPayload(
  payload: TriggerPayload,
  maxBytes: number,
): { body: string; payload: TriggerPayload; contextTruncated: boolean } {
  const preview = clonePayload(payload);
  preview.context_truncated = false;
  let body = JSON.stringify(preview);
  if (byteLength(body) <= maxBytes && !previewDiffersFromStored(payload, preview)) {
    return { body, payload: preview, contextTruncated: false };
  }

  preview.context_truncated = true;
  while (preview.context_messages.messages.length > 0 && byteLength(JSON.stringify(preview)) > maxBytes) {
    preview.context_messages.messages.shift();
    preview.context_messages.truncated = true;
  }
  while (preview.history.turns.length > 0 && byteLength(JSON.stringify(preview)) > maxBytes) {
    preview.history.turns.shift();
    preview.history.truncated = true;
  }
  trimMessageText(preview.message, () => JSON.stringify(preview), maxBytes);
  body = JSON.stringify(preview);
  const contextTruncated = previewDiffersFromStored(payload, preview) || byteLength(body) > maxBytes;
  preview.context_truncated = contextTruncated;
  body = JSON.stringify(preview);
  return { body, payload: preview, contextTruncated };
}

function previewDiffersFromStored(full: TriggerPayload, preview: TriggerPayload): boolean {
  if (preview.message.text !== full.message.text) return true;
  if (preview.history.turns.length !== full.history.turns.length) return true;
  if (preview.context_messages.messages.length !== full.context_messages.messages.length) return true;
  if (JSON.stringify(preview.history.turns) !== JSON.stringify(full.history.turns)) return true;
  if (JSON.stringify(preview.context_messages.messages) !== JSON.stringify(full.context_messages.messages)) return true;
  return false;
}

function clonePayload(payload: TriggerPayload): TriggerPayload {
  return {
    ...payload,
    source: { ...payload.source },
    actor: { ...payload.actor },
    callback: { ...payload.callback },
    message: { ...payload.message },
    history: { ...payload.history, turns: payload.history.turns.map((turn) => ({ ...turn })) },
    context_messages: {
      ...payload.context_messages,
      messages: payload.context_messages.messages.map((item) => ({ ...item })),
    },
    reply_hints: { ...payload.reply_hints },
  };
}

function cloneSnapshot(snapshot: RunContextSnapshot): RunContextSnapshot {
  return {
    ...snapshot,
    actor: { ...snapshot.actor },
    message: { ...snapshot.message },
    history: { ...snapshot.history, turns: snapshot.history.turns.map((turn) => ({ ...turn })) },
    context_messages: {
      ...snapshot.context_messages,
      messages: snapshot.context_messages.messages.map((item) => ({ ...item })),
    },
  };
}

function trimMessageText(message: { text: string }, serialize: () => string, maxBytes: number): void {
  if (byteLength(serialize()) <= maxBytes) return;
  let text = message.text;
  while (text.length > 0 && byteLength(serialize()) > maxBytes) {
    const overflow = byteLength(serialize()) - maxBytes;
    const nextLength = Math.max(0, text.length - Math.max(overflow, 1));
    text = text.slice(0, nextLength);
    message.text = text;
  }
}

function byteLength(value: string): number {
  return Buffer.byteLength(value);
}
