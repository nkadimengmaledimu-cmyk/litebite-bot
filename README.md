# LiteBite Bot

Express backend for LiteBite (`https://litebite.netlify.app`). Receives orders
from the frontend, prices them server-side from `menu.json`, forwards them to
Telegram, and tracks order status.

## Environment variables (set on Render — never commit values)

| Variable | Required | Notes |
|---|---|---|
| `TELEGRAM_TOKEN` | Yes | Bot token from BotFather |
| `CHAT_ID` | Yes | Telegram chat that receives orders |
| `ADMIN_SECRET` | Yes | Secret used by the admin page (`/admin/update`) |
| `TG_WEBHOOK_SECRET` | Recommended | Secret token that verifies the Telegram webhook |
| `UPSTASH_REDIS_REST_URL` | Recommended | Upstash Redis REST URL — persists orders + order counter across restarts |
| `UPSTASH_REDIS_REST_TOKEN` | Recommended | Upstash Redis REST token |
| `ORDERS_FILE` | Optional | Fallback persistence to a JSON file (e.g. `/data/orders.json` on a persistent disk) when Redis is not configured |
| `CORS_ORIGINS` | Optional | Extra comma-separated allowed origins (localhost is always allowed for dev) |
| `PORT` | Auto on Render | |

Without Redis or `ORDERS_FILE`, orders are kept in memory and lost on restart
(old behaviour). Use Upstash (free tier) for durable orders.

## Telegram webhook secret (one-time setup)

After deploying with `TG_WEBHOOK_SECRET` set, register it once:

```sh
curl "https://api.telegram.org/bot<TELEGRAM_TOKEN>/setWebhook" \
  -d url=https://litebite-bot.onrender.com/telegram \
  -d secret_token=<TG_WEBHOOK_SECRET>
```

## Cold-start stopgap (Render free tier)

Render free sleeps after inactivity (~19s cold start). Until you move hosts or
upgrade, ping `GET /` every 10 minutes with an external cron (e.g.
cron-job.org) to keep it warm.

## API

- `POST /order` — `{name, phone, residence, items, total, payMethod}`.
  `items` are re-priced from `menu.json`; unknown items/extras → 400.
  Returns `{ok:true, orderNum, total}` with a server-generated order number.
  NMU items after 12:30 SAST → 400 `nmu_cutoff` (no number consumed).
- `GET /status/:orderNum?phone=...` — phone must match the order; returns
  only `{ok, status, orderNum}` (never the customer name).
- `POST /telegram` — Telegram callback webhook (secret-verified).
- `POST /admin/update` — `{orderNum, status, secret}`.
- `GET /` — health check.
