# Cloudflare Email Worker Template for Paseo Bot

Zero-dependency Cloudflare Email Worker that forwards incoming emails (e.g. from Gmail Auto-Forwarding) directly to Paseo Bot's `POST /api/sensors/email` endpoint for real-time, zero-polling triage (**L0 light noise filter + async L1 AI decision**).

## Architecture

```
Gmail Auto-Forward -> Cloudflare Email Routing -> Email Worker (worker.mjs)
  -> HTTPS POST /api/sensors/email (Bearer secret, <= 64KB JSON)
  -> Paseo Bot (L0 dedup/noise filter -> async L1 AI triage -> short bubble)
```

## Setup

1. Copy this directory to a **private directory outside this repository** (never commit your real domain, email address, or secret token).
2. Copy `wrangler.toml.example` to `wrangler.toml` and fill in:
   - `PASEO_EMAIL_WEBHOOK_URL`: your HTTPS endpoint routed to Paseo Bot's local webhook server (`POST /api/sensors/email`).
   - `ALLOWED_FORWARDERS`: comma-separated sender/forwarder addresses (supports Gmail SRS `+caf_=` envelopes and automatically allows `forwarding-noreply@google.com` confirmation emails).
3. Configure your secret token (must match Paseo Bot's `webhookSecret` or `channelBridgeInboundToken`):
   ```bash
   npx wrangler secret put PASEO_WEBHOOK_SECRET
   ```
4. Deploy the Worker:
   ```bash
   npx wrangler deploy
   ```
5. In Cloudflare Dashboard -> **Email** -> **Email Routing** -> **Routing rules**, create a high-entropy address (e.g. `inbox-random-token@example.com`) and set its action to **Send to a Worker** -> `paseo-email-sensor-worker`.
6. In Paseo Bot's Management Drawer, switch the Gmail sensor mode to **Webhook** and enable it, then add your high-entropy address in Gmail's **Forwarding and POP/IMAP** settings. Paseo Bot will immediately push Gmail's forwarding confirmation email directly into your chat stream so you can activate it in one click.
