import type { BridgeConfig } from "../config.js";
import type { NormalizedMessage } from "../lark/types.js";

export type AccessDecision =
  | { allow: true }
  | { allow: false; reason: string; hint?: string };

export function evaluateAccess(config: BridgeConfig, message: NormalizedMessage): AccessDecision {
  if (message.senderType !== "user") {
    return { allow: false, reason: "bot_sender" };
  }
  if (config.larkBotOpenId && message.senderOpenId === config.larkBotOpenId) {
    return { allow: false, reason: "self_message" };
  }
  if (message.mentionAll) {
    return { allow: false, reason: "mention_all" };
  }
  if (!message.text) {
    return { allow: false, reason: "empty_text" };
  }

  const isAdmin = config.admins.includes(message.senderOpenId);
  if (isAdmin) return { allow: true };

  if (message.chatType === "p2p") {
    if (config.allowedUsers.includes(message.senderOpenId)) return { allow: true };
    return { allow: false, reason: "user_not_allowlisted" };
  }

  if (!config.allowedChats.includes(message.chatId)) {
    return {
      allow: false,
      reason: "chat_not_allowlisted",
      ...(message.mentionedBot ? { hint: "This chat is not allowlisted for Grok Bot." } : {}),
    };
  }

  if (config.requireMention && !message.mentionedBot) {
    return { allow: false, reason: "mention_required" };
  }

  return { allow: true };
}
