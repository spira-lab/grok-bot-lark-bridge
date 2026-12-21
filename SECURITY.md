# Security Policy

## Reporting a vulnerability

Please report security issues privately to the repository maintainers through GitHub Security Advisories on `spira-lab/grok-bot-lark-bridge`. Do not open a public issue for an unpatched vulnerability.

Include:

- A description of the issue and its impact
- Steps to reproduce
- Any suggested fix, if you have one

We will acknowledge the report and work on a fix before public disclosure.

## Secret model

This is a public repository. Treat every commit as world-readable.

| Secret | Holder | Storage |
|---|---|---|
| Lark App Secret | bridge only | platform secret / environment variable |
| Lark Verification Token and Encrypt Key | bridge only | platform secret / environment variable |
| Grok Bot sender secret | bridge and the routine verifier | platform secret / environment variable |
| Grok Bot notify HMAC secret | bridge and the routine | platform secret / environment variable |
| Capability-token signing key | bridge only | environment variable, or generated into SQLite on first boot |

Grok Bot never receives the Lark App Secret, tenant access token, encrypt key, or raw chat/user ids. It receives per-run capability tokens, destination aliases, compact history text, and callback URLs.

## Hard rules

- Secrets come from environment variables or platform secret stores. They do not belong in `railway.toml`, `fly.toml`, Docker Compose files, or git.
- `.env` is gitignored. `.env.example` contains placeholders only.
- Logs go through pino redaction for authorization headers, tokens, and known secret fields.
- `/healthz` reports only whether Lark and Grok Bot are configured. It never returns secret values.
- Unconfigured Lark or notify routes fail closed with HTTP 503. The process stays up so platform health checks can pass on first deploy.
- Inbound Lark events are default-deny until users or chats are allowlisted.
- `/v1/notify` requires HMAC, timestamp skew checks, and nonce replay protection.

## Supported versions

Security fixes land on the default branch. Pin a released tag once tags exist.
