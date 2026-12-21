# OpenCode Usage Dashboard

![License](https://img.shields.io/badge/license-MIT-blue) ![Node](https://img.shields.io/badge/node-%E2%89%A524-green) ![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey)

A self-hosted dashboard for [OpenCode](https://opencode.ai) Console (Go plan) usage: it periodically syncs request logs, service accounts and subscription quota to a local SQLite database, and serves a web UI for stats, filtering and CSV export.

> 🇨🇳 中文文档：[README.zh-CN.md](README.zh-CN.md) · 完整使用手册（中文）：[docs/使用手册.md](docs/使用手册.md)

## Disclaimer

This is an **unofficial** community tool, not affiliated with OpenCode. It talks to the Console web API with your **session cookie** — an undocumented interface that may change or break at any time. Your cookie is stored locally in `data/secrets/` and is never sent anywhere except `opencode.ai`. Use at your own risk.

## Quick Start

```powershell
npm install
npm start
```

Open http://127.0.0.1:8787

On first start the service backfills the last 29 days of logs (the upstream API only keeps 30 days). Sync progress is printed to the console and shown on the Settings page.

## Features

- **Dashboard**: total cost, success rate, tokens, cache hit rate, TTFT and P95 cards; cost trends (by account/model), account share (cost / token double-ring + tiered breakdown), model ranking, failure distribution.
- **Chart time range**: quick filters at the top — `Today / Yesterday / Last 7 days / Last 30 days / Specific date`. Single days aggregate hourly, 7/30-day ranges aggregate daily.
- **Global filters** (top bar): time (today, yesterday, last 24h/7d/30d, specific date, custom range), multi-select accounts, model, category (inference/API/all), outcome, keyword search. Applied to dashboard, request log, and CSV export.
- **Stats semantics**: by default only **successful** requests are counted (matching the Console service-account page); the outcome filter can switch to failed/rejected/cancelled/all. `Total tokens = input + output + reasoning + cache read + cache write`, so cache reads are included.
- **Request log**: server-side pagination and sorting; click a row to inspect attempts and raw JSON; export to CSV.
- **Quota status**: 5-hour / weekly / monthly quota progress, reset times, renewal warnings, quota consumption curve.
- **Accounts & keys**: account and key status plus last-7-day usage.
- **Name masking**: person names show only the first character (`张三` → `张*`) — applied consistently across pages, APIs and CSV export. Disable with `MASK_NAMES=false` in `.env`.
- **Themes & colors**: light/dark theme toggle (with no-flash boot), several built-in chart color palettes, fully customizable and persisted locally.

## Login (page protection)

All pages and APIs are protected by **HTTP Basic Auth** by default (the browser shows its native login prompt). Configure in `.env`:

```dotenv
AUTH_ENABLED=true
AUTH_USER=admin
AUTH_PASSWORD=your-password
```

- If `AUTH_USER` / `AUTH_PASSWORD` are unset, a random pair is generated on startup, written to `data/secrets/auth.json` and printed in the startup log.
- To disable auth entirely: `AUTH_ENABLED=false` (not recommended on networks you don't control).
- Log out: visit http://127.0.0.1:8787/logout, then refresh.
- Restart the service after changing credentials.

### LAN / remote access

The server listens on `127.0.0.1` (localhost only) by default. To expose it:

```dotenv
HOST=0.0.0.0
```

Non-loopback hosts require TLS unless you explicitly set `ALLOW_INSECURE_REMOTE=true`. The server has built-in HTTPS support:

```dotenv
TLS_CERT_FILE=./data/secrets/cert.pem
TLS_KEY_FILE=./data/secrets/key.pem
```

Both paths must be set (PEM format) or startup is refused — the same applies to non-loopback HTTP without TLS. Alternatively put the service behind an HTTPS reverse proxy (Caddy/Nginx). Basic Auth credentials are sent as base64 in cleartext over HTTP, so don't expose it plaintext on networks you don't control.

## Cookie configuration

Store the Console session cookie in `data/secrets/cookie.txt` (gitignored). The file is **hot-reloaded**, no restart needed.

**Recommended: paste a whole cURL command, the parser handles it.**

How to get one: F12 → Network → pick any `https://opencode.ai/console/api/...` request → right-click **Copy as cURL**, then:

1. Open **Settings → Update Cookie** in the web UI and paste the whole thing;
2. Click **Parse preview** to confirm what was recognized (shows source, field name and masked value);
3. Click **Validate & save** — a backfill job is created automatically on success.

Supported pasted content:

| Pasted content | Supported |
|---|---|
| Full cURL command (bash `\` / cmd `^` line continuations, `-b` or `-H 'cookie: ...'`) | ✅ |
| DevTools "Copy request headers" block | ✅ |
| Single `Cookie: a=b; c=d` line | ✅ |
| Bare `a=b; c=d` cookie string | ✅ |
| Request URL only | ❌ (no cookie found) |

Alternative via CLI:

```powershell
# Pass a curl command or cookie string directly
npm run auth:set -- --cookie "__Host-console_session=...; oc_locale=zh"

# Or pipe a file (recommended, avoids quoting issues)
Get-Content curl.txt -Raw | npm run auth:set
```

## Sync strategy

| Job | Interval |
|---|---|
| Request logs | 5 min (`SYNC_LOGS_MS`, set to 60000 for 1 min) |
| Go quota status | 5 min |
| Service accounts / keys | 30 min |

- Syncs always run in the background, regardless of whether the page is open; the web UI only reads the local database.
- Progress is tracked via a `logs_covered_until` watermark; each sync re-covers the last 5 minutes to tolerate overlaps.
- Upstream pages are hard-capped at 100 items, paginated backwards with `until`; larger `limit` values return HTTP 400.
- Gaps longer than 90 minutes (sleep, offline, expired cookie) automatically create backfill jobs: chunked 6 hours at a time from oldest to newest, resumable.

## API

| Endpoint | Description |
|---|---|
| `/api/meta` | Page bootstrap metadata (accounts, models, data range, timezone, color defaults) |
| `/api/color-settings` (GET / PUT) | Read and save chart color settings |
| `/api/stats/summary` | Summary (cost, requests, success rate, tokens, cache hits, latency) |
| `/api/stats/timeseries` | Time series, `bucket=hour\|day`, `groupBy=account\|model\|none` |
| `/api/stats/breakdown` | Grouped rankings, `by=account\|account_model\|model\|app\|protocol\|outcome\|status` |
| `/api/logs` | Request log, server-side pagination and sorting |
| `/api/logs/:id` | Single log detail (attempts / raw JSON) |
| `/api/accounts` | Accounts, keys, last-7-day usage |
| `/api/status/latest`, `/api/status/history` | Quota status and history |
| `/api/health` | Auth status, coverage watermark, gaps, backfill progress |
| `/api/backfill/current`, `/api/backfill/history`, `/api/gaps` | Backfill jobs and data gaps |
| `/api/sync-runs` | Recent sync task runs |
| `/api/auth/status`, `POST /api/auth/parse`, `POST /api/auth/cookie` | Cookie status / parse-preview of pasted content (no save) / update (localhost only) |
| `POST /api/status/refresh` | Force-refresh quota status and service accounts |
| `POST /api/sync`, `POST /api/sync/backfill` | Manual sync / backfill |
| `/api/status-snapshot` | Latest Go quota snapshot |
| `/api/export.csv` | CSV export with current filters |

> All `POST` / `PUT` requests additionally require the header `x-opencode-usage: 1`, and cross-site `Origin` headers are rejected. The web UI sends it automatically; add it manually when using curl.

Filter parameters: `from`, `to` (epoch ms), `account` (repeatable), `model` (repeatable), `category=inference|api|all`, `outcome=succeeded|failed|rejected|cancelled|all` (defaults to `succeeded`), `status`, `q`, `page`, `pageSize`, `sort`, `order`.

## Layout

```
src/
  config.js            Configuration (.env loader)
  auth.js              Page login (HTTP Basic Auth)
  rate-limit.js        Login-failure / write-request rate limiting
  color-*.js           Chart color defaults and user settings persistence
  db/                  SQLite (node:sqlite) and schema
  opencode/            Console API client, cookie management
  sync/                Sync engine, backfill state machine
  routes/api.js        REST API
  server.js            Fastify + static pages + security headers + TLS
  scripts/             sync-once / auth-set
web/                   Frontend (Vue 3 + ECharts, no build step)
data/usage.db          SQLite data
data/secrets/cookie.txt
```

## Notes

- Uses the `node:sqlite` module built into Node 24 — no native compilation dependencies.
- The frontend requires no build; Vue / ECharts are copied from `node_modules` into `web/vendor`.
- The server listens on `127.0.0.1` only by default.

## License

[MIT](LICENSE)
