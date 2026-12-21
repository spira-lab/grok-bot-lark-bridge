# Railway deployment

This service is a single Docker container with a persistent volume for SQLite.

## Settings

| Setting | Value |
|---|---|
| Builder | Dockerfile (`Dockerfile` at repo root) |
| Health check | `GET /healthz` |
| Restart policy | On failure, max 10 retries |
| Replicas | 1 |
| Volume mount | `/data` |
| Public networking | enabled |

Root `railway.toml` records these values. Railway Config as Code is deprecated for new services (hard cutoff 2027-01-01). For a new service, set the same values in the Railway dashboard, or apply `.railway/railway.ts` with the Railway CLI.

## Steps

1. Create a Railway project and deploy this repository.
2. Attach a volume mounted at `/data`. The image entrypoint chowns the volume and drops privileges; do not set `RAILWAY_RUN_UID=0`.
3. Set variables from `.env.example`. Mark secrets as sealed. Set `BRIDGE_PUBLIC_URL` to the generated HTTPS domain and `BRIDGE_DATA_DIR=/data`.
4. Generate a public domain.
5. Confirm `GET https://<your-app-domain>/healthz` returns HTTP 200.

Keep app sleeping off. The process must stay up for Lark HTTP callbacks and Grok Bot replies.
