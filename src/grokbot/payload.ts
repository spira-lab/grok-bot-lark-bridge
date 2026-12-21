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
  actor: {
    id: string;
    display_name?: string;
  };
  mentioned_bot: boolean;
  chat_type: "p2p" | "group";
  thread_id: string | null;
  message: {
    text: string;
    format: "plain";
  };
  history: CompactHistory;
  context_messages: TriggerContext;
  callback: {
    url: string;
    token: string;
    expires_at: number;
    how: string;
  };
  reply_hints: {
    supports_markdown: true;
    supports_streaming: false;
    max_chars: number;
  };
};

export const CALLBACK_HOW =
  "POST JSON events to url with header 'Authorization: Bearer <token>'. Send progress/delta while working, exactly one final (or error) to finish. If the latest message does not warrant a reply, send {\"type\":\"no_reply\",\"seq\":1} instead of final. Events are described by schema lark-bridge.run-event.v1.";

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
  text: string;
  history: CompactHistory;
  contextMessages: TriggerContext;
  callbackUrl: string;
  token: string;
  expiresAt: number;
}): TriggerPayload {
  return {
    schema: "lark-bridge.trigger.v1",
    run_id: input.runId,
    attempt: input.attempt,
    scope_id: input.scopeId,
    source: { kind: input.sourceKind, lark_chat_label: input.chatLabel },
    actor: { id: input.actorId },
    mentioned_bot: input.mentionedBot,
    chat_type: input.chatType,
    thread_id: input.threadId,
    message: { text: input.text, format: "plain" },
    history: input.history,
    context_messages: input.contextMessages,
    callback: {
      url: input.callbackUrl,
      token: input.token,
      expires_at: input.expiresAt,
      how: CALLBACK_HOW,
    },
    reply_hints: { supports_markdown: true, supports_streaming: false, max_chars: 30000 },
  };
}

export function shrinkPayload(payload: TriggerPayload, maxBytes: number): string {
  let body = JSON.stringify(payload);
  if (Buffer.byteLength(body) <= maxBytes) return body;

  const trimmed: TriggerPayload = {
    ...payload,
    history: { ...payload.history, turns: [...payload.history.turns], truncated: payload.history.truncated },
    context_messages: {
      ...payload.context_messages,
      messages: [...payload.context_messages.messages],
      truncated: payload.context_messages.truncated,
    },
  };

  while (trimmed.context_messages.messages.length > 0 && Buffer.byteLength(JSON.stringify(trimmed)) > maxBytes) {
    trimmed.context_messages.messages.shift();
    trimmed.context_messages.truncated = true;
  }
  while (trimmed.history.turns.length > 0 && Buffer.byteLength(JSON.stringify(trimmed)) > maxBytes) {
    trimmed.history.turns.shift();
    trimmed.history.truncated = true;
  }
  body = JSON.stringify(trimmed);
  if (Buffer.byteLength(body) > maxBytes) {
    trimmed.message = { ...trimmed.message, text: trimmed.message.text.slice(0, 1000) };
    body = JSON.stringify(trimmed);
  }
  return body;
}
