import type { Logger } from "../logger.js";
import type { BridgeConfig } from "../config.js";

export type WsHandle = {
  stop(): Promise<void>;
};

/**
 * Optional Lark WebSocket ingress.
 *
 * Production on Railway/Fly.io should use HTTP event subscription (`LARK_INGRESS=http`)
 * because the platform already provides a public HTTPS domain. WS mode is kept behind
 * config for NAT/local setups. The HTTP server stays up either way.
 *
 * The PBBP2 frame codec is intentionally isolated here so it can be completed without
 * touching intake, policy, or the Grok Bot connector.
 */
export async function startLarkWebsocket(config: BridgeConfig, logger: Logger): Promise<WsHandle> {
  if (!config.larkAppId || !config.larkAppSecret) {
    logger.warn("LARK_INGRESS=ws requested but Lark app credentials are not configured; WebSocket ingress stays idle");
    return { async stop() {} };
  }

  logger.warn(
    "Lark WebSocket ingress is configured but the PBBP2 client is optional in this MVP; use LARK_INGRESS=http on Railway/Fly.io",
  );

  return {
    async stop() {
      logger.info("Lark WebSocket ingress stopped");
    },
  };
}
