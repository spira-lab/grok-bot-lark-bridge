import pino, { type Logger } from "pino";

const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.Authorization",
  "headers.authorization",
  "headers.Authorization",
  "authorization",
  "token",
  "capabilityToken",
  "callback.token",
  "secret",
  "appSecret",
  "encryptKey",
  "verificationToken",
  "senderSecret",
  "callbackSecret",
  "password",
  "LARK_APP_SECRET",
  "LARK_VERIFICATION_TOKEN",
  "LARK_ENCRYPT_KEY",
  "GROKBOT_SENDER_SECRET",
  "GROKBOT_CALLBACK_SECRET",
  "BRIDGE_TOKEN_KEY",
  "BRIDGE_PROACTIVE_TOKEN",
  "proactiveToken",
  "STORE_ENCRYPTION_KEY",
];

export function createLogger(level = process.env.LOG_LEVEL ?? "info"): Logger {
  return pino({
    level,
    redact: {
      paths: REDACT_PATHS,
      censor: "[redacted]",
    },
    base: { service: "grok-bot-lark-bridge" },
  });
}

export type { Logger };
