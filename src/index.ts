import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { isGrokbotConfigured, isLarkConfigured, loadConfig } from "./config.js";
import { randomToken } from "./core/ids.js";
import { HttpLarkClient, NoopLarkClient } from "./lark/client.js";
import { startLarkWebsocket } from "./lark/ws.js";
import { createLogger } from "./logger.js";
import { RunManager } from "./runs/manager.js";
import { openStore } from "./store/sqlite.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const store = openStore(config.sqlitePath);

  let tokenKey = config.tokenKey || store.getMeta("token_key");
  if (!tokenKey) {
    tokenKey = randomToken(32);
    store.setMeta("token_key", tokenKey);
    logger.info("generated capability-token signing key and stored it in SQLite");
  }

  for (const [alias, target] of Object.entries(config.notifyAliases)) {
    store.upsertAlias(alias, target.chatId, target.threadId, target.label ?? null);
  }

  const lark =
    config.larkAppId && config.larkAppSecret
      ? new HttpLarkClient(config.larkApiBase, config.larkAppId, config.larkAppSecret, logger)
      : new NoopLarkClient();

  const runs = new RunManager({ config, store, lark, logger, tokenKey });
  const app = createApp({ config, store, logger, lark, runs, tokenKey });

  const watchdog = setInterval(() => {
    try {
      runs.sweep();
    } catch (error) {
      logger.error({ err: error }, "watchdog sweep failed");
    }
  }, 30_000);
  watchdog.unref();

  const server = serve({
    fetch: app.fetch,
    hostname: "0.0.0.0",
    port: config.port,
  });

  logger.info(
    {
      port: config.port,
      sqlitePath: config.sqlitePath,
      larkIngress: config.larkIngress,
      configured: { lark: isLarkConfigured(config), grokbot: isGrokbotConfigured(config) },
    },
    "bridge listening",
  );

  let ws: { stop(): Promise<void> } | undefined;
  if (config.larkIngress === "ws") {
    ws = await startLarkWebsocket(config, logger);
  }

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    clearInterval(watchdog);
    await ws?.stop();
    server.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  const logger = createLogger();
  logger.error({ err: error }, "bridge failed to start");
  process.exit(1);
});
