# grok-bot-lark-bridge

English | [简体中文](./README.zh-CN.md)

A small, self-hosted bridge that connects **Lark** chats to **Grok Bot** webhook routines. The bridge holds Lark credentials, forwards allowlisted conversations, and accepts signed asynchronous callbacks so Grok Bot never needs the Lark App Secret.

This repository implements the Phase 1 MVP described in [`ARCHITECTURE.md`](./ARCHITECTURE.md).

## Overview

Lark expects a fast acknowledgement. Grok Bot webhook triggers are asynchronous: the POST wakes a fresh routine run and returns no answer body. The bridge therefore:

1. Receives Lark events over HTTP (`POST /lark/events`) or optional WebSocket ingress.
2. Verifies, deduplicates, and applies a default-deny allowlist.
3. Acknowledges Lark immediately, then adds an optional emoji reaction on DMs and `@bot` mentions.
4. POSTs a signed trigger to Grok Bot with a compact webhook preview, a callback URL, a context URL, and a per-run capability token. The full chat/thread snapshot stays on the bridge.
5. Accepts `progress` / `delta` / `final` / `error` / `no_reply` callbacks and replies in Lark when a response is warranted. Grok Bot can also `GET /v1/runs/:id/context` with the same capability token when the webhook preview is truncated.
6. Accepts HMAC-signed proactive notifications addressed to destination aliases.
7. Accepts Bearer-authenticated proactive Lark image uploads and follow-up messages, including thread replies, after a run's short-lived callback token has expired. The same token can read a full Lark thread and download message images or files.

The service is one Node 22 process (TypeScript, Hono, SQLite, pino) packaged as a single container. Reference deployments are Railway and Fly.io.

## Architecture

```mermaid
flowchart LR
  Lark["Lark Open Platform"] --> Intake["HTTP /lark/events or optional WS"]
  Intake --> Policy["Verify, dedup, default-deny allowlist"]
  Policy --> Runs["Run manager + SQLite history"]
  Runs --> Trigger["Signed Grok Bot webhook"]
  Trigger --> Routine["Fresh Grok Bot routine run"]
  Routine --> Callback["POST /v1/runs/:id/events"]
  Routine --> Context["GET /v1/runs/:id/context"]
  Routine --> Notify["POST /v1/notify"]
  Routine --> Proactive["POST /v1/lark/messages"]
  Routine --> Images["POST /v1/lark/images"]
  Routine --> ThreadRead["GET /v1/lark/threads/:id/messages"]
  Routine --> Resource["GET /v1/lark/messages/:id/resources/:key"]
  Callback --> Reply["Reply in Lark"]
  Notify --> Reply
  Proactive --> Reply
  Images --> Reply
```

Full design notes, contracts, and the phased roadmap live in [`ARCHITECTURE.md`](./ARCHITECTURE.md).

## Features

- `GET /healthz` always returns HTTP 200, including on first deploy before secrets are set
- Lark URL verification, verification-token checks, optional encrypt-key signatures, and AES payload decryption
- SQLite event deduplication and recent thread history
- Default-deny allowlists for users, chats, and admins
- Lark emoji reaction acknowledgement (`OnIt` by default) on DMs and `@bot` mentions; unmentioned group messages skip the upfront reaction
- Optional Lark group/thread history (`LARK_FETCH_CONTEXT_MESSAGES`) so Grok Bot can decide whether to reply
- Compact webhook previews under `GROKBOT_WEBHOOK_PREVIEW_BYTES`, with `callback` serialized before `history` and `context_messages`
- `GET /v1/runs/:id/context` for the full stored run snapshot when `context_truncated` is true
- Silent `no_reply` callback that completes a run without posting in Lark
- Stripe-style Grok Bot trigger signatures (`t=<unix_sec>,v1=<hex_hmac>`)
- Per-run capability tokens with constant-time verification
- Proactive `POST /v1/notify` with HMAC, timestamp skew checks, nonce replay protection, and alias lookup
- Authenticated `POST /v1/lark/images` and `POST /v1/lark/messages` for async follow-ups, thread replies, and screenshots after the per-run callback token expires
- Outbound Markdown (callback `final` / `error`, notify, and `POST /v1/lark/messages`) is a Lark `post` with an `md` tag, so bold, code, links, and lists render in the chat bubble
- Optional `mention_user_ids` on callback `final` events and `POST /v1/lark/messages` prepends native Lark `at` tags so the mentioned users receive a real `@` notification
- Authenticated `GET /v1/lark/threads/:threadId/messages` and `GET /v1/lark/messages/:messageId/resources/:fileKey` to read a full thread, including `post` and image messages, and download attached images or files
- Trigger payloads include `chat_id`, `message_id`, and `root_id` when present so a later routine can address the same chat or thread
- Structured pino logs with secret redaction
- Fail-closed unconfigured routes without crashing the process
- Dockerfile, Railway config, Fly.io config, and GitHub Actions CI

## Deploy on Railway

1. Create a new Railway project from this repository. Railway builds the root `Dockerfile`.
2. Attach a **volume** mounted at `/data`. The container entrypoint fixes volume ownership and then drops to the unprivileged `bridge` user, so you do not need `RAILWAY_RUN_UID=0`.
3. Set variables (seal the secrets):

   | Variable | Example |
   |---|---|
   | `BRIDGE_DATA_DIR` | `/data` |
   | `BRIDGE_PUBLIC_URL` | `https://<your-app-domain>` |
   | `LARK_INGRESS` | `http` |
   | `LARK_APP_ID` | Lark app id |
   | `LARK_APP_SECRET` | Lark app secret |
   | `LARK_VERIFICATION_TOKEN` | Lark verification token |
   | `LARK_ENCRYPT_KEY` | optional encrypt key |
   | `LARK_ALLOWED_USERS` | comma-separated open ids |
   | `LARK_ALLOWED_CHATS` | comma-separated chat ids |
   | `GROKBOT_WEBHOOK_URL` | routine webhook URL |
   | `GROKBOT_SENDER_SECRET` | routine sender secret |
   | `GROKBOT_CALLBACK_SECRET` | notify HMAC secret |
   | `NOTIFY_ALIASES` | JSON alias map |

4. Enable **public networking** and copy the generated HTTPS domain into `BRIDGE_PUBLIC_URL`.
5. Keep app sleeping **off** and run a single replica.
6. Verify:

   ```bash
   curl -fsS https://<your-app-domain>/healthz
   ```

   A healthy first deploy returns HTTP 200 even before Lark or Grok Bot secrets are filled in. `configured.lark` and `configured.grokbot` become `true` after those variables are set.

Root [`railway.toml`](./railway.toml) records the Dockerfile builder, `/healthz` health check, and restart policy. Railway Config as Code is deprecated for new services; if the platform ignores the file, set the same values in the dashboard or apply [`.railway/railway.ts`](./.railway/railway.ts). Notes: [`deploy/railway/README.md`](./deploy/railway/README.md).

## Deploy on Fly.io

```bash
fly launch --no-deploy --copy-config --config deploy/fly/fly.toml
fly volumes create bridge_data --size 1 --region iad
fly secrets set \
  LARK_APP_ID=... \
  LARK_APP_SECRET=... \
  LARK_VERIFICATION_TOKEN=... \
  GROKBOT_WEBHOOK_URL=... \
  GROKBOT_SENDER_SECRET=... \
  GROKBOT_CALLBACK_SECRET=... \
  BRIDGE_PUBLIC_URL=https://<app>.fly.dev
fly deploy --ha=false --config deploy/fly/fly.toml
curl -fsS https://<app>.fly.dev/healthz
```

[`deploy/fly/fly.toml`](./deploy/fly/fly.toml) uses `shared-cpu-1x`, 256 MB RAM, a `/data` volume, and `/healthz` checks. Keep exactly one Machine.

## Local Docker quickstart

```bash
cp .env.example .env
# edit .env with local placeholders or real secrets
docker compose up --build
curl -fsS http://127.0.0.1:8080/healthz
```

Without Docker:

```bash
pnpm install
cp .env.example .env
pnpm dev
```

SQLite defaults to `/data/bridge.db` when `/data` is writable, otherwise `./data/bridge.db`.

## Connecting Lark and Grok Bot

### Lark Open Platform

1. Create a custom Lark app and enable the bot capability.
2. Grant message receive/send scopes needed for DMs and groups, plus permission to add message reactions. To receive every group message and fetch recent group history, also grant `im:message.group_msg` (Read all messages in associated group chat). Without that scope, keep `LARK_REQUIRE_MENTION=true` and rely on `@bot` mentions.
3. Choose **HTTP event subscription** for Railway/Fly.io.
4. Set the request URL to `https://<your-app-domain>/lark/events`.
5. Copy the verification token (and encrypt key, if you enable encryption) into the bridge variables.
6. Subscribe to `im.message.receive_v1`.
7. Add the bot to a test chat, then put that user or chat id on `LARK_ALLOWED_USERS` or `LARK_ALLOWED_CHATS`. Unlisted chats are denied.
8. Leave `LARK_REQUIRE_MENTION=true` if the bot should only wake on `@bot` mentions. Set `LARK_REQUIRE_MENTION=false` when Grok Bot should read unmentioned group messages, use recent group/thread context, and stay quiet with `no_reply` on unrelated teammate chatter.
9. If you do not yet know the sender `open_id`, set `LOG_LEVEL=debug`, send the bot a DM, and look for `allowlist denial identifiers` in the logs. Info-level logs stay redacted and omit those ids.

`LARK_INGRESS=ws` keeps the WebSocket adapter wired behind config for NAT/local setups. Production on Railway and Fly.io should use HTTP.

### Grok Bot webhook routine

1. Create a routine with a webhook trigger (`{ "type": "webhook" }`).
2. Configure Stripe-style HMAC verification with the same sender secret as `GROKBOT_SENDER_SECRET` and header `X-Bridge-Signature` (or `GROKBOT_SIGNATURE_HEADER`).
3. Give the routine a one-line instruction: `Handle Lark bridge events as described in the payload.`
4. Store `GROKBOT_CALLBACK_SECRET` as a routine secret if the routine will call `/v1/notify`.
5. Put the routine webhook URL in `GROKBOT_WEBHOOK_URL`.

The trigger payload is self-describing. The routine reads `webhook_event`, answers the latest `message` using `history` and `context_messages`, and POSTs events to `callback.url` with `Authorization: Bearer <callback.token>`. Routing fields include `chat_id`, `message_id`, `thread_id`, and `root_id` when the inbound message belongs to a thread. Group payloads also include `mentioned_bot` and `chat_type`.

Grok Bot truncates incoming `<webhook_event>` bodies at roughly 4 KB. The bridge therefore serializes `callback` immediately after the routing fields and before `message`, `history`, and `context_messages`, so `callback.token` stays near the start of the JSON. The outbound webhook is a preview capped by `GROKBOT_WEBHOOK_PREVIEW_BYTES` (default `3500`). When any part of `message`, `history.turns`, or `context_messages` is omitted or trimmed, the payload sets `context_truncated: true`. The routine can then fetch the full stored snapshot:

```http
GET /v1/runs/<run_id>/context
Authorization: Bearer lbcap.v1....
```

That endpoint uses the same per-run capability token as `POST /v1/runs/:id/events` and returns the untruncated `message`, `context_messages`, and `history`. If the latest message is unrelated teammate chatter, POST `no_reply` instead of `final`.

Example reply callback:

```http
POST /v1/runs/<run_id>/events
Authorization: Bearer lbcap.v1....
Content-Type: application/json

{ "type": "final", "seq": 1, "markdown": "Here is the summary." }
```

`final` and `error` replies are Lark rich-text posts (`msg_type: "post"`), so Markdown renders in a normal chat bubble. `content` is a JSON string with empty-title `zh_cn` and `en_us` locales. Each locale has one paragraph, `[{ "tag": "md", "text": "<markdown>" }]`. `reply_in_thread` is true when the inbound message belongs to a thread. Markdown longer than 3500 characters is split across messages. An `error` callback uses the same post shape with the text `Grok Bot error: <message>`. `POST /v1/notify` uses the same post body.

To trigger a real Lark `@` notification, include optional `mention_user_ids` on a `final` callback:

```http
POST /v1/runs/<run_id>/events
Authorization: Bearer lbcap.v1....
Content-Type: application/json

{ "type": "final", "seq": 1, "markdown": "Please confirm this summary.", "mention_user_ids": ["ou_xxxxxxxx"] }
```

`mention_user_ids` is an array of Lark `open_id` values (`ou_...`). Pass `"all"` only when the bot should mention everyone in the chat. Empty strings are ignored, duplicates are removed, and at most 20 unique ids are accepted. When the list is non-empty, the first outbound chunk prepends a native `at` paragraph (`{ "tag": "at", "user_id": "ou_..." }` entries separated by spaces) before the Markdown paragraph. Later chunks stay Markdown-only so each user is notified once. Omit the field, or send an empty list, to keep the existing `md`-only post body.

Example silent callback:

```http
POST /v1/runs/<run_id>/events
Authorization: Bearer lbcap.v1....
Content-Type: application/json

{ "type": "no_reply", "seq": 1, "reason": "unrelated teammate chatter" }
```

Example notify:

```http
POST /v1/notify
X-Bridge-Timestamp: 1766300000
X-Bridge-Nonce: 7f3c2a
X-Bridge-Signature: v1=<hex hmac of timestamp.nonce.body>
Content-Type: application/json

{ "alias": "ops-digest", "markdown": "Nightly report" }
```

### Async follow-ups after the callback token expires

Set `BRIDGE_PROACTIVE_TOKEN` to enable the proactive Lark routes below. Store the same value as a routine secret. When the variable is empty, these routes return HTTP 503. Call them with `Authorization: Bearer <BRIDGE_PROACTIVE_TOKEN>`. A missing or invalid token returns HTTP 401.

Upload a screenshot, then reply in the original thread:

```http
POST /v1/lark/images
Authorization: Bearer <BRIDGE_PROACTIVE_TOKEN>
Content-Type: application/json

{ "content_base64": "<base64 png>", "filename": "screenshot.png", "content_type": "image/png" }
```

```http
POST /v1/lark/messages
Authorization: Bearer <BRIDGE_PROACTIVE_TOKEN>
Content-Type: application/json

{
  "chat_id": "oc_xxxxxxxx",
  "reply_to_message_id": "om_xxxxxxxx",
  "markdown": "Here is the screenshot from the later run.",
  "image_keys": ["img_xxxxxxxx"],
  "mention_user_ids": ["ou_xxxxxxxx"]
}
```

`POST /v1/lark/images` also accepts a raw `image/png`, `image/jpeg`, `image/webp`, or `image/gif` body, with an optional `?filename=` query parameter. Images larger than 10 MB return HTTP 413. A successful upload returns `{ "image_key": "img_xxxxxxxx" }`.

`POST /v1/lark/messages` needs `chat_id` or `reply_to_message_id`, plus `markdown` and/or up to 10 `image_keys`. Optional `mention_user_ids` uses the same native `at` rendering as a `final` callback. When `reply_to_message_id` is set, `reply_in_thread` defaults to `true`. If `LARK_ALLOWED_CHATS` is non-empty, the resolved chat must be on that allowlist. A successful send returns `{ "ok": true, "message_ids": ["om_xxxxxxxx"] }`. `markdown` uses the same `post` / `md` body as callback replies. Each `image_key` stays a separate `msg_type: "image"` message whose `content` is the JSON string `{ "image_key": "<key>" }`.

Read a thread, then download an attached image with the same Bearer token:

```http
GET /v1/lark/threads/omt_xxxxxxxx/messages?limit=100
Authorization: Bearer <BRIDGE_PROACTIVE_TOKEN>
```

```http
GET /v1/lark/messages/om_xxxxxxxx/resources/img_xxxxxxxx?type=image
Authorization: Bearer <BRIDGE_PROACTIVE_TOKEN>
```

`GET /v1/lark/threads/:threadId/messages` lists the thread from oldest to newest. `limit` is a positive integer, defaults to `100`, and is capped at `200`. The bridge pages Lark `GET /open-apis/im/v1/messages` with `container_id_type=thread`, `page_size=50`, and `sort_type=ByCreateTimeAsc` until the page is exhausted or `limit` messages are collected. A successful response looks like:

```json
{
  "ok": true,
  "thread_id": "omt_xxxxxxxx",
  "has_more": false,
  "messages": [
    {
      "message_id": "om_xxxxxxxx",
      "root_id": "om_xxxxxxxx",
      "parent_id": "",
      "thread_id": "omt_xxxxxxxx",
      "chat_id": "oc_xxxxxxxx",
      "msg_type": "post",
      "create_time": "1700000000000",
      "sender_id": "ou_xxxxxxxx",
      "sender_type": "user",
      "text": "Status deploy failed",
      "image_keys": ["img_xxxxxxxx"],
      "file_keys": []
    }
  ]
}
```

`text` is plain text. For `post` messages it includes the title, paragraph text, link text, and mentions, whether the body is `{ "title", "content" }` or wrapped in a locale such as `en_us`. Image messages leave `text` empty and list every `image_key` in `image_keys`. `file` and `media` messages list `file_key` values in `file_keys`. If `LARK_ALLOWED_CHATS` is non-empty and a returned message carries a `chat_id` outside that list, the route returns HTTP 403 `{ "ok": false, "error": "chat_not_allowed" }`.

`GET /v1/lark/messages/:messageId/resources/:fileKey` downloads one message image or file from Lark. `type` defaults to `image` and may also be `file`; any other value returns HTTP 400 `{ "ok": false, "error": "invalid_type" }`. `messageId` and `fileKey` must be single path tokens. The response is the raw bytes with the upstream `Content-Type`, or `application/octet-stream` when Lark omits one. Bodies larger than 20 MB return HTTP 413. Lark errors return JSON `{ "ok": false, "error": "lark_api_failed" }` with the upstream 4xx status, or HTTP 502 when Lark fails with a 5xx.

Inbound webhook `message.text` and fetched `context_messages` use the same `post` extractor. When a message contains images, those fields also append `[image: <image_key>]` so the routine can see screenshots without a second request. The thread-read endpoint keeps `text` and `image_keys` separate.

## Environment variables

| Variable | Purpose | Secret |
|---|---|---|
| `PORT` | Listen port | no |
| `BRIDGE_PUBLIC_URL` | Public HTTPS origin used in callback URLs | no |
| `SQLITE_PATH` | SQLite file path | no |
| `BRIDGE_DATA_DIR` | Directory for `bridge.db` when `SQLITE_PATH` is unset | no |
| `LARK_INGRESS` | `http`, `ws`, or `off` | no |
| `LARK_API_BASE` | Lark Open API origin | no |
| `LARK_APP_ID` | Lark app id | no |
| `LARK_APP_SECRET` | Lark app secret | yes |
| `LARK_VERIFICATION_TOKEN` | HTTP event verification token | yes |
| `LARK_ENCRYPT_KEY` | Optional HTTP encrypt key | yes |
| `LARK_ALLOWED_USERS` | DM allowlist | no |
| `LARK_ALLOWED_CHATS` | Group allowlist | no |
| `LARK_ADMINS` | Admin open ids | no |
| `LARK_REQUIRE_MENTION` | When `true` (default), unmentioned group messages from non-admins are ignored. Set `false` to forward them so Grok Bot can decide whether to reply | no |
| `OFFLINE_REPLY_TEXT` | When set, allowlisted DMs and `@bot` mentions get this fixed reply and Grok Bot is not triggered. Leave empty for normal operation | no |
| `LARK_FETCH_CONTEXT_MESSAGES` | Recent Lark group/thread messages stored for the run and previewed in the trigger payload. Default `20`. `0` disables fetching. Failures fall back to local SQLite history | no |
| `LARK_ACK_REACTION_EMOJI` | Ack reaction `emoji_type` (`OnIt`, `THUMBSUP`, `DONE`, `OK`). `off` or empty disables it. Added only for DMs and `@bot` mentions | no |
| `LOG_LEVEL` | pino level. Use `debug` to print allowlist denial ids | no |
| `GROKBOT_WEBHOOK_URL` | Routine webhook URL | treat as secret |
| `GROKBOT_SENDER_SECRET` | Trigger HMAC secret | yes |
| `GROKBOT_SIGNATURE_HEADER` | Trigger signature header name | no |
| `GROKBOT_CALLBACK_SECRET` | Notify HMAC secret | yes |
| `BRIDGE_TOKEN_KEY` | Capability-token signing key | yes |
| `BRIDGE_PROACTIVE_TOKEN` | Optional Bearer token for `POST /v1/lark/images`, `POST /v1/lark/messages`, `GET /v1/lark/threads/:threadId/messages`, and `GET /v1/lark/messages/:messageId/resources/:fileKey`. Empty disables those routes with HTTP 503 | yes |
| `GROKBOT_WEBHOOK_PREVIEW_BYTES` | Maximum outbound webhook preview size. Default `3500`, kept under Grok Bot's ~4 KB `<webhook_event>` cap. Oldest `context_messages` are dropped first, then `history.turns`, then long `message.text` | no |
| `GROKBOT_MAX_CONTEXT_BYTES` | Maximum stored full-context snapshot size for `GET /v1/runs/:id/context`. Default `65536` | no |
| `GROKBOT_MAX_TRIGGER_BYTES` | Legacy trigger-size knob retained for compatibility. Webhook previews use `GROKBOT_WEBHOOK_PREVIEW_BYTES` | no |
| `NOTIFY_ALIASES` | JSON map of alias → chat id | no |

See [`.env.example`](./.env.example) for placeholders.

## Security

- Grok Bot never receives the Lark App Secret.
- Secrets stay in platform variables. They do not belong in git, TOML, or Compose files.
- `/healthz` exposes configuration booleans only.
- Unconfigured Lark, notify, and proactive routes return 503; the process stays up.
- Proactive Lark send and read routes require `Authorization: Bearer <BRIDGE_PROACTIVE_TOKEN>` and fail closed when that token is unset.
- Logs redact authorization headers and token fields.
- See [`SECURITY.md`](./SECURITY.md).

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm start
```

Tests cover `/healthz`, Lark URL verification and dedup, HMAC signing, capability tokens, SQLite, selective ack reactions, `no_reply` completion, group/thread history fetching, `post` and image text extraction, native outbound `@` mentions, webhook preview budgeting, `GET /v1/runs/:id/context`, proactive Lark image uploads and messages, thread reads, message resource downloads, and a fake Lark ↔ fake Grok Bot callback flow.

## License

[MIT](./LICENSE)
