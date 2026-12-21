# grok-bot-lark-bridge: Architecture

Status: design proposal (v0.2, 2026-12-21). Design only; nothing in this document has been implemented.
Audience: maintainers of `spira-lab/grok-bot-lark-bridge` and the project owner deciding scope. The
document is written for the public repository; it contains no tenant-specific identifiers, and every
URL, id, and credential shown is a placeholder.

**Changes in v0.2.**

- The Grok Bot side is no longer an assumption. Grok Bot webhook-triggered routines, Stripe-style HMAC
  signing, the asynchronous (no reply body) trigger semantics, and the fresh-context-per-run behavior
  are now verified facts. §6 is rewritten from "assumptions to confirm" into the verified contract, and
  the connector collapses to a single primary path: **signed webhook trigger + signed async callback**.
  The `sync` strategy is dropped (it cannot apply to webhook triggers); `poll` survives only as a note.
- Session continuity is decided: each routine run starts fresh, so the bridge keeps per-scope history
  in SQLite and injects compact recent context into every trigger (§2.5), with an explicit retention
  policy.
- **Railway and Fly.io** are promoted to the primary, lightweight, low-cost reference deployments
  (one Node 22 + TypeScript + Hono + SQLite container with a persistent volume and a built-in public
  HTTPS domain; roughly $2–5/month, approximate). A new §4.9 gives the key settings for each. The
  options matrix, repo layout (`deploy/railway/`, `deploy/fly/`), open decisions, and roadmap are
  updated to match.
- Public-repo hygiene pass: hosting text no longer references specific workstation hardware; all
  identifiers remain placeholders.

---

## 1. Summary and recommendation

**Recommendation.** Build the bridge as a **single, self-contained TypeScript service** ("the bridge")
that:

1. receives Lark events through **either** Lark's WebSocket long connection **or** the HTTP
   event-subscription webhook (selectable by configuration, same code path after intake);
2. acknowledges every Lark event immediately, then runs the work asynchronously;
3. forwards allowlisted Lark conversations to Grok Bot by **POSTing a signed JSON payload to a
   webhook-triggered routine**, which wakes a fresh routine run within seconds (zero idle cost) and
   receives the payload in `<webhook_event>`;
4. exposes a small **public HTTPS API** that the routine calls back into (run events, proactive
   notifications, attachment fetch), authenticated with **per-run capability tokens** carried in the
   trigger payload and an HMAC key for proactive posts, so that Grok Bot never holds any Lark
   credential, raw chat id, or raw user id;
5. keeps conversation continuity itself: because every routine run starts without shared history, the
   bridge stores per-scope history in SQLite and injects compact recent context into each trigger;
6. renders replies as Lark messages or streaming CardKit cards, per chat, topic thread, or
   document-comment thread;
7. ships as a **single container image** whose reference deployments are **Railway** and **Fly.io**:
   Dockerfile build, a persistent volume for the SQLite file, platform secrets for credentials, and the
   platform's built-in public HTTPS domain, which serves both Lark HTTP event webhooks and Grok Bot
   callbacks from one minimal instance. The HTTP layer (Hono) stays runtime-portable so a serverless
   adapter can be added later without touching the domain logic.

Keep the repository **fully separate from `spira-lark-bot`**. Borrow its MIT-licensed Lark transport
patterns (WebSocket client, HTTP retry classification, CardKit streaming, callback signing) by copying
and attributing, and revisit a shared package only once two consumers exist.

**Confidence: high** for the shape (bridge service, webhook trigger + async callback, capability
tokens, bridge-side history, separate repo): the Grok Bot contract is verified. **Medium-high** for the
hosting default (Railway or Fly.io first, any container host second, serverless adapter later); the
remaining uncertainty is operational preference, not feasibility.

**What would change the answer.**

| If this turns out to be true | Then |
|---|---|
| The organization standardizes on AWS with infrastructure-as-code and an on-call owner | Flip the reference deployment to the serverless adapter (Option A) and keep the container as the local-development and PaaS target. |
| The only consumer is one or two internal groups and the Claude bot already lives in those groups | Delegation from `spira-lark-bot` through this bridge's internal API (Option D-lite) may be enough for a first iteration; a dedicated Lark app remains the recommended end state. |
| Grok Bot adds **custom MCP servers** or HTTP connectors with per-connector secrets | Expose the reply/notify surface as MCP tools in Phase 3 so routines can post to Lark directly through scoped tokens; the REST callback remains the baseline. |
| Grok Bot adds server-side conversation continuity for webhook runs | Store the returned handle per scope and shrink the injected history to a short reminder; the SQLite history stays as the fallback and for the bridge's own rendering. |
| Measured webhook payload limits are small (low tens of KB) | Tighten the history budget and move attachments and long quoted context fully behind signed bridge URLs (already the design; the budget just gets smaller). |

---

## 2. Core use cases and bidirectional flow

### 2.1 Use cases

| # | Use case | Direction | Reply mode |
|---|---|---|---|
| U1 | Member DMs the Grok bot in Lark and gets an answer | Lark -> Grok Bot -> Lark | async; progress card then final |
| U2 | Member @mentions the bot in an allowlisted group; follow-ups in the same group keep context | Lark -> Grok Bot -> Lark | async |
| U3 | Same as U2 inside a topic (thread); each topic is its own conversation | Lark -> Grok Bot -> Lark | async, reply in thread |
| U4 | Member mentions the bot in a cloud-document comment; reply lands in that comment thread | Lark -> Grok Bot -> Lark | async, text only |
| U5 | Member attaches an image or file; Grok Bot can read it | Lark -> Grok Bot | bridge-hosted signed download URL |
| U6 | A Grok Bot routine (scheduled or event-triggered) posts a report into a pre-registered Lark destination | Grok Bot -> Lark | proactive, no inbound message |
| U7 | A user presses a card button (stop, retry, "continue") | Lark -> bridge (-> Grok Bot) | card action callback |
| U8 | Admin allows a group/user, inspects status, rotates nothing from chat | Lark -> bridge | in-chat admin commands or config file |

Non-goals for v1: multi-tenant SaaS hosting, Lark marketplace listing, voice/meeting features,
Grok Bot driving arbitrary Lark APIs (calendar, drive) through this bridge.

### 2.2 Lark -> Grok Bot (request path)

1. **Intake.** Event arrives over WebSocket (frame ack) or HTTP (200 within about 3 seconds).
   Intake verifies authenticity (HTTP: signature header and optional AES decryption; WS: implicit via
   the app-credential handshake), parses the envelope, and hands the event to the acceptor.
2. **Accept (awaited, must finish well inside the ack window).** Dedup on `event_id`/`message_id`;
   drop stale events (older than a configurable window, default 30 min, which are reconnect backlog);
   normalize (text, mentions, attachments, chat type, topic `thread_id`); evaluate access policy
   (allowlists, mention required, ignore `@all`, ignore messages from bots including itself);
   evaluate **egress policy** (is this chat permitted to send content to Grok Bot at all).
   Accepted events are acked. Rejected events are also acked (never let Lark redeliver a rejection);
   silently in most cases, with a one-line hint when an unallowlisted group @mentions the bot.
3. **Process (not awaited).** Resolve the conversation **scope**; append the user turn to the scope's
   history; create a **run** (`run_id` = ULID, state `queued`); if a run is already active for this
   scope, queue the message behind it (one active run per scope). Post a lightweight acknowledgement
   (reaction or progress card). Build the trigger payload (message, compact recent history, callback
   URL, per-run capability token); sign it Stripe-style; POST it to the routine's webhook URL. Any 2xx
   means "a routine run will start"; there is no reply body to wait for.
4. **Reply events** arrive from the routine via the callback API, update the progress card
   (throttled), then finalize: final answer as streaming card, or as chunked markdown/text if cards
   fail, posted as a reply to the originating message (in-thread for topics). The assistant turn is
   appended to the scope's history.

### 2.3 Grok Bot -> Lark (reply and proactive paths)

- **Run-scoped replies.** The routine calls `POST /v1/runs/{run_id}/events` with the per-run token it
  found in `<webhook_event>`. Event types: `progress`, `delta`, `final`, `error`, `ask` (question
  needing a human answer, which keeps the run open and the scope mapped). The token encodes `run_id`,
  scope, attempt, expiry, and policy fingerprint, so a token leaked from one run cannot post anywhere
  else or after the run closes.
- **Proactive notifications (U6).** A routine calls `POST /v1/notify` signed with a shared HMAC key
  stored as a secret on the Grok Bot side. The body names a **destination alias** (for example
  `ops-digest`) that an admin registered to a chat or topic. Grok Bot never sees raw `chat_id`s and
  can only post to registered aliases. A notification may open a new scope (so people can reply to the
  report and continue with Grok Bot).
- **Attachments outbound.** The routine includes attachments by URL or inline base64 (size-capped);
  the bridge uploads to Lark (`im/v1/images` or `im/v1/files`) and sends them after the text.

### 2.4 Async by construction: one connector path

Lark requires a fast ack, Grok Bot webhook triggers are purely asynchronous (the trigger request
returns no answer body; a fresh routine run wakes and works on its own clock), and runs may take
seconds to minutes. The bridge is therefore **async by construction**: the Lark event is acknowledged
before Grok Bot is even called, and the answer always arrives through the callback API.

| Strategy | How the bridge learns the answer | Status |
|---|---|---|
| `webhook-callback` (the connector) | Bridge POSTs a signed trigger to the routine webhook URL; the routine POSTs `ReplyEvent`s to the callback URL carried in the trigger | **primary and only path in v1**; verified against the Grok Bot webhook routine contract (§6) |
| `sync` | Trigger HTTP response body contains the answer | **not applicable**: webhook triggers return no reply body. Removed from the design; not implemented. |
| `poll` | Trigger returns a job id; connector polls a status endpoint | **note only**: no status endpoint is part of the webhook contract. Would only matter if a future Grok Bot API exposed run status; the `ReplyEvent` interface would absorb it without renderer changes. |

The connector produces a single internal `AsyncIterable<ReplyEvent>` fed by the callback route, so
rendering and session code depend on the event stream, not on transport details.

### 2.5 Thread and session mapping

Scope key (stable string, owner of the stored history):

| Lark context | Scope key | Reply target |
|---|---|---|
| DM | `im:{chat_id}` | reply to message |
| Group (no topics) | `im:{chat_id}` | reply to message |
| Topic group / thread | `im:{chat_id}:{thread_id}` | reply in thread |
| Doc comment | `doc:{file_token}:{comment_id}` | comment reply |
| Proactive alias | `alias:{alias}` -> resolves to one of the above | send to chat (or thread) |

Notes learned from `spira-lark-bot`: Lark sometimes omits `thread_id` from topic-group events
(notably the first message of a topic) and from card-action carriers, so the bridge must fetch the
message (`im/v1/messages/{id}`) to recover it before choosing scope and reply target.

**Session continuity: bridge-side history injection (decided).** Every webhook routine run starts
fresh, with no shared chat history on the Grok Bot side (§6, G5). The bridge therefore owns
continuity:

- The `scopes` and `turns` tables in SQLite hold, per scope, the ordered user and assistant turns
  (text only; attachments are referenced by id, never stored inline).
- Each trigger carries a **compact recent context**: the last N turns (default 12) trimmed to a
  character budget (default 6,000 characters, oldest turns dropped first, each turn clipped with an
  ellipsis marker), plus a one-line scope summary (chat kind, whether in a topic, whether a `final`
  from a prior run exists). Attachments from earlier turns are referenced by their signed URLs only
  while those URLs are still valid.
- The routine is told, in the payload itself, that `history` is the context it lacks and that it
  should answer the latest `message` (§4.5.2). Nothing else is required of the routine author.

**Retention policy.** History is personal data and is stored only to make the bot coherent:

- Default retention: **30 days** per turn, or the last **200 turns** per scope, whichever is smaller;
  a nightly sweeper deletes beyond either bound. Both knobs are configuration (`history.retention_days`,
  `history.max_turns`).
- `/new` (or a card button) marks a scope boundary: later triggers include turns only from after the
  boundary; `/forget` deletes the scope's history immediately. Removing the bot from a chat deletes
  that chat's scopes and history.
- `history.store = off` disables storage entirely (every message becomes a fresh prompt; weakest
  behavior, but available for chats under strict egress rules).
- Stored text is encrypted at rest with a store key when `STORE_ENCRYPTION_KEY` is set (§4.6);
  otherwise the volume's platform-level protection is the only layer, which the deployment docs say
  plainly.

Per-scope concurrency is one active run; messages that arrive mid-run are queued and, optionally,
batched into the next turn.

### 2.6 Permissions and allowlists

Default-deny, configured outside git (config file mounted at runtime or the bridge's own store):

- `access.admins[]` (open_ids): manage allowlists in chat; may use the bot anywhere.
- `access.allowed_users[]`: may DM the bot.
- `access.allowed_chats[]`: groups where any member may @mention the bot; per-chat
  `require_mention` override (default true). `@all` is ignored.
- `access.doc_comments`: `off` | `mention_by_allowed_user` | `mention_by_anyone`.
- `egress.mode`: `allowlist_only` (default) means only allowlisted chats are ever forwarded to Grok
  Bot. `egress.pseudonymize_users` (default true) replaces open_ids with salted hashes in trigger
  payloads; display names are sent only when `egress.send_display_names` is true.
  `egress.attachments` (default `off`) gates U5. `egress.history` (default `on`) gates whether
  recent context is injected for a chat; when `off`, only the current message is sent.
- Bots (`sender_type != user`) and the bridge's own messages are never processed, which prevents
  bot-to-bot loops when the Claude bot and the Grok bot share a group.

---

## 3. Options comparison

### 3.1 Matrix

Scales: latency = added end-to-end delay beyond Grok Bot's own thinking time; ops = effort to run
reliably; cost = monthly infrastructure at internal-team volumes (approximate); secret boundary =
where the Lark App Secret lives and what Grok Bot receives; OSS fit = how easily an outside team can
adopt it.

| Option | Pattern | Latency | Ops complexity | Cost | Security / secret boundary | Public-OSS fit | Verdict |
|---|---|---|---|---|---|---|---|
| **A** Serverless webhook bridge (Lambda + API Gateway, or Cloudflare Workers + Queues/Durable Objects) | Lark HTTP event subscription -> function acks -> queue -> worker triggers the routine webhook -> callback function -> Lark reply | low-medium (cold starts 0.2–1 s; ack-first keeps Lark happy) | medium: 5–8 cloud resources, IaC required, scheduled watchdog for lost callbacks, distributed card-update ordering | very low (near zero at idle) | good: secrets in cloud secret manager; Grok Bot gets per-run tokens only | medium: adopters need the same cloud + IaC; local dev needs emulators; WS ingress impossible | **later** target (Phase 3 adapter); natural for AWS-centric teams |
| **B** Persistent Lark WebSocket daemon on a workstation or small VM | Like `spira-lark-bot`; daemon forwards to Grok Bot | low | medium-high on a workstation (power, network, updates); low if containerized on a host | low (host already exists) or ~$5–15/mo for a small VM | Lark secret on the host; **Grok Bot callbacks still need a public URL** (tunnel) | medium: easy to start, hard to run unattended | viable **as the WS ingress mode of the service**, not as the whole design |
| **B'** Single long-running container on a lightweight PaaS: **Railway** or **Fly.io** (also Cloud Run / any VM) | One Node process: Lark intake (WS or HTTP), run manager, webhook connector, callback API, card renderer, SQLite on a persistent volume | low | **low**: one Dockerfile, one config file, platform secrets, built-in HTTPS domain, single instance; deploy from the CLI in minutes | **very low (~$2–5/mo, approximate)**: smallest always-on machine + ~1 GB volume | secrets as platform secrets; Grok Bot gets per-run tokens and aliases only; public ingress is one TLS endpoint provided by the platform | **high**: `fly launch` / Railway deploy from the repo, or `docker run` anywhere; same binary for local dev | **recommended reference deployment** |
| **C** MCP / tool integration (Grok Bot calls Lark via MCP tools; or bridge exposes MCP) | Grok Bot routine, when triggered, uses `lark.reply`, `lark.read_thread`, `lark.notify` tools | low for replies; Lark -> Grok still needs the webhook trigger | medium: depends on Grok Bot connector support | low | excellent if tokens are scoped (bridge holds Lark secret, Grok Bot holds capability token); **poor** if Grok Bot is given Lark's official OpenAPI MCP server with the App Secret | medium: valuable add-on, not standalone | **complement in Phase 3**, not a standalone option |
| **D** Extend `spira-lark-bot` with a generic HMAC webhook agent adapter | Add `agentKind: webhook` and route a profile's chats to Grok Bot | low | inherits a workstation daemon with no public ingress; adds cloud concerns to a local coding-agent tool | ~0 | Lark secret stays on the workstation; callbacks need a tunnel; profile model is single-owner | poor: mixes two products; `spira-lark-bot` adopters do not want a Grok Bot relay and vice versa | **no** for the repo boundary; **yes** for borrowing code and, later, for delegation through the bridge's API |
| **E1** Queue-based relay (Lark -> queue -> worker) as an explicit topology | Decouples intake from processing with SQS/PubSub/Redis streams | low | medium | low | same as A/B' | medium | **absorbed**: the run manager has an internal queue; an external queue is an optional store backend |
| **E2** Managed iPaaS / low-code (Zapier, Make, n8n) | HTTP hop chain configured in a UI | medium | low to start, brittle at scale | $20–100/mo | third party sees message content and holds Lark secret | poor as a repo deliverable | **no**, except n8n self-hosted as a throwaway prototype |
| **E3** Grok Bot polls Lark directly (scheduled routine reads messages via Lark API) | No bridge code at all | high (poll interval) | low | low | **bad**: Grok Bot holds Lark App Secret; broad read scope | n/a | **no** |

### 3.2 Discussion

**A. Serverless webhook bridge (the prior study's c1).** It is a legitimate design, and now that the
Grok Bot trigger is known to be a plain signed HTTP POST with asynchronous callbacks, it maps cleanly
onto functions. It still loses to B' as the *default* for three reasons. First, the features that
matter for conversation quality (progress cards, topics, attachments, proactive routines) turn "thin
Lambda" into a distributed state machine: card updates arrive as independent invocations and must be
ordered with a sequence stored in DynamoDB; the 10-minute CardKit streaming window and 30k-character
element limit force card rollover with persisted cursors; lost callbacks need a scheduler to time
runs out; local development needs emulators. Second, serverless cannot hold Lark's WebSocket long
connection, which is the ingress mode that needs no public URL for the Lark side and is the easiest
to set up. Third, the cost advantage has evaporated: a single always-on container on Railway or
Fly.io is already in the $2–5/month range (approximate), so "near zero at idle" buys little. The
design keeps the door open through a runtime-portable HTTP layer (Hono) and a store interface.

**B / B'. Persistent service on a lightweight PaaS.** The WebSocket long connection is operationally
attractive: no public URL for the Lark side, no signature/decryption code, no URL verification dance,
and the Lark app needs no reachable callback domain during setup. Its weaknesses are that it ties the
Lark app to one running process (one connection per app) and that **the Grok Bot -> bridge direction
always needs a public HTTPS endpoint**, because the routine's only way to answer is the callback API.
This is exactly what Railway and Fly.io provide out of the box: every service gets a stable public
HTTPS domain with managed TLS, so **one minimal container serves both the Lark HTTP event webhook and
the Grok Bot callbacks**, while WS ingress remains available for NAT or local setups (a laptop during
development, a home server, or a deployment where exposing the Lark side is undesirable). Both
platforms offer persistent volumes, which is all SQLite needs, and both run a Dockerfile unchanged.
Fly.io's smallest machine (`shared-cpu-1x`, 256 MB) with a 1 GB volume and Railway's usage-based
Hobby tier both land in the low single digits of dollars per month for this workload (approximate;
see §4.9). The same image runs on Cloud Run, a VM, or `docker compose` for adopters with other
preferences; the repo documents Railway and Fly.io first because they are the shortest path from
`git clone` to a working bot.

**C. MCP / tools.** The natural fit is Grok Bot -> Lark: a routine that finished its work calls
`lark.reply(run_id, markdown)` or `lark.notify(alias, markdown)`. The crucial requirement is that
the tool is backed by the *bridge* (which holds Lark credentials) and authenticated with a scoped
token, not by Lark's generic OpenAPI MCP server configured with the App Secret, which would hand
Grok Bot the keys to the tenant. MCP does not solve the Lark -> Grok Bot direction; the webhook
trigger does. Treat MCP as an alternative *transport* for the same callback API, to be added only if
Grok Bot routines gain custom MCP server support (§6, G8).

**D. Extending `spira-lark-bot`.** The code is high quality and much of its Lark layer is directly
reusable, but its product is "my local coding agent in Lark": per-profile working directories,
git worktrees, Claude permission modes, launchd/systemd service management, and an owner-centric
access model. A Grok Bot relay has none of those concerns and adds ones `spira-lark-bot` does not
want (public callback ingress, cloud deployment, capability tokens for a third party). Keeping the
repos separate keeps both READMEs honest. Two forms of composition remain sensible: (1) copy the
transport and card modules with attribution now, and consider extracting `@spira-lab/lark-channel`
once both repos are stable; (2) later, let the Claude bot delegate a message to Grok Bot by calling
this bridge's internal submit endpoint, which is an API boundary rather than a code dependency.

**E. Others.** An explicit external queue is a scaling knob, not an architecture: the run manager
owns a queue abstraction with an in-process default and an optional Redis/SQS backend. iPaaS tools
are fine for a one-afternoon proof of concept but cannot be the deliverable of a public repo, and
they put message content and Lark credentials in a third party. Having Grok Bot poll Lark directly
violates the "no Lark App Secret to Grok Bot" constraint and is rejected outright.

---

## 4. Recommended architecture

### 4.1 Component view

```mermaid
flowchart LR
  subgraph Lark["Lark Open Platform"]
    LarkIM["IM chats, topics, doc comments"]
    LarkWS["WebSocket long connection"]
    LarkHTTP["Event subscription webhook"]
    LarkAPI["Open API: messages, CardKit, drive, media"]
  end

  subgraph Bridge["grok-bot-lark-bridge (one container on Railway / Fly.io)"]
    Intake["Intake adapters: ws / http"]
    Accept["Acceptor: verify, dedup, normalize, access + egress policy"]
    Runs["Run manager: scopes, queue, watchdog"]
    Hist["Session: per-scope history, compact context builder"]
    Conn["Grok Bot connector: signed webhook trigger"]
    API["Public API: /v1/runs/:id/events, /v1/notify, /v1/attachments/:id"]
    Render["Renderer: progress card, streaming card, markdown chunking, uploads"]
    Store[("Store: SQLite on a persistent volume; Redis/Postgres optional")]
    Secrets["Config + secrets loader: env / platform secrets"]
  end

  subgraph Grok["Grok Bot platform"]
    Trigger["Routine webhook trigger (type: webhook)"]
    Routine["Fresh routine run; payload in webhook_event"]
  end

  LarkIM --> LarkWS --> Intake
  LarkIM --> LarkHTTP --> Intake
  Intake --> Accept --> Runs --> Hist --> Conn --> Trigger --> Routine
  Routine -- "POST run events (capability token) / notify (HMAC)" --> API --> Runs
  Runs --> Render --> LarkAPI
  Runs <--> Store
  Hist <--> Store
  Accept <--> Store
  Secrets -.-> Intake
  Secrets -.-> Conn
  Secrets -.-> API
```

Components:

| Component | Responsibility | Key design points |
|---|---|---|
| Intake adapters | Terminate Lark transport | WS: endpoint pull, PBBP2 frames, chunk reassembly, ack on acceptance within ~2.5 s. HTTP: `url_verification` challenge, signature check, AES decryption, 200 on acceptance. Both emit the same `LarkEventEnvelope`. |
| Acceptor | Decide fast whether an event is actionable | Dedup (store, 24 h TTL), stale filter, normalize text/mentions/attachments, recover `thread_id`, access and egress policy, ignore bots. Never throws on malformed input (drop + ack). |
| Run manager | Own the run lifecycle | One active run per scope, FIFO queue per scope, run TTL watchdog, persistence of run and scope state, idempotent transitions, per-attempt tokens on retried triggers. |
| Session | Own continuity | Append turns, build the compact recent context under a turn and character budget, apply `/new` boundaries, enforce retention (§2.5). |
| Grok Bot connector | Trigger the routine | Build the `lark-bridge.trigger.v1` payload; Stripe-style `t=…,v1=…` HMAC signing (or Grok Bot sender key); retries with idempotency key; treat any 2xx as accepted; never waits for an answer body. |
| Public API | Receive from Grok Bot | Capability-token auth for run events; HMAC for notify; signed short-lived attachment URLs; strict JSON schemas; per-IP and per-token rate limits. |
| Renderer | Produce Lark output | Progress card (status + elapsed + stop button), streaming CardKit card with rollover, fallback to chunked text/post, in-thread replies, comment replies, media upload. |
| Store | Persistence | Interface with `memory`, `sqlite` (default; one file on the platform volume, WAL mode), later `redis`/`postgres`; tables: `events_seen`, `scopes`, `turns`, `runs`, `run_events`, `aliases`, `access`, `attachments`. |
| Config + secrets | Boot-time configuration | Zod schema; secrets only from env (populated by Railway variables or Fly secrets) or a secret-manager reference; config file for non-secret policy; refuses to start if a secret is found in the config file. |
| Admin surface | Operate | In-chat admin commands (`/allow`, `/deny`, `/status`, `/new`, `/forget`, `/alias`), `/healthz`, `/readyz`, structured logs with redaction, optional Prometheus metrics. |

### 4.2 Request/response sequence (webhook trigger + async callback)

```mermaid
sequenceDiagram
  autonumber
  participant U as Lark user
  participant L as Lark platform
  participant B as Bridge
  participant G as Grok Bot

  U->>L: "@GrokBot summarize this thread"
  L->>B: im.message.receive_v1 (WS frame or HTTP POST)
  B->>B: verify, dedup, normalize, access + egress policy
  B-->>L: ack (WS ack / HTTP 200) within ~3 s
  B->>B: resolve scope, append turn, create run (queued), mint callback token
  B->>L: add reaction or send progress card
  B->>G: POST routine webhook URL {run_id, message, history, callback{url, token}} signed t=…,v1=…
  G-->>B: 2xx (trigger accepted; no answer body)
  G->>G: fresh routine run starts; reads payload from webhook_event
  loop while running
    G->>B: POST /v1/runs/{run_id}/events {type: progress|delta, seq} Bearer token
    B->>L: update card (throttled, sequenced)
  end
  G->>B: POST /v1/runs/{run_id}/events {type: final, markdown}
  B->>L: finalize card (or send chunked markdown reply in thread)
  B->>B: run=completed; append assistant turn; dequeue next message for scope
```

### 4.3 Proactive sequence (routine -> Lark)

```mermaid
sequenceDiagram
  autonumber
  participant G as Grok Bot routine
  participant B as Bridge
  participant L as Lark platform

  G->>B: POST /v1/notify {alias: "ops-digest", markdown, open_scope: true} + HMAC headers
  B->>B: verify HMAC + timestamp, resolve alias to chat/thread, rate limit
  B->>L: send message or card to destination
  B-->>G: 200 {message_id, scope_id}
```

### 4.4 Run lifecycle

```mermaid
stateDiagram-v2
  [*] --> queued: accepted message
  queued --> triggering: scope idle
  triggering --> running: webhook trigger 2xx
  triggering --> failed: retries exhausted
  running --> running: progress / delta
  running --> awaiting_user: ask event
  awaiting_user --> running: user replies in scope
  running --> completed: final
  running --> failed: error event
  running --> timed_out: watchdog TTL
  completed --> [*]
  failed --> [*]
  timed_out --> [*]
```

### 4.5 Contracts

All identifiers below are illustrative. Field names are proposals to be frozen in `docs/contracts/`
as JSON Schema with fixtures. The Grok Bot side of these contracts follows the verified webhook
routine behavior in §6; the few remaining operational numbers are listed there as Phase 0
verification notes.

#### 4.5.1 Lark -> bridge (what the bridge consumes)

Events subscribed (both ingress modes):

| Event | Purpose |
|---|---|
| `im.message.receive_v1` | messages in DMs, groups, topics; carries `message_id`, `chat_id`, `chat_type`, `thread_id` (sometimes missing), `message_type`, `content` (JSON string), `mentions[]`, `sender` |
| `card.action.trigger` | button presses on cards the bridge sent (stop, retry, continue, allow) |
| `drive.notice.comment_add_v1` | mentions in cloud-doc comments |
| `im.chat.member.bot.added_v1` / `deleted_v1` | greet with a one-line hint; clean up allowlist, aliases, and stored history |

HTTP ingress specifics: respond to `{"type":"url_verification","challenge":...}` with
`{"challenge":...}`; verify `X-Lark-Signature` = SHA-256 over timestamp + nonce + encrypt key +
raw body when an encrypt key is configured; decrypt AES-256-CBC payloads (key = SHA-256 of the
encrypt key, IV = first 16 bytes); check the verification token in the header; reject if the
timestamp is older than 5 minutes; always return 200 for anything parseable so Lark stops retrying.
On Railway and Fly.io the event URL is simply `https://<your-app-domain>/lark/events` on the
platform-provided domain.

WS ingress specifics (from `spira-lark-bot`): pull a single-use endpoint URL with app credentials,
speak PBBP2 frames, ping on the server's schedule, reassemble chunked events, ack after acceptance
with a hard 2.5 s deadline (ack anyway past it; redelivery storms are worse than a rare duplicate).

Normalized internal event:

```json
{
  "kind": "message",
  "event_id": "…",
  "message_id": "om_…",
  "chat_id": "oc_…",
  "chat_type": "p2p | group",
  "thread_id": "omt_… | null",
  "sender_open_id": "ou_…",
  "sender_type": "user | app",
  "text": "summarize this thread",
  "mentioned_bot": true,
  "mention_all": false,
  "attachments": [{ "file_key": "…", "kind": "image | file", "name": "…", "size": 12345 }],
  "create_time_ms": 1766300000000
}
```

#### 4.5.2 Bridge -> Grok Bot (webhook trigger)

The target is a Grok Bot routine configured with a webhook trigger (`{ "type": "webhook" }`). The
bridge POSTs JSON to the routine's webhook URL; Grok Bot wakes a fresh routine run asynchronously
(typically within seconds) and delivers the body verbatim to the routine inside `<webhook_event>`.
The trigger response carries no answer; the bridge only checks for a 2xx status.

```http
POST {GROKBOT_WEBHOOK_URL}
Content-Type: application/json
{GROKBOT_SIGNATURE_HEADER}: t={unix seconds},v1={hex HMAC-SHA256(GROKBOT_SENDER_SECRET, "{t}.{raw body}")}
Idempotency-Key: {run_id}:{attempt}
```

Signing follows the Stripe-style convention that Grok Bot verifies: `t` is the sender's Unix
timestamp in seconds, the signed string is the timestamp, a literal `.`, and the exact raw request
body, and `v1` is the lowercase hex HMAC-SHA256 under the sender secret configured on the routine.
The header name is configurable on both sides (`GROKBOT_SIGNATURE_HEADER`, default
`X-Bridge-Signature`). During secret rotation the bridge can emit two `v1=` values (current and
next key) in the same header, which Stripe-style verifiers accept. As an alternative to the sender
secret, the connector can authenticate with Grok Bot's own webhook sender key
(`GROKBOT_AUTH=sender_key`); HMAC is the recommended default because it binds the body and a
timestamp.

```json
{
  "schema": "lark-bridge.trigger.v1",
  "run_id": "01JFM…",
  "attempt": 1,
  "scope_id": "lbs_7f…",
  "source": { "kind": "im_dm | im_group | im_topic | doc_comment", "lark_chat_label": "ops-group" },
  "actor": { "id": "u_9a3f…", "display_name": "optional" },
  "message": {
    "text": "summarize this thread",
    "format": "plain",
    "attachments": [
      { "id": "att_01JF…", "kind": "image", "mime": "image/png", "size": 48213,
        "url": "https://<your-app-domain>/v1/attachments/att_01JF…?sig=…&exp=…" }
    ]
  },
  "history": {
    "note": "This run has no memory of the conversation. These are the most recent turns in this Lark scope, oldest first, trimmed to a budget.",
    "turns": [
      { "role": "user", "text": "…", "at": 1766299000000 },
      { "role": "assistant", "text": "…", "at": 1766299100000 }
    ],
    "truncated": true,
    "summary": "group topic; 2 earlier runs in this scope"
  },
  "callback": {
    "url": "https://<your-app-domain>/v1/runs/01JFM…/events",
    "token": "lbcap.v1.{base64url payload}.{signature}",
    "expires_at": 1766300900,
    "how": "POST JSON events to url with header 'Authorization: Bearer <token>'. Send progress/delta while working, exactly one final (or error) to finish. Events are described by schema lark-bridge.run-event.v1."
  },
  "reply_hints": { "supports_markdown": true, "supports_streaming": true, "max_chars": 30000 }
}
```

Design notes on the payload:

- It is **self-describing**. A routine reads `<webhook_event>` as an agent, so the payload tells it,
  in plain words, what `history` is and how to answer through `callback`. The routine's own
  instructions can stay to one line ("Handle Lark bridge events as described in the payload").
- `attempt` and the per-attempt token exist because the bridge retries a failed trigger with the same
  `run_id`. If an earlier attempt did wake a run after all, its events carry an older attempt and are
  answered with `410`, so two runs can never interleave on one card.
- `history` is bounded (§2.5) and the whole body is capped (`grokbot.max_trigger_bytes`, default
  32 KB, history trimmed first, then attachments reduced to ids). The platform's exact payload limit
  is a Phase 0 verification note (§6).
- Expected response: any **2xx** means "trigger accepted; a run will start". The body, if any, is
  logged at debug level and otherwise ignored. 5xx, timeouts, and network errors are retried (§4.7);
  4xx is not.

#### 4.5.3 Grok Bot -> bridge (callback)

```http
POST /v1/runs/{run_id}/events
Authorization: Bearer lbcap.v1.…        ; per-run capability token from the trigger payload
Content-Type: application/json
```

```json
{ "type": "progress", "seq": 1, "text": "Reading 42 messages…" }
{ "type": "delta",    "seq": 2, "markdown": "## Summary\n\n- …" }
{ "type": "final",    "seq": 3, "markdown": "## Summary\n\n…",
  "attachments": [{ "kind": "file", "name": "summary.md", "url": "https://…", "mime": "text/markdown" }] }
{ "type": "error",    "seq": 3, "message": "tool X unavailable", "retryable": false }
{ "type": "ask",      "seq": 3, "markdown": "Which quarter do you mean?" }
```

Responses: `200 {"ok": true}`; `401` bad/expired token; `409` stale `seq`; `410` run already
closed or token from a superseded attempt; `413` oversized; `429` throttled. The bridge is
idempotent on `(run_id, seq)`. Each accepted `final` (and `ask`) is appended to the scope's history
as the assistant turn, which is what makes the next run coherent.

The capability token is an HMAC-signed, versioned payload (`run_id`, `scope_id`, `attempt`, `exp`,
policy fingerprint, nonce, key version), modeled on `spira-lark-bot`'s card-callback token. It is
single-purpose: it can only post events to that run. Rotating the signing key invalidates nothing
mid-run because key versions are retained until their last token expires. The routine receives the
token only inside `<webhook_event>` and never needs to store it.

Proactive:

```http
POST /v1/notify
X-Bridge-Timestamp: …
X-Bridge-Signature: v1=…        ; HMAC-SHA256 with GROKBOT_CALLBACK_SECRET, over timestamp + "." + body
Idempotency-Key: {caller-chosen}
{ "alias": "ops-digest", "markdown": "…", "open_scope": true }
```

The notify secret is the one credential a routine must hold on the Grok Bot side (as a routine
secret). It grants exactly one capability: posting to registered aliases. It cannot read Lark, cannot
address raw chat ids, and is rate-limited per alias.

Optional MCP surface (Phase 3, only if routines gain custom MCP server support) exposes the same
capabilities as tools: `lark_reply(run_id, markdown)`, `lark_notify(alias, markdown)`,
`lark_read_scope(run_id, limit)`; authentication reuses the same tokens.

#### 4.5.4 Bridge -> Lark (what the bridge calls)

| Need | Lark API | Notes |
|---|---|---|
| Auth | `POST /open-apis/auth/v3/tenant_access_token/internal` | cached until ~60 s before expiry; re-mint on 401; concurrent mints coalesced |
| Reply to a message | `POST /open-apis/im/v1/messages/{message_id}/reply` with `reply_in_thread` for topics | fall back to `POST /im/v1/messages?receive_id_type=chat_id` if the target is gone |
| Progress / final card | `POST /open-apis/cardkit/v1/cards`, then send with `msg_type=interactive` referencing `card_id`; stream with `PUT /cardkit/v1/cards/{card_id}/elements/{element_id}/content` carrying a monotonic `sequence` | streaming window closes ~10 min after creation (code 300309) and elements cap near 30k chars (230099): roll over to a new card |
| Patch a sent card | `PATCH /open-apis/im/v1/messages/{message_id}` | used for stop/retry button state |
| Reaction ack | `POST /open-apis/im/v1/messages/{message_id}/reactions` | cheap "seen" signal; remove on completion |
| Fetch message (thread_id recovery, quoted context) | `GET /open-apis/im/v1/messages/{message_id}` | |
| Download attachment | `GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}?type=image|file` | stream to the volume or object store; never buffer |
| Upload media | `POST /open-apis/im/v1/images`, `POST /open-apis/im/v1/files` | |
| Doc comment reply | `POST /open-apis/drive/v1/files/{file_token}/comments/{comment_id}/replies` | |
| Bot identity | `GET /open-apis/bot/v3/info` | needed to detect self-mentions and self-messages |

Required Lark app scopes (to be verified in the developer console): receive messages in DMs and
groups, send messages, read message resources, CardKit, drive comment notifications and replies,
bot info.

### 4.6 Secret hygiene

This is a public repository; assume every commit is read by strangers and by scanners.

**Inventory of secrets and where each lives**

| Secret | Holder | Storage | Rotation |
|---|---|---|---|
| Lark App ID | bridge | config (not secret, but keep out of docs/examples with real values) | n/a |
| Lark App Secret | **bridge only** | env var injected by the platform (Railway service variables, Fly.io secrets) or a secret manager (AWS/GCP Secrets Manager, 1Password `op run`, sops-encrypted file decrypted at boot) | rotate in Lark console; redeploy or SIGHUP reload |
| Lark Verification Token + Encrypt Key (HTTP ingress only) | bridge | same | same |
| Grok Bot sender secret (HMAC for the webhook trigger) or webhook sender key | bridge; verifier side configured on the routine | env var from platform secrets | rotate on the Grok Bot side; bridge supports a `_NEXT` dual-key window and emits both `v1=` values meanwhile |
| Grok Bot notify HMAC secret | bridge and the routine | env var from platform secrets; on the Grok Bot side as a routine secret | versioned (`kv`), two active keys during rotation |
| Capability-token signing key | bridge only | generated at first boot into the volume if absent, or env var | versioned; old versions retained until tokens expire |
| Store encryption key (history and run events at rest) | bridge | env var | re-encrypt job |

**Hard rules enforced by code and CI**

1. Grok Bot **never** receives the Lark App Secret, tenant token, encrypt key, raw `chat_id`s or
   `open_id`s (unless `egress.pseudonymize_users=false` is set deliberately). It receives per-run
   capability tokens, destination aliases, compact history text, and signed short-lived attachment
   URLs only.
2. Secrets come only from environment variables or secret-manager references (`secret://…`
   resolved at boot). The config file schema has no secret fields; the loader rejects a config file
   containing keys that look like secrets (`*_secret`, `*_token`, `*_key`).
3. `.env*` is gitignored; the repo ships `.env.example` with placeholder values only. `fly.toml` and
   `railway.toml` carry no secrets (only non-secret `[env]` settings). CI runs `gitleaks` (or
   `trufflehog`) on every PR and on history once at repo bootstrap; a pre-commit hook runs the same
   locally.
4. Logging goes through a redaction layer: known secret values, bearer tokens, `Authorization` and
   signature headers, Lark `content` bodies and injected history at `info` and above, and attachment
   URLs are masked. Debug-level payload logging is opt-in and documented as unsafe for production.
5. Fixtures and tests use synthetic ids (`oc_test…`, `ou_test…`); a static test asserts that no
   fixture contains plausible real ids or keys.
6. Inbound verification everywhere: Lark signature/decryption on HTTP ingress, HMAC + timestamp
   skew check + nonce replay cache on `/v1/notify`, capability-token verification with constant-time
   comparison on run events, signed + expiring attachment URLs. Health endpoints expose no config.
7. Least privilege for the Lark app: request only the scopes listed in §4.5.4; document them so
   adopters can audit.
8. Deployment docs show secret injection per platform (`fly secrets set`, Railway variables); the
   README never suggests pasting secrets into a compose file or a TOML file committed to git.

### 4.7 Failure handling

| Failure | Handling |
|---|---|
| Lark redelivers an event (slow ack, reconnect) | dedup on `event_id` and `message_id` in store (24 h TTL), plus an in-flight set to cover a redelivery while the first copy is still being accepted |
| Ack deadline at risk | accept stage is bounded (2.5 s WS, ~2 s HTTP); heavy work (thread_id fetch is the only network call allowed; it is cached and has a 1.5 s timeout) happens after ack when it can |
| Malformed event | drop with 200/ack and a warning; never throw from the acceptor |
| Webhook trigger 5xx / timeout / network | retry 3× with backoff (0.5 s, 2 s, 6 s) with `Idempotency-Key = run_id:attempt` and a fresh per-attempt token; then `failed` with a short card message and a retry button. Events from a superseded attempt get `410`. |
| Webhook trigger 4xx (bad signature, unknown routine, payload too large) | no retry; `failed`; log the response code (not body); on `413` shrink the history budget for the next run and alert |
| Callback never arrives (routine did not start, crashed, or ignored the payload) | watchdog: run TTL default 10 min (configurable per deployment); card updated to "timed out"; token expiry equals run TTL + 60 s so late events get `410` |
| Out-of-order or duplicate callbacks | per-run `seq`; stale `seq` -> `409` and ignored; duplicate `(run_id, seq)` -> `200` no-op |
| Partial delivery (card stream failure mid-run) | keep accumulating; retry snapshots (full-content PUTs are idempotent via `sequence`); at completion make one final attempt; if that fails, send the answer as chunked markdown/text so the user always gets it |
| Card limits (10 min window, 30k chars) | roll over to a new card linked as a reply; carry a fence re-opener if a code block was split |
| Lark rate limits (429) and transient 5xx | retry with backoff from the HTTP transport; card updates throttled to ≥400 ms and coalesced; one active run per scope; global concurrency cap on Lark sends |
| Grok Bot trigger rate limits (429) | run stays `queued` with backoff honoring `Retry-After` when present; progress card says "queued" |
| Message bursts in one scope | FIFO per scope; optional batching of messages that arrive within a short window into the next turn; `/stop` closes the run on the bridge side (token revoked, later events `410`, card marked stopped); the routine run itself finishes on its own since the webhook contract has no cancel call |
| Bridge restart or redeploy (Railway/Fly roll the single instance; seconds of downtime) | runs, scopes, and history are on the volume; on boot, runs older than TTL are marked `timed_out` and their cards patched; WS reconnects with jittered backoff; HTTP ingress is stateless and Lark retries deliveries that hit the gap; callbacks that arrive during the gap are retried by the routine or time out into `410` |
| Volume full or SQLite locked | WAL mode with busy timeout; sweeper enforces retention; `/readyz` turns unhealthy when free space is below a threshold so the platform restarts or alerts |
| Attachment too large / disallowed type | reject with a user-visible note; limits configurable (default 20 MB, images and common documents) |
| Bot loops | ignore `sender_type=app` and own `open_id`; ignore `@all` |
| Unallowlisted group @mention | ack, no forwarding; single hint message once per chat per day |

### 4.8 Proposed repository layout and tech stack

```
grok-bot-lark-bridge/
├── README.md                     quick start (Railway / Fly.io / docker run), features, security model summary
├── ARCHITECTURE.md               this document
├── SECURITY.md                   reporting, secret model, threat notes
├── CONTRIBUTING.md               dev setup, test matrix, commit rules
├── LICENSE                       MIT (decision in §5)
├── .env.example                  placeholders only
├── .gitignore                    .env*, config/local*, data/
├── .gitleaks.toml                allowlist for fixture ids
├── .github/workflows/ci.yml      typecheck, unit + integration tests, build, gitleaks, docker build
├── Dockerfile                    multi-stage: node:22 build stage (compiles better-sqlite3), distroless runtime, non-root
├── docker-compose.yml            local run with a bind-mounted ./data; secrets via env_file (gitignored)
├── config/
│   └── config.example.yaml       non-secret policy: ingress mode, access lists, aliases, egress, history, limits
├── deploy/
│   ├── railway/
│   │   ├── railway.toml          Dockerfile builder, health check path, restart policy, single replica
│   │   └── README.md             create service, attach volume at /data, set variables, enable public domain
│   ├── fly/
│   │   ├── fly.toml              shared-cpu-1x 256 MB, 1 GB volume at /data, http_service + checks, auto-stop off
│   │   └── README.md             fly launch --no-deploy, fly volumes create, fly secrets set, fly deploy --ha=false
│   ├── cloud-run/                service yaml example (secondary)
│   ├── systemd/                  unit for a VM or an always-on workstation (+ tunnel notes for WS mode without a public URL)
│   └── aws-lambda/               Phase 3: SAM/CDK for the serverless adapter
├── docs/
│   ├── setup-lark-app.md         creating the app, scopes, choosing WS vs HTTP ingress
│   ├── setup-grok-bot.md         creating the webhook routine, signature header + sender secret, notify secret, the one-line routine instruction
│   ├── contracts/                JSON Schema: trigger.v1, run-event.v1, notify.v1 + fixtures + signature vectors
│   ├── operations.md             logs, metrics, runbooks, rotation, volume backups
│   └── threat-model.md
├── src/
│   ├── index.ts                  composition root for the Node server (@hono/node-server, PORT from env)
│   ├── cli.ts                    `bridge serve | check | token mint | alias add | history purge`
│   ├── config/                   zod schema, env + secret-ref resolution, validation
│   ├── lark/                     http.ts (token, retry), ws.ts, pbbp.ts, webhook.ts (verify/decrypt/challenge),
│   │                             normalize.ts, events.ts, messages.ts, cards.ts, comments.ts, media.ts, types.ts
│   ├── policy/                   access.ts, egress.ts, mention.ts, fingerprint.ts
│   ├── session/                  scope.ts, history.ts (turn store, compact context builder, retention sweeper)
│   ├── runs/                     manager.ts, queue.ts, watchdog.ts, dedup.ts, state.ts
│   ├── grokbot/                  connector.ts (interface), webhook-trigger.ts, payload.ts, signing.ts (Stripe-style t/v1)
│   ├── api/                      hono app: routes/lark-events.ts, routes/run-events.ts, routes/notify.ts,
│   │                             routes/attachments.ts, routes/health.ts, auth/capability-token.ts, auth/hmac.ts
│   ├── render/                   progress-card.ts, stream-card.ts, markdown.ts, chunking.ts, upload.ts
│   ├── store/                    store.ts (interface), memory.ts, sqlite.ts, redis.ts (later)
│   ├── commands/                 in-chat admin and user commands
│   ├── core/                     logger.ts (redaction), ids.ts, clock.ts, metrics.ts, errors.ts
│   └── adapters/                 node-server.ts; lambda.ts and workers.ts in Phase 3
└── tests/
    ├── unit/
    ├── integration/              fake Lark (WS + HTTP) and fake Grok Bot webhook receiver that replays callbacks; end-to-end run flows
    ├── contract/                 schema validation of fixtures; Stripe-style signature vectors
    └── static/                   no-secrets-in-fixtures, README/contract drift checks
```

Tech stack (proposed):

| Layer | Choice | Why |
|---|---|---|
| Runtime | Node.js 22 LTS, TypeScript strict, ESM | matches team skills and `spira-lark-bot`; `fetch` and `WebSocket` are native; fits in 256 MB |
| HTTP framework | Hono (`@hono/node-server` in the container) | runs unchanged on Node, AWS Lambda, Cloudflare Workers, Bun; keeps the serverless adapter cheap |
| Validation | zod | config and contract schemas; generates JSON Schema for `docs/contracts/` |
| Store | `better-sqlite3` by default (single file on the platform volume, WAL mode, zero ops); `ioredis` optional for multi-instance | SQLite is enough for internal volumes and for the history store; interface allows swapping |
| WebSocket | `ws` plus a hand-written PBBP2 codec (ported with attribution from `spira-lark-bot`) | no dependency on the heavyweight Lark SDK |
| Logging | pino with redaction paths | structured, fast, redaction built in |
| IDs | ULID | sortable run ids |
| Tests | vitest, undici MockAgent, fake servers | deterministic, no network |
| Build | tsup; Docker multi-stage (native addon compiled in a `node:22` stage, copied into a distroless runtime) | small image, non-root; the same image deploys to Railway, Fly.io, Cloud Run, or `docker run` |
| Supply chain | pnpm with lockfile, `npm audit`/Dependabot, provenance-signed releases later | public repo hygiene |

### 4.9 Reference deployments: Railway and Fly.io

Both targets run the same image with the same environment contract. The bridge is a single
process that listens on `PORT`, stores its SQLite database under `BRIDGE_DATA_DIR` (a mounted
volume), and serves two public routes that need the platform's HTTPS domain: the Lark HTTP event
webhook (`/lark/events`, only when `LARK_INGRESS=http`) and the Grok Bot callback API (`/v1/…`,
always). In WS mode the Lark side needs no inbound URL at all; the public domain then exists solely
for Grok Bot callbacks and notifications. Cost figures are approximate and should be checked against
the platforms' current pricing pages.

**Common environment contract** (names only; values are placeholders set as platform secrets):

| Variable | Purpose | Secret? |
|---|---|---|
| `PORT` | HTTP listen port (Railway injects one; Fly.io uses `internal_port`) | no |
| `BRIDGE_PUBLIC_URL` | `https://<your-app-domain>`; used to build callback and attachment URLs | no |
| `BRIDGE_DATA_DIR` | volume mount path, for example `/data`; SQLite file `bridge.db` lives here | no |
| `LARK_INGRESS` | `ws` or `http` | no |
| `LARK_APP_ID` | Lark app id | no (but not in docs with real values) |
| `LARK_APP_SECRET` | Lark app secret | **yes** |
| `LARK_VERIFICATION_TOKEN`, `LARK_ENCRYPT_KEY` | HTTP ingress verification/decryption (http mode only) | **yes** |
| `GROKBOT_WEBHOOK_URL` | routine webhook URL | treat as secret (unguessable URL) |
| `GROKBOT_SENDER_SECRET` (+ `_NEXT`) | Stripe-style HMAC key for the trigger | **yes** |
| `GROKBOT_SIGNATURE_HEADER` | header name configured on the routine (default `X-Bridge-Signature`) | no |
| `GROKBOT_CALLBACK_SECRET` (+ `_NEXT`) | HMAC key verified on `/v1/notify` | **yes** |
| `BRIDGE_TOKEN_KEY` | capability-token signing key (optional; generated into the volume if absent) | **yes** |
| `STORE_ENCRYPTION_KEY` | optional at-rest encryption for history and run events | **yes** |
| `CONFIG_PATH` | non-secret policy file, baked into the image or placed on the volume | no |

**Railway** (`deploy/railway/railway.toml`, root `Dockerfile`)

| Setting | Value / note |
|---|---|
| Build | `[build] builder = "DOCKERFILE"`, `dockerfilePath = "Dockerfile"`; Railway builds the image on each deploy from the connected repo (or `railway up` from the CLI) |
| Storage | attach one **Railway Volume** to the service with mount path `/data`; set `BRIDGE_DATA_DIR=/data` (Railway also exposes the mount path as `RAILWAY_VOLUME_MOUNT_PATH`) |
| Instances | exactly **1 replica** (`[deploy] numReplicas = 1`); a volume attaches to a single container, and SQLite needs a single writer. Expect a few seconds of downtime on redeploy while the volume moves to the new container. |
| Health check | `[deploy] healthcheckPath = "/readyz"`, `healthcheckTimeout = 120`. Railway uses this to decide a new deployment is healthy before switching traffic; `restartPolicyType = "ON_FAILURE"`, `restartPolicyMaxRetries = 10` handles crashes at runtime. |
| Networking | enable **Public Networking** on the service to get `https://<service>.up.railway.app` style domain with managed TLS (custom domains supported). The bridge listens on `PORT`. Set `BRIDGE_PUBLIC_URL` to that domain. |
| Secrets | Service **Variables** (mark credentials as sealed so they cannot be read back in the UI); reference shared variables where useful. Nothing secret goes in `railway.toml`. |
| Sleeping | keep Railway's app-sleeping feature **off**: WS mode needs the process alive, and even HTTP mode would add a wake-up delay against Lark's ~3 s ack window |
| Cost (approx.) | Hobby plan with usage-based billing; a ~0.1 vCPU / 256 MB always-on container plus a small volume typically lands in the **~$2–5/month** range, within or near the plan's included usage. Check current pricing. |

**Fly.io** (`deploy/fly/fly.toml`, root `Dockerfile`)

| Setting | Value / note |
|---|---|
| Build | Dockerfile at repo root; `fly launch --no-deploy` generates the app, then `fly deploy` builds remotely or locally |
| Machine | `[[vm]] size = "shared-cpu-1x"`, `memory = "256mb"` |
| Storage | `[[mounts]] source = "bridge_data"`, `destination = "/data"`, `initial_size = "1gb"`; create with `fly volumes create bridge_data --size 1 --region <region>`; set `BRIDGE_DATA_DIR=/data` in `[env]` |
| Instances | exactly **1 Machine**: deploy with `fly deploy --ha=false` (or `fly scale count 1`) so Fly does not create a second Machine with its own empty volume. A volume is pinned to one Machine in one region. |
| Service | `[http_service] internal_port = 8080`, `force_https = true`, `auto_stop_machines = "off"`, `auto_start_machines = true`, `min_machines_running = 1`; `[env] PORT = "8080"`. Auto-stop must stay off because the WS long connection is outbound and would be dropped when the Machine stops. |
| Health check | `[[http_service.checks]] method = "GET"`, `path = "/healthz"`, `interval = "15s"`, `timeout = "2s"`, `grace_period = "10s"`; Fly checks continuously and restarts an unhealthy Machine |
| Networking | `https://<app>.fly.dev` with automatic TLS; custom domains via `fly certs add`. Set `BRIDGE_PUBLIC_URL` accordingly. |
| Secrets | `fly secrets set LARK_APP_SECRET=… GROKBOT_SENDER_SECRET=… GROKBOT_CALLBACK_SECRET=…` (staged and applied on the next deploy); non-secret settings go in `[env]` |
| Backups | Fly volumes take automatic daily snapshots (retention configurable); still schedule the bridge's own `history purge` and an export of `bridge.db` for operators who need portable backups |
| Cost (approx.) | `shared-cpu-1x` 256 MB ≈ $2/month running 24×7 plus ~$0.15/GB-month for the volume; outbound bandwidth at internal-team volumes is negligible. Roughly **$2–3/month**. Check current pricing. |

**Why one instance is fine.** The bridge's scale unit is "one Lark app". A single `shared-cpu-1x`
Machine handles internal-team message volumes with headroom; the hot path is network-bound (Lark
and Grok Bot HTTP), not CPU-bound. Multi-instance deployment is a Phase 3 concern (Redis store,
store-backed scope locks, HTTP ingress only), not a v1 requirement.

**Choosing between them.** Both are adequate. Fly.io gives explicit control over machine size,
region, and volume via `fly.toml`, and its continuous health checks suit a long-running WS client.
Railway has the smoother "connect repo, click deploy" path and a tighter UI for variables and
logs. The repo ships both configs; the README's quick start shows the two paths side by side and
lets the deployer pick.

**Other hosts.** Cloud Run (with a mounted volume or an external store), any Docker-capable VM via
`deploy/systemd/`, and `docker compose` for local development all run the same image. A deployment
without a public URL (laptop, NAT) uses `LARK_INGRESS=ws` for the Lark side and a tunnel for the
callback API; this is the development setup, not the recommended production one.

---

## 5. Key open decisions

The Grok Bot contract is no longer open (§6). The remaining decisions are product and operations
choices.

1. **First live deployment: Railway or Fly.io.** Both are supported from day one; pick one for the
   first production instance, its region (Lark international or Feishu tenants may prefer a nearby
   region for latency), and whether to attach a custom domain or keep the platform domain. Who owns
   the platform account and receives its alerts.
2. **Dedicated Lark app ("Grok Bot") vs delegation from the Claude bot.** Recommended: a dedicated
   Lark app with its own identity, scopes, and allowlists, so audit and permissions are clear and the
   two bots can coexist in a group. Delegation through this bridge's API can be added later if useful.
3. **Lark ingress mode for production.** HTTP event subscription (uses the platform's HTTPS domain,
   stateless, survives redeploys with Lark-side retries) vs WebSocket (no inbound URL for the Lark
   side, no encrypt-key handling). Recommended: HTTP on Railway/Fly.io, WS for local development.
   Also: Lark region/domain (Lark international vs Feishu) and keeping the domain configurable in the
   public repo.
4. **Trigger authentication flavor.** Stripe-style HMAC with a sender secret (recommended; binds body
   and timestamp) vs Grok Bot's webhook sender key. Both are supported by the connector; the
   routine's configuration must match.
5. **Data egress and retention policy.** Which chats may send content to Grok Bot; whether user
   identities are pseudonymized (default yes); whether attachments are forwarded (default no); the
   history budget per trigger (default 12 turns / 6,000 characters) and the retention bounds (default
   30 days / 200 turns per scope); whether at-rest encryption of the SQLite store is mandatory for the
   first deployment.
6. **Proactive routines (U6).** Whether Grok Bot routines may post into Lark unprompted, who may
   register destination aliases, and which routines hold the notify secret.
7. **Repository matters.** License (MIT, consistent with `spira-lark-bot`, vs Apache-2.0 for the
   patent grant), package/binary name, whether to publish a container image (GHCR) and an npm
   package, and the attribution approach for code ported from `spira-lark-bot`.
8. **Reuse strategy.** Copy Lark transport modules now (fast, independent) vs extract
   `@spira-lab/lark-channel` first (slower, cleaner). Recommended: copy now, extract after both repos
   have stabilized and a second consumer exists.
9. **User-facing behavior.** Bot display name, whether groups require @mention (default yes), whether
   progress cards or a simple reaction are the default acknowledgement, and which in-chat admin
   commands exist versus config-file-only administration.

---

## 6. Verified Grok Bot contract

The following facts about Grok Bot webhook-triggered routines are verified and are the basis of the
connector design. The former assumptions G1–G8 from v0.1 are listed with their resolution.

**Verified facts**

| Fact | Detail | Design consequence |
|---|---|---|
| Webhook trigger | A routine can be configured with a webhook trigger (`{ "type": "webhook" }`). POSTing JSON to the routine's webhook URL wakes a **fresh routine run asynchronously within seconds**; there is no idle cost while nothing is posted. | The connector is a signed HTTP POST; the run manager treats any 2xx as "accepted". |
| Payload delivery | The JSON body is delivered to the routine in `<webhook_event>`. | The trigger payload is self-describing (§4.5.2): it carries the message, compact history, callback URL, per-run token, and plain-language instructions. |
| Signing | Grok Bot verifies Stripe-style HMAC signatures: `t=<unix seconds>,v1=<hex HMAC>` in a configurable signature header, using a sender secret. Grok Bot's own webhook sender key is available as an alternative. | `signing.ts` implements `t`/`v1` over `"{t}.{raw body}"`; the header name is configuration; dual `v1=` values during rotation. |
| Asynchronous only | The trigger request returns no reply body. The routine's only way to answer is to call out. | **Signed webhook trigger + signed async callback** is the single primary path. `sync` is not applicable; `poll` is a note. The routine posts to `POST /v1/runs/:id/events` with the per-run capability token from the payload and to `POST /v1/notify` with HMAC + destination alias. |
| No shared history | Each webhook run starts fresh without automatic shared chat history. | The bridge stores per-scope history in SQLite and injects compact recent context + `run_id` + callback URL + capability token into every trigger (§2.5). |
| Secret boundary | Grok Bot never holds the Lark App Secret or raw chat/user ids. | Unchanged from v0.1 and now guaranteed by the contract: the routine sees aliases, pseudonymous actor ids, per-run tokens, and signed attachment URLs only. |

**Resolution of the v0.1 assumptions**

| # | v0.1 assumption | Resolution |
|---|---|---|
| G1 | A routine can be triggered by an authenticated HTTPS POST and receives the JSON body as input | **Resolved (true).** Webhook trigger; body in `<webhook_event>`. |
| G2 | A running routine can make outbound HTTPS requests with a custom `Authorization` header and JSON body | **Resolved (true).** The async callback to `/v1/runs/:id/events` with a bearer capability token is the verified reply path. |
| G3 | The trigger returns quickly and work continues asynchronously | **Resolved (true), and stronger:** there is no reply body at all, so `sync` is not applicable. |
| G4 | Grok Bot can store a secret for notify, and the per-run token can be passed from input to output | **Resolved (true).** The per-run token travels inside the payload and back in the callback header; the notify HMAC secret is held as a routine-side secret. |
| G5 | Grok Bot exposes a conversation/session identifier for continuity | **Resolved (false).** Runs are fresh; bridge-side history injection is the chosen approach (§2.5). `grok_conversation_id` is removed from all contracts. |
| G6 | Payload limits are at least tens of KB; attachments can be fetched by URL | **Partly resolved.** URL-fetchable attachments fit the model (the routine calls out over HTTPS). The exact payload size limit is a Phase 0 verification note; the bridge enforces its own cap (default 32 KB) regardless. |
| G7 | Runs can be cancelled via API | **Not applicable for v1.** The webhook contract has no cancel call; `/stop` closes the run on the bridge side (token revoked, late events `410`, card marked stopped) and the routine run ends on its own. If a cancel API exists, it is an optional Phase 2 enhancement. |
| G8 | Custom MCP servers or HTTP connectors are supported | **Not applicable to the primary path.** The REST callback is the contract; the MCP surface remains an optional Phase 3 add-on contingent on platform support. |

**Phase 0 verification notes (operational numbers, not blockers)**

These are measured or confirmed during the Phase 0 spike with a throwaway routine. Defaults are
chosen so the design works even if the answers are conservative.

- Maximum accepted webhook payload size, and the status code returned when exceeded (bridge default
  cap 32 KB; history is trimmed first).
- Trigger rate limits per routine and per account, and whether `429` responses carry `Retry-After`
  (bridge default: one active run per scope plus a global trigger concurrency cap of 4).
- Typical and worst-case wake latency from POST to the routine's first callback (sets the progress
  card's "starting" copy and the default run TTL of 10 minutes).
- Whether Grok Bot deduplicates repeated POSTs that carry the same `Idempotency-Key` (if not, the
  per-attempt token logic in §4.5.2 is the sole guard, which is sufficient).
- Timestamp tolerance of the signature verifier (bridge sends `t` at request time; clocks on
  Railway/Fly.io are NTP-synced, so this is informational).
- Maximum routine run duration and whether long runs are cut off (sets the upper bound of the run TTL
  configuration).
- Outbound request limits for a routine (size and count of callback POSTs), which bounds how fine
  `delta` streaming can be (bridge default: throttle `delta` acceptance to 2 per second per run).

---

## 7. Phased implementation roadmap

**Phase 0 — Spike and measure (3–5 days).**
Create a throwaway Grok Bot routine with a webhook trigger and a one-line instruction; from a local
bridge skeleton (or a first Railway/Fly.io deployment of the skeleton, which is the fastest way to
get a public callback URL), send a signed `t=…,v1=…` trigger and receive the first callback. Record
the Phase 0 verification numbers from §6. Create the Lark app with minimal scopes. Spike: Lark WS
intake -> log -> echo reply, using ported transport code. Freeze contract v1 schemas
(`trigger.v1`, `run-event.v1`, `notify.v1`) and signature test vectors in `docs/contracts/`. Decide
§5 items 1–4.

**Phase 1 — MVP on Railway or Fly.io (2–3 weeks).**
DM and group @mention -> signed webhook trigger -> async callback -> final reply as markdown with
chunking, in-thread for topics. Per-scope history in SQLite with compact context injection and the
default retention sweeper. Access and egress policy with default deny. Dedup, stale filter, bot-loop
guard, run watchdog, per-attempt tokens. Secrets via platform variables; `.env.example`; gitleaks in
CI. `Dockerfile`, `deploy/railway/railway.toml`, `deploy/fly/fly.toml`, `docker-compose.yml` for
local runs, `docs/setup-*.md` including the one-line routine instruction. Integration tests with fake
Lark and a fake Grok Bot webhook receiver that replays callbacks. Exit criterion: an allowlisted
group gets reliable answers for a day from a single $2–5/month instance without manual intervention.

**Phase 2 — Conversation quality (2–3 weeks).**
Progress and streaming cards with rollover and text fallback; stop/retry buttons via card actions;
`/new` boundaries and `/forget`; doc-comment mentions; attachments inbound (signed URLs) and outbound
(uploads); proactive `/v1/notify` with aliases; in-chat admin commands; HTTP event-subscription
ingress as the second intake mode (recommended for production on the platform domain); at-rest
encryption of the store; metrics, volume backup notes, and runbooks.

**Phase 3 — Portability and integrations (2–4 weeks, as needed).**
Serverless adapter (Lambda + API Gateway via Hono, or Cloudflare Workers) with Redis/DynamoDB/KV
store backend; multi-instance safety (store-backed locks per scope); optional MCP tool surface over
the same callback capabilities if routines gain custom MCP support; internal submit endpoint so
`spira-lark-bot` (or any other bot) can delegate a message to Grok Bot through the bridge;
key-rotation tooling (`bridge token rotate`).

**Phase 4 — Hardening and release (ongoing).**
Threat-model review, rate limiting and abuse tests on the public API, audit log of policy decisions,
end-to-end tests against a Lark sandbox tenant, signed container releases, CHANGELOG and semver,
public README polish and a short demo recording.

---

## Appendix A. Why not just reuse the prior study's answer verbatim

The prior study framed the question as "add Grok Bot to `spira-lark-bot` or build a thin AWS bridge"
and picked the latter. Re-examined from scratch, the core of that answer survives: a dedicated,
separate component that holds Lark credentials, forwards allowlisted chats to Grok Bot with signed
requests, and receives signed callbacks. What changes is (1) the runtime shape, where a single
portable container on a lightweight PaaS (Railway or Fly.io) is a better default for a public
repository than a cloud-specific function graph, with serverless kept as a later adapter; (2) the
Grok Bot connector is now fixed to the verified webhook-trigger-plus-async-callback contract rather
than hedged across strategies, which removes a layer of abstraction from v0.1; (3) per-run
capability tokens and destination aliases as the mechanism that makes "no Lark credentials to Grok
Bot" true in practice rather than by policy; (4) bridge-owned conversation history, because each
routine run starts fresh; and (5) support for both Lark ingress modes, so the bridge works on a
laptop with no public URL for the Lark side during development and on a platform domain in
production.

## Appendix B. Patterns borrowed from `spira-lark-bot` (MIT), with intent

- Two-stage intake (accept awaited and acked; process detached) with a 2.5 s ack deadline.
- Dedup via `seen` + `inFlight` sets, bounded; stale window for reconnect backlog.
- Drop-and-ack for malformed events; never throw from the acceptor.
- `thread_id` recovery through a raw message fetch.
- Default-deny access with owner/admin/allowed-users/allowed-chats; silence toward strangers.
- Retry classification for Lark HTTP: retry on network errors, 408/429/5xx and empty-body 401/403;
  never retry a response carrying a business `code`.
- Streaming CardKit card: throttled full-snapshot PUTs with monotonic `sequence`, rollover before
  the ~10-minute window and 30k-character element limit, final plain-message fallback.
- Versioned HMAC callback tokens with nonce replay protection and context binding.
- Telemetry adapter that degrades to no-op and a logger with redaction.
