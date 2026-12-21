import type { CompactHistory } from "../session/history.js";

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
  message: {
    text: string;
    format: "plain";
  };
  history: CompactHistory;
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

export function buildTriggerPayload(input: {
  runId: string;
  attempt: number;
  scopeId: string;
  sourceKind: TriggerPayload["source"]["kind"];
  chatLabel: string;
  actorId: string;
  text: string;
  history: CompactHistory;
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
    message: { text: input.text, format: "plain" },
    history: input.history,
    callback: {
      url: input.callbackUrl,
      token: input.token,
      expires_at: input.expiresAt,
      how: "POST JSON events to url with header 'Authorization: Bearer <token>'. Send progress/delta while working, exactly one final (or error) to finish. Events are described by schema lark-bridge.run-event.v1.",
    },
    reply_hints: { supports_markdown: true, supports_streaming: false, max_chars: 30000 },
  };
}

export function shrinkPayload(payload: TriggerPayload, maxBytes: number): string {
  let body = JSON.stringify(payload);
  if (Buffer.byteLength(body) <= maxBytes) return body;
  const trimmed = { ...payload, history: { ...payload.history, turns: [...payload.history.turns], truncated: true } };
  while (trimmed.history.turns.length > 0 && Buffer.byteLength(JSON.stringify(trimmed)) > maxBytes) {
    trimmed.history.turns.shift();
  }
  body = JSON.stringify(trimmed);
  if (Buffer.byteLength(body) > maxBytes) {
    trimmed.message = { ...trimmed.message, text: trimmed.message.text.slice(0, 1000) };
    body = JSON.stringify(trimmed);
  }
  return body;
}
