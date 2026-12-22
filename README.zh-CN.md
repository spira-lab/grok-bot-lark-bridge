# grok-bot-lark-bridge

[English](./README.md) | 简体中文

这是一个轻量、可自托管的桥接服务，把 **Lark** 会话接到 **Grok Bot** 的 webhook 例程。桥接服务持有 Lark 凭证，只转发白名单会话，并接收带签名的异步回调。Grok Bot 不需要 Lark App Secret。

本仓库实现了 [`ARCHITECTURE.md`](./ARCHITECTURE.md) 中的 Phase 1 MVP。

## 概述

Lark 要求尽快确认事件。Grok Bot 的 webhook 触发是异步的：POST 会唤醒一次全新的例程运行，响应里没有答案正文。因此桥接服务会：

1. 通过 HTTP（`POST /lark/events`）或可选的 WebSocket 接收 Lark 事件。
2. 校验、去重，并执行默认拒绝的白名单策略。
3. 立即向 Lark 返回确认，并仅在私聊和 `@bot` 提及上添加可选表情回应。
4. 向 Grok Bot 发送带签名的触发请求，包含精简的 webhook 预览、回调 URL、上下文 URL 和单次运行能力令牌。完整的会话/话题快照保留在桥接服务中。
5. 接收 `progress` / `delta` / `final` / `error` / `no_reply` 回调，并在确实需要回复时把内容发回 Lark。当 webhook 预览被截断时，Grok Bot 还可以用同一能力令牌调用 `GET /v1/runs/:id/context`。
6. 接收带 HMAC 签名的主动通知，目标只能是已登记的别名。
7. 在单次运行的短时回调令牌过期后，仍可通过带 Bearer 认证的主动接口上传图片，并向原会话或话题发送后续消息。同一令牌也可以读取完整 Lark 话题，并下载消息中的图片或文件。

服务是单个 Node 22 进程（TypeScript、Hono、SQLite、pino），打包成一个容器。参考部署平台是 Railway 和 Fly.io。

## 架构

```mermaid
flowchart LR
  Lark["Lark 开放平台"] --> Intake["HTTP /lark/events 或可选 WS"]
  Intake --> Policy["校验、去重、默认拒绝白名单"]
  Policy --> Runs["运行管理 + SQLite 历史"]
  Runs --> Trigger["带签名的 Grok Bot webhook"]
  Trigger --> Routine["全新的 Grok Bot 例程运行"]
  Routine --> Callback["POST /v1/runs/:id/events"]
  Routine --> Context["GET /v1/runs/:id/context"]
  Routine --> Notify["POST /v1/notify"]
  Routine --> Proactive["POST /v1/lark/messages"]
  Routine --> Images["POST /v1/lark/images"]
  Routine --> ThreadRead["GET /v1/lark/threads/:id/messages"]
  Routine --> Resource["GET /v1/lark/messages/:id/resources/:key"]
  Callback --> Reply["在 Lark 中回复"]
  Notify --> Reply
  Proactive --> Reply
  Images --> Reply
```

完整设计、契约和分阶段路线图见 [`ARCHITECTURE.md`](./ARCHITECTURE.md)。

## 功能

- `GET /healthz` 始终返回 HTTP 200，首次部署、尚未配置密钥时也能通过健康检查
- 支持 Lark URL 校验、verification token、可选 encrypt key 签名和 AES 解密
- 用 SQLite 做事件去重和近期会话历史
- 对用户、群聊和管理员执行默认拒绝白名单
- 仅在私聊和 `@bot` 提及时用 Lark 表情回应确认收到消息（默认 `OnIt`）；未提及机器人的群消息不会预先加表情
- 可选拉取 Lark 群聊/话题近期消息（`LARK_FETCH_CONTEXT_MESSAGES`），供 Grok Bot 判断是否需要回复
- 将 webhook 预览控制在 `GROKBOT_WEBHOOK_PREVIEW_BYTES` 以内，并把 `callback` 序列化在 `history` 和 `context_messages` 之前
- 当 `context_truncated` 为 true 时，可通过 `GET /v1/runs/:id/context` 读取完整运行快照
- 支持静默 `no_reply` 回调：结束本次运行，且不向 Lark 发送任何消息
- Grok Bot 触发请求使用 Stripe 风格签名（`t=<unix_sec>,v1=<hex_hmac>`）
- 单次运行能力令牌，校验使用恒定时间比较
- `POST /v1/notify` 支持 HMAC、时间戳偏移检查、nonce 防重放和别名查找
- 通过认证的 `POST /v1/lark/images` 与 `POST /v1/lark/messages`，可在回调令牌过期后继续发送后续结果、话题回复和截图
- 出站 Markdown（回调 `final` / `error`、notify，以及 `POST /v1/lark/messages`）使用带 `md` 标签的 Lark `post`，聊天气泡里会渲染加粗、代码、链接和列表
- 回调 `final` 事件和 `POST /v1/lark/messages` 可附带可选的 `mention_user_ids`，在消息前插入原生 Lark `at` 标签，从而真正 `@` 到对应成员
- 通过认证的 `GET /v1/lark/threads/:threadId/messages` 与 `GET /v1/lark/messages/:messageId/resources/:fileKey`，可读取完整话题（含 `post` 与图片消息）并下载消息附件
- 触发载荷包含 `chat_id`、`message_id`，以及存在时的 `root_id`，便于后续例程定位同一会话或话题
- pino 结构化日志，并脱敏密钥字段
- 未配置的业务路由失败关闭，但进程不会因此退出
- 提供 Dockerfile、Railway 配置、Fly.io 配置和 GitHub Actions CI

## 在 Railway 上部署

1. 用本仓库创建 Railway 项目。Railway 会构建根目录的 `Dockerfile`。
2. 挂载一块路径为 `/data` 的 **volume**。容器入口脚本会修正 volume 权限，然后降权到非特权用户 `bridge`，因此不需要手动设置 `RAILWAY_RUN_UID=0`。
3. 设置变量（密钥请密封保存）：

   | 变量 | 示例 |
   |---|---|
   | `BRIDGE_DATA_DIR` | `/data` |
   | `BRIDGE_PUBLIC_URL` | `https://<your-app-domain>` |
   | `LARK_INGRESS` | `http` |
   | `LARK_APP_ID` | Lark app id |
   | `LARK_APP_SECRET` | Lark app secret |
   | `LARK_VERIFICATION_TOKEN` | Lark verification token |
   | `LARK_ENCRYPT_KEY` | 可选 encrypt key |
   | `LARK_ALLOWED_USERS` | 逗号分隔的 open id |
   | `LARK_ALLOWED_CHATS` | 逗号分隔的 chat id |
   | `GROKBOT_WEBHOOK_URL` | 例程 webhook URL |
   | `GROKBOT_SENDER_SECRET` | 例程 sender secret |
   | `GROKBOT_CALLBACK_SECRET` | 通知 HMAC 密钥 |
   | `NOTIFY_ALIASES` | JSON 别名映射 |

4. 打开 **public networking**，把生成的 HTTPS 域名写入 `BRIDGE_PUBLIC_URL`。
5. 关闭应用休眠，并只运行 1 个副本。
6. 验证：

   ```bash
   curl -fsS https://<your-app-domain>/healthz
   ```

   即使还没填 Lark 或 Grok Bot 密钥，健康的首次部署也会返回 HTTP 200。配好这些变量后，`configured.lark` 和 `configured.grokbot` 会变为 `true`。

根目录 [`railway.toml`](./railway.toml) 记录了 Dockerfile 构建、`/healthz` 健康检查和重启策略。Railway Config as Code 已对新服务弃用；如果平台忽略该文件，请在控制台设置相同值，或应用 [`.railway/railway.ts`](./.railway/railway.ts)。说明见 [`deploy/railway/README.md`](./deploy/railway/README.md)。

## 在 Fly.io 上部署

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

[`deploy/fly/fly.toml`](./deploy/fly/fly.toml) 使用 `shared-cpu-1x`、256 MB 内存、`/data` volume 和 `/healthz` 检查。请只保留一台 Machine。

## 本地 Docker 快速开始

```bash
cp .env.example .env
# 编辑 .env，填入本地占位值或真实密钥
docker compose up --build
curl -fsS http://127.0.0.1:8080/healthz
```

不用 Docker 时：

```bash
pnpm install
cp .env.example .env
pnpm dev
```

当 `/data` 可写时，SQLite 默认使用 `/data/bridge.db`，否则回退到 `./data/bridge.db`。

## 连接 Lark 与 Grok Bot

### Lark 开放平台

1. 创建企业自建应用，并启用机器人能力。
2. 开通私聊和群聊所需的收发消息权限，以及添加消息表情回应的权限。若要接收群内全部消息并拉取近期群历史，还需开通 `im:message.group_msg`（读取机器人所在群的全部消息）。未开通该权限时，请保持 `LARK_REQUIRE_MENTION=true`，仅依赖 `@bot` 提及。
3. 在 Railway / Fly.io 上选择 **HTTP 事件订阅**。
4. 把请求地址设为 `https://<your-app-domain>/lark/events`。
5. 把 verification token（如果启用了加密，再加上 encrypt key）写入桥接服务变量。
6. 订阅 `im.message.receive_v1`。
7. 把机器人拉进测试会话，再把对应的用户或群 id 写入 `LARK_ALLOWED_USERS` 或 `LARK_ALLOWED_CHATS`。未列入白名单的会话会被拒绝。
8. 如果机器人只应在被 `@` 时唤醒，保持 `LARK_REQUIRE_MENTION=true`。若希望 Grok Bot 阅读未提及机器人的群消息、结合近期群聊/话题上下文，并在无关同事闲聊时用 `no_reply` 保持安静，请设置 `LARK_REQUIRE_MENTION=false`。
9. 如果还不知道发送者的 `open_id`，把 `LOG_LEVEL` 设为 `debug`，给机器人发一条私聊，然后在日志里查找 `allowlist denial identifiers`。info 级别日志仍会脱敏，不会输出这些 id。

`LARK_INGRESS=ws` 会按配置启用 WebSocket 适配器，适合 NAT 或本地环境。Railway 和 Fly.io 上的生产部署应使用 HTTP。

### Grok Bot webhook 例程

1. 创建一个 webhook 触发的例程（`{ "type": "webhook" }`）。
2. 配置 Stripe 风格 HMAC 校验，sender secret 与 `GROKBOT_SENDER_SECRET` 相同，请求头为 `X-Bridge-Signature`（或 `GROKBOT_SIGNATURE_HEADER`）。
3. 给例程一句说明：`Handle Lark bridge events as described in the payload.`
4. 如果例程要调用 `/v1/notify`，把 `GROKBOT_CALLBACK_SECRET` 存为例程密钥。
5. 把例程 webhook URL 写入 `GROKBOT_WEBHOOK_URL`。

触发载荷是自描述的。例程读取 `webhook_event`，结合 `history` 和 `context_messages` 回答最新的 `message`，再向 `callback.url` 发送事件，并带上 `Authorization: Bearer <callback.token>`。路由字段包含 `chat_id`、`message_id`、`thread_id`，以及入站消息属于话题时的 `root_id`。群聊载荷还会包含 `mentioned_bot` 和 `chat_type`。

Grok Bot 会把传入的 `<webhook_event>` 截断到大约 4 KB。因此桥接服务会把 `callback` 放在路由字段之后、以及 `message`、`history`、`context_messages` 之前，确保 `callback.token` 靠近 JSON 开头。对外 webhook 是一份预览，大小受 `GROKBOT_WEBHOOK_PREVIEW_BYTES` 限制（默认 `3500`）。只要 `message`、`history.turns` 或 `context_messages` 有任何省略或裁剪，载荷就会设置 `context_truncated: true`。例程随后可以拉取完整快照：

```http
GET /v1/runs/<run_id>/context
Authorization: Bearer lbcap.v1....
```

该接口与 `POST /v1/runs/:id/events` 使用同一单次运行能力令牌，并返回未截断的 `message`、`context_messages` 和 `history`。如果最新消息只是无关的同事闲聊，请发送 `no_reply`，不要发送 `final`。

回复回调示例：

```http
POST /v1/runs/<run_id>/events
Authorization: Bearer lbcap.v1....
Content-Type: application/json

{ "type": "final", "seq": 1, "markdown": "Here is the summary." }
```

`final` 和 `error` 回复以 Lark 富文本帖子（`msg_type: "post"`）发送，Markdown 会在普通聊天气泡里渲染。`content` 是 JSON 字符串，包含标题为空的 `zh_cn` 和 `en_us`。每种语言只有一个段落：`[{ "tag": "md", "text": "<markdown>" }]`。入站消息属于话题时，`reply_in_thread` 为 true。超过 3500 个字符的 Markdown 会拆成多条消息。`error` 回调使用同一帖子结构，正文为 `Grok Bot error: <message>`。`POST /v1/notify` 也使用同一帖子正文。

若要触发真正的 Lark `@` 通知，可在 `final` 回调中附带可选的 `mention_user_ids`：

```http
POST /v1/runs/<run_id>/events
Authorization: Bearer lbcap.v1....
Content-Type: application/json

{ "type": "final", "seq": 1, "markdown": "Please confirm this summary.", "mention_user_ids": ["ou_xxxxxxxx"] }
```

`mention_user_ids` 是 Lark `open_id` 数组（`ou_...`）。仅在需要 `@` 全员时传入 `"all"`。空字符串会被忽略，重复 id 会去重，最多接受 20 个不重复 id。列表非空时，第一条出站分片会在 Markdown 段落前插入原生 `at` 段落（多个 `{ "tag": "at", "user_id": "ou_..." }` 之间用空格分隔）。后续分片仍只包含 Markdown，避免重复通知。省略该字段或传入空列表时，仍使用原来的纯 `md` 帖子正文。

静默回调示例：

```http
POST /v1/runs/<run_id>/events
Authorization: Bearer lbcap.v1....
Content-Type: application/json

{ "type": "no_reply", "seq": 1, "reason": "unrelated teammate chatter" }
```

通知示例：

```http
POST /v1/notify
X-Bridge-Timestamp: 1766300000
X-Bridge-Nonce: 7f3c2a
X-Bridge-Signature: v1=<hex hmac of timestamp.nonce.body>
Content-Type: application/json

{ "alias": "ops-digest", "markdown": "Nightly report" }
```

### 回调令牌过期后的异步后续消息

设置 `BRIDGE_PROACTIVE_TOKEN` 后，才会启用下面这些主动 Lark 路由。请把同一值存为例程密钥。该变量为空时，这些路由返回 HTTP 503。调用时带上 `Authorization: Bearer <BRIDGE_PROACTIVE_TOKEN>`。缺少令牌或令牌无效时返回 HTTP 401。

先上传截图，再回复到原话题：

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

`POST /v1/lark/images` 也接受原始 `image/png`、`image/jpeg`、`image/webp` 或 `image/gif` 请求体，并可通过可选的 `?filename=` 查询参数指定文件名。超过 10 MB 的图片返回 HTTP 413。上传成功时返回 `{ "image_key": "img_xxxxxxxx" }`。

`POST /v1/lark/messages` 需要提供 `chat_id` 或 `reply_to_message_id`，以及 `markdown` 和/或最多 10 个 `image_keys`。可选的 `mention_user_ids` 与 `final` 回调使用相同的原生 `at` 渲染。设置了 `reply_to_message_id` 时，`reply_in_thread` 默认为 `true`。若 `LARK_ALLOWED_CHATS` 非空，解析出的会话必须在该白名单中。发送成功时返回 `{ "ok": true, "message_ids": ["om_xxxxxxxx"] }`。`markdown` 使用与回调回复相同的 `post` / `md` 正文。每个 `image_key` 仍是单独的 `msg_type: "image"` 消息，其 `content` 为 JSON 字符串 `{ "image_key": "<key>" }`。

用同一个 Bearer 令牌读取话题，再下载其中的图片：

```http
GET /v1/lark/threads/omt_xxxxxxxx/messages?limit=100
Authorization: Bearer <BRIDGE_PROACTIVE_TOKEN>
```

```http
GET /v1/lark/messages/om_xxxxxxxx/resources/img_xxxxxxxx?type=image
Authorization: Bearer <BRIDGE_PROACTIVE_TOKEN>
```

`GET /v1/lark/threads/:threadId/messages` 按从旧到新列出话题消息。`limit` 是正整数，默认 `100`，最大 `200`。桥接服务会分页调用 Lark `GET /open-apis/im/v1/messages`，参数为 `container_id_type=thread`、`page_size=50`、`sort_type=ByCreateTimeAsc`，直到没有更多分页或已收集到 `limit` 条消息。成功时响应形如：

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

`text` 是纯文本。`post` 消息会提取标题、段落文字、链接文字和提及，无论正文是 `{ "title", "content" }` 还是包在 `en_us` 这类语言字段里。图片消息的 `text` 为空，所有 `image_key` 放在 `image_keys`。`file` 和 `media` 消息的 `file_key` 放在 `file_keys`。若 `LARK_ALLOWED_CHATS` 非空，且返回消息带有白名单之外的 `chat_id`，接口返回 HTTP 403 `{ "ok": false, "error": "chat_not_allowed" }`。

`GET /v1/lark/messages/:messageId/resources/:fileKey` 从 Lark 下载一条消息的图片或文件。`type` 默认 `image`，也可以是 `file`；其他值返回 HTTP 400 `{ "ok": false, "error": "invalid_type" }`。`messageId` 和 `fileKey` 必须是单一路径片段。响应是原始字节，并带上上游的 `Content-Type`；Lark 未提供时回退为 `application/octet-stream`。超过 20 MB 返回 HTTP 413。Lark 返回 4xx 时，接口返回 JSON `{ "ok": false, "error": "lark_api_failed" }` 及对应状态码；Lark 返回 5xx 时，本接口返回 HTTP 502。

入站 webhook 的 `message.text` 和拉取到的 `context_messages` 使用同一套 `post` 提取逻辑。消息含图片时，这些字段还会追加 `[image: <image_key>]`，例程无需再请求一次就能知道有截图。话题读取接口则把 `text` 和 `image_keys` 分开返回。

## 环境变量

| 变量 | 用途 | 是否密钥 |
|---|---|---|
| `PORT` | 监听端口 | 否 |
| `BRIDGE_PUBLIC_URL` | 用于生成回调 URL 的公网 HTTPS 源 | 否 |
| `SQLITE_PATH` | SQLite 文件路径 | 否 |
| `BRIDGE_DATA_DIR` | 未设置 `SQLITE_PATH` 时存放 `bridge.db` 的目录 | 否 |
| `LARK_INGRESS` | `http`、`ws` 或 `off` | 否 |
| `LARK_API_BASE` | Lark Open API 源 | 否 |
| `LARK_APP_ID` | Lark app id | 否 |
| `LARK_APP_SECRET` | Lark app secret | 是 |
| `LARK_VERIFICATION_TOKEN` | HTTP 事件校验 token | 是 |
| `LARK_ENCRYPT_KEY` | 可选 HTTP encrypt key | 是 |
| `LARK_ALLOWED_USERS` | 私聊白名单 | 否 |
| `LARK_ALLOWED_CHATS` | 群聊白名单 | 否 |
| `LARK_ADMINS` | 管理员 open id | 否 |
| `LARK_REQUIRE_MENTION` | 为 `true`（默认）时，非管理员未提及机器人的群消息会被忽略。设为 `false` 后会转发这些消息，由 Grok Bot 决定是否回复 | 否 |
| `OFFLINE_REPLY_TEXT` | 设置后，白名单内的私聊和 `@bot` 消息会收到这条固定回复，且不会触发 Grok Bot。正常运行时留空 | 否 |
| `LARK_FETCH_CONTEXT_MESSAGES` | 为本次运行保存、并在触发预览中展示的近期 Lark 群聊/话题消息条数。默认 `20`。`0` 表示关闭拉取。失败时回退到本地 SQLite 历史 | 否 |
| `LARK_ACK_REACTION_EMOJI` | 确认表情的 `emoji_type`（`OnIt`、`THUMBSUP`、`DONE`、`OK`）。设为 `off` 或留空可关闭。仅用于私聊和 `@bot` 提及 | 否 |
| `LOG_LEVEL` | pino 日志级别。设为 `debug` 可打印白名单拒绝时的 id | 否 |
| `GROKBOT_WEBHOOK_URL` | 例程 webhook URL | 按密钥对待 |
| `GROKBOT_SENDER_SECRET` | 触发请求 HMAC 密钥 | 是 |
| `GROKBOT_SIGNATURE_HEADER` | 触发签名请求头名称 | 否 |
| `GROKBOT_CALLBACK_SECRET` | 通知 HMAC 密钥 | 是 |
| `BRIDGE_TOKEN_KEY` | 能力令牌签名密钥 | 是 |
| `BRIDGE_PROACTIVE_TOKEN` | `POST /v1/lark/images`、`POST /v1/lark/messages`、`GET /v1/lark/threads/:threadId/messages` 与 `GET /v1/lark/messages/:messageId/resources/:fileKey` 的可选 Bearer 令牌。留空时这些路由返回 HTTP 503 | 是 |
| `GROKBOT_WEBHOOK_PREVIEW_BYTES` | 对外 webhook 预览的最大字节数。默认 `3500`，低于 Grok Bot 约 4 KB 的 `<webhook_event>` 上限。超出时会先丢弃最旧的 `context_messages`，再裁剪 `history.turns`，必要时再截断较长的 `message.text` | 否 |
| `GROKBOT_MAX_CONTEXT_BYTES` | `GET /v1/runs/:id/context` 所保存完整上下文快照的最大字节数。默认 `65536` | 否 |
| `GROKBOT_MAX_TRIGGER_BYTES` | 为兼容保留的旧触发大小参数。webhook 预览实际使用 `GROKBOT_WEBHOOK_PREVIEW_BYTES` | 否 |
| `NOTIFY_ALIASES` | 别名到 chat id 的 JSON 映射 | 否 |

占位示例见 [`.env.example`](./.env.example)。

## 安全

- Grok Bot 不会拿到 Lark App Secret。
- 密钥只放在平台变量里，不要写进 git、TOML 或 Compose 文件。
- `/healthz` 只暴露是否已配置，不返回密钥。
- 未配置的 Lark、notify 和主动消息路由返回 503，进程继续运行。
- 主动 Lark 的发送和读取路由要求 `Authorization: Bearer <BRIDGE_PROACTIVE_TOKEN>`，未设置该令牌时失败关闭。
- 日志会脱敏 Authorization 头和 token 字段。
- 详见 [`SECURITY.md`](./SECURITY.md)。

## 开发

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm start
```

测试覆盖 `/healthz`、Lark URL 校验与去重、HMAC 签名、能力令牌、SQLite、按场景添加确认表情、`no_reply` 完成运行、群聊/话题历史拉取、`post` 与图片文本提取、出站原生 `@` 提及、webhook 预览大小预算、`GET /v1/runs/:id/context`、主动 Lark 图片上传与消息发送、话题读取、消息资源下载，以及假 Lark 与假 Grok Bot 的回调闭环。

## 许可证

[MIT](./LICENSE)
