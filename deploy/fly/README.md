# Fly.io deployment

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
```

The reference machine is `shared-cpu-1x` with 256 MB RAM, a 1 GB volume at `/data`, and `GET /healthz` checks. Keep exactly one Machine so the SQLite volume has a single writer.
