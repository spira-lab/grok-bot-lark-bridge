import { accessSync, constants, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const csv = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );

const boolish = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined || value === "") return undefined;
    return ["1", "true", "yes", "on"].includes(value.toLowerCase());
  });

const aliasTargetSchema = z.object({
  chatId: z.string().min(1).optional(),
  chat_id: z.string().min(1).optional(),
  threadId: z.string().min(1).nullable().optional(),
  thread_id: z.string().min(1).nullable().optional(),
  label: z.string().optional(),
});

export type AliasTarget = {
  chatId: string;
  threadId: string | null;
  label?: string;
};

export type BridgeConfig = {
  port: number;
  publicUrl: string;
  sqlitePath: string;
  logLevel: string;
  larkIngress: "http" | "ws" | "off";
  larkApiBase: string;
  larkAppId: string;
  larkAppSecret: string;
  larkVerificationToken: string;
  larkEncryptKey: string;
  larkBotOpenId: string;
  allowedUsers: string[];
  allowedChats: string[];
  admins: string[];
  requireMention: boolean;
  ackReactionEmoji: string | null;
  offlineReplyText: string;
  grokbotWebhookUrl: string;
  grokbotSenderSecret: string;
  grokbotSenderSecretNext: string;
  grokbotSignatureHeader: string;
  grokbotCallbackSecret: string;
  grokbotCallbackSecretNext: string;
  grokbotAuth: "hmac" | "sender_key";
  grokbotSenderKey: string;
  tokenKey: string;
  historyMaxTurns: number;
  historyCharBudget: number;
  historyRetentionDays: number;
  historyMaxTurnsStored: number;
  fetchContextMessages: number;
  runTtlMs: number;
  staleEventMs: number;
  maxTriggerBytes: number;
  webhookPreviewBytes: number;
  maxContextBytes: number;
  notifyAliases: Record<string, AliasTarget>;
  pseudonymizeUsers: boolean;
  proactiveToken: string;
};

function envString(env: NodeJS.ProcessEnv, key: string, fallback = ""): string {
  return env[key]?.trim() || fallback;
}

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isWritableDir(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveSqlitePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SQLITE_PATH?.trim()) {
    return resolve(env.SQLITE_PATH.trim());
  }
  if (env.BRIDGE_DATA_DIR?.trim()) {
    return resolve(env.BRIDGE_DATA_DIR.trim(), "bridge.db");
  }
  if (isWritableDir("/data")) {
    return "/data/bridge.db";
  }
  return resolve("./data/bridge.db");
}

export function parseNotifyAliases(raw: string | undefined): Record<string, AliasTarget> {
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("NOTIFY_ALIASES must be valid JSON");
  }
  const record = z.record(z.string(), aliasTargetSchema).parse(parsed);
  const aliases: Record<string, AliasTarget> = {};
  for (const [alias, target] of Object.entries(record)) {
    const chatId = target.chatId ?? target.chat_id;
    if (!chatId) {
      throw new Error(`NOTIFY_ALIASES.${alias} is missing chatId`);
    }
    aliases[alias] = {
      chatId,
      threadId: target.threadId ?? target.thread_id ?? null,
      ...(target.label ? { label: target.label } : {}),
    };
  }
  return aliases;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const ingressRaw = envString(env, "LARK_INGRESS", "http").toLowerCase();
  const larkIngress = ingressRaw === "ws" || ingressRaw === "off" ? ingressRaw : "http";
  const grokbotAuth = envString(env, "GROKBOT_AUTH", "hmac") === "sender_key" ? "sender_key" : "hmac";
  const requireMention = boolish.parse(env.LARK_REQUIRE_MENTION);
  const pseudonymize = boolish.parse(env.EGRESS_PSEUDONYMIZE_USERS);

  const config: BridgeConfig = {
    port: envInt(env, "PORT", 8080),
    publicUrl: envString(env, "BRIDGE_PUBLIC_URL", "http://127.0.0.1:8080").replace(/\/$/, ""),
    sqlitePath: resolveSqlitePath(env),
    logLevel: envString(env, "LOG_LEVEL", "info"),
    larkIngress,
    larkApiBase: envString(env, "LARK_API_BASE", "https://open.larksuite.com").replace(/\/$/, ""),
    larkAppId: envString(env, "LARK_APP_ID"),
    larkAppSecret: envString(env, "LARK_APP_SECRET"),
    larkVerificationToken: envString(env, "LARK_VERIFICATION_TOKEN"),
    larkEncryptKey: envString(env, "LARK_ENCRYPT_KEY"),
    larkBotOpenId: envString(env, "LARK_BOT_OPEN_ID"),
    allowedUsers: csv.parse(env.LARK_ALLOWED_USERS),
    allowedChats: csv.parse(env.LARK_ALLOWED_CHATS),
    admins: csv.parse(env.LARK_ADMINS),
    requireMention: requireMention ?? true,
    ackReactionEmoji: parseAckReactionEmoji(env),
    offlineReplyText: envString(env, "OFFLINE_REPLY_TEXT"),
    grokbotWebhookUrl: envString(env, "GROKBOT_WEBHOOK_URL"),
    grokbotSenderSecret: envString(env, "GROKBOT_SENDER_SECRET"),
    grokbotSenderSecretNext: envString(env, "GROKBOT_SENDER_SECRET_NEXT"),
    grokbotSignatureHeader: envString(env, "GROKBOT_SIGNATURE_HEADER", "X-Bridge-Signature"),
    grokbotCallbackSecret: envString(env, "GROKBOT_CALLBACK_SECRET"),
    grokbotCallbackSecretNext: envString(env, "GROKBOT_CALLBACK_SECRET_NEXT"),
    grokbotAuth,
    grokbotSenderKey: envString(env, "GROKBOT_SENDER_KEY"),
    tokenKey: envString(env, "BRIDGE_TOKEN_KEY"),
    historyMaxTurns: envInt(env, "HISTORY_MAX_TURNS", 12),
    historyCharBudget: envInt(env, "HISTORY_CHAR_BUDGET", 6000),
    historyRetentionDays: envInt(env, "HISTORY_RETENTION_DAYS", 30),
    historyMaxTurnsStored: envInt(env, "HISTORY_MAX_TURNS_STORED", 200),
    fetchContextMessages: clampFetchContextMessages(envInt(env, "LARK_FETCH_CONTEXT_MESSAGES", 20)),
    runTtlMs: envInt(env, "RUN_TTL_MS", 10 * 60 * 1000),
    staleEventMs: envInt(env, "STALE_EVENT_MS", 30 * 60 * 1000),
    maxTriggerBytes: envInt(env, "GROKBOT_MAX_TRIGGER_BYTES", 32_768),
    webhookPreviewBytes: clampWebhookPreviewBytes(envInt(env, "GROKBOT_WEBHOOK_PREVIEW_BYTES", 3500)),
    maxContextBytes: clampMaxContextBytes(envInt(env, "GROKBOT_MAX_CONTEXT_BYTES", 65_536)),
    notifyAliases: parseNotifyAliases(env.NOTIFY_ALIASES),
    pseudonymizeUsers: pseudonymize ?? true,
    proactiveToken: envString(env, "BRIDGE_PROACTIVE_TOKEN"),
  };

  mkdirSync(dirname(config.sqlitePath), { recursive: true });
  return config;
}

export function clampFetchContextMessages(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(50, Math.floor(value));
}

export function clampWebhookPreviewBytes(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 3500;
  return Math.min(4000, Math.max(1500, Math.floor(value)));
}

export function clampMaxContextBytes(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 65_536;
  return Math.min(262_144, Math.max(4096, Math.floor(value)));
}

export function parseAckReactionEmoji(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!Object.prototype.hasOwnProperty.call(env, "LARK_ACK_REACTION_EMOJI")) {
    return "OnIt";
  }
  const raw = env.LARK_ACK_REACTION_EMOJI?.trim() ?? "";
  if (!raw || raw.toLowerCase() === "off") return null;
  // Official Lark reaction types include OnIt, THUMBSUP, DONE, and OK.
  // EYES is not a valid emoji_type; map the common alias to OnIt.
  if (raw.toUpperCase() === "EYES") return "OnIt";
  return raw;
}

export function isLarkConfigured(config: BridgeConfig): boolean {
  if (!config.larkAppId || !config.larkAppSecret) return false;
  if (config.larkIngress === "http" && !config.larkVerificationToken) return false;
  return true;
}

export function isGrokbotConfigured(config: BridgeConfig): boolean {
  if (!config.grokbotWebhookUrl) return false;
  if (config.grokbotAuth === "sender_key") return Boolean(config.grokbotSenderKey);
  return Boolean(config.grokbotSenderSecret);
}

export function isNotifyConfigured(config: BridgeConfig): boolean {
  return Boolean(config.grokbotCallbackSecret);
}

export function isProactiveConfigured(config: BridgeConfig): boolean {
  return Boolean(config.proactiveToken);
}
