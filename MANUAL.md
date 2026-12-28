# Fareeq AI — Installation and Operations Manual

This manual explains how to install Fareeq, run it locally, deploy it to Railway, and configure the external APIs it depends on.

It does **not** contain secret values. Put secrets only in a local `.env` file or in Railway variables. Never commit `.env`.

Product overview lives in [README.md](README.md). Field-verification notes live in [VERIFY_LOG.md](VERIFY_LOG.md).

---

## 1. What you are installing

Fareeq is one TypeScript codebase that runs as two Node.js processes plus PostgreSQL.

| Part | Role |
|---|---|
| API (`src/api.ts`) | Fastify HTTP server. Receives Salla and Meta webhooks, serves the dashboard, exposes `/health`. |
| Worker (`src/worker.ts`) | Separate process. Reads the queue, talks to Salla, WhatsApp, and Groq. |
| PostgreSQL | Stores tokens, webhook events, COD flows, conversations, and handoff requests. |
| Dashboard | Static Next.js export in `public/`, served by the API. |
| Queue | `pg-boss` on the same PostgreSQL database. |

Local URLs:

- Dashboard: `http://localhost:3000`
- Health: `http://localhost:3000/health`
- Salla webhook: `POST /webhook/salla` or `POST /webhooks/salla`
- Meta webhook: `GET/POST /webhook/meta` or `GET/POST /webhooks/meta`
- Dashboard API: `GET /app-api/v1/dashboard` (requires `Authorization: Bearer <token>`)
- Human handoff inbox: `http://localhost:3000/inbox`

Live API (current Railway domain):

- `https://fareeq-m1-production-0b086471.up.railway.app`
- Salla webhook: `https://fareeq-m1-production-0b086471.up.railway.app/webhook/salla`

R1 safety rules:

- `APP_MODE=production` is refused. Keep `APP_MODE=development`.
- Only the demo store in `DEMO_STORE_ID` is processed.
- WhatsApp messages are sent only to numbers in `WA_TEST_RECIPIENT_ALLOWLIST`.

---

## 2. Prerequisites

Install these before the first run.

| Tool | Required | Notes |
|---|---|---|
| Node.js | Yes | Version 22 or newer (`engines.node` in `package.json`). |
| npm | Yes | Comes with Node. |
| Git | Yes | To clone the repository. |
| Docker Desktop | Yes for local Postgres | Used by `docker compose`. |
| cloudflared | Yes for local webhooks | Creates a public HTTPS URL to `localhost:3000`. |
| Railway CLI | Yes for live deploy | `railway login`, `railway up`. |

Check versions:

```bash
node --version    # must be v22 or newer
npm --version
docker --version
docker compose version
cloudflared --version
railway --version
```

If Docker is installed but `docker info` cannot reach the daemon, start Docker Desktop and wait until it is ready.

---

## 3. Repository and npm dependencies

Clone the RNDTEK repository:

```bash
git clone https://github.com/rndtekdev-glitch/fareeq-m1.git
cd fareeq-m1
npm install
```

Runtime packages from [package.json](package.json):

| Package | Purpose |
|---|---|
| `fastify` | HTTP API |
| `@fastify/static` | Serves the dashboard from `public/` |
| `pg` | PostgreSQL client |
| `pg-boss` | Job queue on PostgreSQL |
| `dotenv` | Loads local `.env` |
| `zod` | Validates environment variables |
| `pino` | Logging |
| `groq-sdk` | Groq transcription and intent |
| `@xenova/transformers` | Local Whisper fallback when Groq is unavailable |
| `fluent-ffmpeg` / `ffmpeg-static` | Audio conversion for voice notes |

Useful npm scripts:

| Command | What it does |
|---|---|
| `npm install` | Install dependencies |
| `npm run dev` | Start local PostgreSQL, apply migrations to localhost, and run the API, worker, and dashboard |
| `npm run db:up` | Start local Postgres on port 5432 |
| `npm run migrate` | Apply SQL files in `migrations/` |
| `npm run dev:api` | Start the API with live reload |
| `npm run dev:worker` | Start the worker with live reload |
| `npm run build` | Compile API and maintained dashboard modules to `dist/` |
| `npm start` | Start the compiled API (`node dist/api.js`) |
| `npm run start:worker` | Start the compiled worker |
| `npm test` | Run unit tests |
| `npm run typecheck` | Type-check without emitting files |
| `npm run kill-switch -- status` | Show or change the emergency stop (section 8.1) |

Migrations currently in the repo:

1. `migrations/001_init.sql`
2. `migrations/002_plugin_core.sql`
3. `migrations/003_staff_call_list_view.sql`
4. `migrations/004_seed_cod_agent.sql`
5. `migrations/005_seed_thank_you_agent.sql`
6. `migrations/006_human_handoff.sql`
7. `migrations/007_reliability_and_approvals.sql`
8. `migrations/008_release_demo_handoffs.sql`
9. `migrations/009_cod_open_flows_index.sql`
10. `migrations/010_agent_action_audit.sql`
11. `migrations/011_run_approved_actions.sql`
12. `migrations/012_cart_recovery.sql`
13. `migrations/013_voice_llm_usage.sql`
14. `migrations/014_handoff_staff.sql`

---

## 4. External API dependencies

Fareeq cannot complete COD, voice, or handoff flows without these services.

### 4.1 Salla

**Used for:** merchant install, store tokens, order webhooks, order tags, optional order status updates.

**Where to get credentials:** [Salla Partner Portal](https://salla.partners/) → your app.

| Variable | Purpose |
|---|---|
| `SALLA_CLIENT_ID` | App client id |
| `SALLA_CLIENT_SECRET` | App client secret |
| `SALLA_WEBHOOK_SECRET` | Verifies `X-Salla-Signature` on incoming webhooks |
| `SALLA_APP_ID` | App ID from the Partner Portal. Dashboard login does not work without it |
| `SALLA_API_BASE` | Default `https://api.salla.dev/admin/v2` |
| `SALLA_OAUTH_TOKEN_URL` | Default `https://accounts.salla.sa/oauth2/token` |
| `DEMO_STORE_ID` | Merchant id of the demo store. Other stores are ignored. |
| `COD_CONFIRMED_TAG` | Tag written when the shopper confirms. Default `COD-confirmed`. |
| `COD_CANCEL_REQUESTED_TAG` | Tag written when the shopper cancels. Default `COD-cancel-requested`. |
| `COD_CONFIRMED_STATUS_SLUG` | Optional status slug. Leave empty to tag only. |

**Salla setup checklist:**

1. Create or open the Fareeq Communication App.
2. Copy client id, client secret, and webhook secret into `.env` or Railway.
3. Set the webhook URL:
   - Local: `https://<your-cloudflare-tunnel>/webhook/salla`
   - Live: `https://fareeq-m1-production-0b086471.up.railway.app/webhook/salla`
4. Enable signature verification.
5. Subscribe at least to `app.store.authorize`, `app.uninstalled`, `order.created`, and `order.status.updated` (for the thank-you message).
6. Grant `orders.read_write` so Fareeq can add tags.
7. Install the app on the **demo store only**.
8. Enable cash on delivery and shipping rates on the demo store, or checkout fails.

**Calls Fareeq makes to Salla:**

- `POST https://accounts.salla.sa/oauth2/token` to refresh tokens
- `POST {SALLA_API_BASE}/orders/{order_id}/tags`
- `POST {SALLA_API_BASE}/orders/{order_id}/status` when a status slug is configured

There is no `/callback` route. Easy Mode OAuth delivers tokens on the `app.store.authorize` webhook.

### 4.2 Meta / Facebook WhatsApp Cloud API

**Used for:** sending COD confirm/cancel buttons, receiving button taps, receiving voice notes, downloading audio.

**Where to get credentials:** [Meta for Developers](https://developers.facebook.com/) → your WhatsApp app → API Setup / App settings.

| Variable | Purpose |
|---|---|
| `META_GRAPH_BASE` | Default `https://graph.facebook.com/v23.0` |
| `META_APP_SECRET` | Verifies `X-Hub-Signature-256` |
| `META_WEBHOOK_VERIFY_TOKEN` | Must match the token you enter in the Meta webhook form |
| `WA_PHONE_NUMBER_ID` | WhatsApp phone number id |
| `WA_ACCESS_TOKEN` | Cloud API access token |
| `WA_COD_TEMPLATE_NAME` | Approved template name, for example `cod_confirmation`. If empty, Fareeq sends an interactive button message. |
| `WA_COD_TEMPLATE_LANG` | Template language. Default `ar`. |
| `WA_TEST_RECIPIENT_ALLOWLIST` | Comma-separated digits-only phones that may receive messages in R1 |

**Meta setup checklist:**

1. Create a Meta app with WhatsApp enabled.
2. Use the test number while the app is in sandbox.
3. Add team phones as test recipients in Meta **and** in `WA_TEST_RECIPIENT_ALLOWLIST`.
4. Copy App Secret, phone number id, and access token.
5. Choose a verify token and put the same value in `META_WEBHOOK_VERIFY_TOKEN`.
6. Set the webhook callback URL:
   - Local: `https://<your-cloudflare-tunnel>/webhook/meta`
   - Live: `https://fareeq-m1-production-0b086471.up.railway.app/webhook/meta`
7. Subscribe to WhatsApp message webhooks.
8. If you use a template, wait until Meta approves it.

**Calls Fareeq makes to Meta:**

- `POST {META_GRAPH_BASE}/{WA_PHONE_NUMBER_ID}/messages`
- `GET {META_GRAPH_BASE}/{media-id}` to download voice notes

Notes:

- Temporary Meta tokens expire after about 24 hours. Replace `WA_ACCESS_TOKEN` before a demo.
- Sandbox can message verified test numbers only.
- Interactive buttons work inside the 24-hour customer-care window. Templates are needed outside that window.
- Production messaging requires Meta Business Verification.

### 4.3 Groq

**Used for:** Arabic/English voice-note transcription and intent classification.

**Where to get the key:** [Groq Console](https://console.groq.com/) → API Keys.

| Variable | Purpose |
|---|---|
| `GROQ_API_KEY` | Optional but recommended. If missing, transcription falls back to a local Whisper model and intent returns `unknown`. |

Models used by the code:

- Transcription: `whisper-large-v3-turbo`
- Intent: `openai/gpt-oss-20b`

### 4.4 PostgreSQL

**Used for:** tokens, webhook events, COD state, queue jobs, dashboard data.

Local Docker credentials are defined in [docker-compose.yml](docker-compose.yml):

```text
user: fareeq
password: fareeq_local_only
database: fareeq
host: localhost
port: 5432
```

Local `DATABASE_URL`:

```text
postgres://fareeq:fareeq_local_only@localhost:5432/fareeq
```

On Railway, do **not** copy this local URL. Set the API and worker `DATABASE_URL` from the Railway Postgres service, for example `${{Postgres.DATABASE_URL}}`.

### 4.5 Encryption keys

These are generated by you. They are not issued by Salla, Meta, or Groq.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Run that twice and put different values in:

| Variable | Purpose |
|---|---|
| `FIELD_ENCRYPTION_KEY` | Encrypts stored tokens and sensitive fields. Must be 32 bytes, base64. |
| `PHONE_HASH_KEY` | Separate 32-byte base64 key for hashing phone numbers. |

If you change these keys after data is stored, previously encrypted values cannot be read.

### 4.6 Other environment variables

| Variable | Purpose |
|---|---|
| `APP_MODE` | Use `development`. `production` refuses to start in R1. |
| `PORT` | Local default `3000`. Railway injects its own `PORT`. |
| `LOG_LEVEL` | Default `info`. |

Copy the template, then fill it yourself:

```bash
cp .env.example .env
```

See [.env.example](.env.example) for the full list. Required values are validated at startup by [src/config.ts](src/config.ts). If a required name is missing, the process exits with `Invalid or missing settings: ...`.

---

## 5. Run locally

Use two terminals for the API and worker, plus a third if you need a public webhook URL.

### 5.1 Create `.env`

```bash
cp .env.example .env
```

Fill every required value. For local work, set:

```text
APP_MODE=development
PORT=3000
DATABASE_URL=postgres://fareeq:fareeq_local_only@localhost:5432/fareeq
```

Keep the local database URL in `.env`. Do not point your laptop at Railway Postgres unless you intentionally want to use the live database.

`.env` is git-ignored. Railway does not read this file.

### 5.2 Start the local stack

Start Docker Desktop, then run the complete local stack from the repository root:

```powershell
npm run dev
```

The script starts the local Postgres container, applies pending migrations, and runs the API and worker with live reload. It refuses to run migrations unless `DATABASE_URL` points to localhost. The dashboard is served by the API at `http://localhost:3000` (or the configured `PORT`).
It builds the API, maintained agent-toggle module, and handoff inbox script first; the generated Next.js dashboard files are not edited.
The standalone handoff inbox is maintained in `src/ui/` and served by Fastify; it does not modify `public/_next`.

Human handoff endpoints (they need the same session as the dashboard):

- `GET /app-api/v1/handoffs` and `GET /app-api/v1/handoffs/:id`
- `POST /app-api/v1/handoffs/:id/claim`
- `POST /app-api/v1/handoffs/:id/replies` with `clientMessageId` and `text`
- `POST /app-api/v1/handoffs/:id/resolve` to explicitly resume automation
- `POST /app-api/v1/approvals/:id/decide` with `decision`: `approved` or `rejected`
- `POST /app-api/v1/staff-call-list/cod/:id/resolve` with `outcome`: `confirmed` or `cancel_requested`. It tags the Salla order
- `POST /app-api/v1/staff-call-list/approval/:id/dismiss` to remove an expired approval
- `GET/PUT /app-api/v1/agents/r5-human-handoff/settings` to read or set the legacy single staff WhatsApp recipient (fallback)

#### Staff management

Each store keeps a roster of staff members who receive the handoff alert on WhatsApp. The roster lives in the `handoff_staff` table (migration `014_handoff_staff.sql`); name and number are encrypted at rest and the lookup hash uses the same keyed hash as customer phones. The merchant manages the roster from the handoff inbox page (Staff section):

- `GET /app-api/v1/agents/r5-human-handoff/staff` — list active staff
- `POST /app-api/v1/agents/r5-human-handoff/staff` with `{ name, waNumber, role? }` — add staff (idempotent on `waNumber`: a deactivated row with the same number is reactivated)
- `PATCH /app-api/v1/agents/r5-human-handoff/staff/:id` with any of `name`, `waNumber`, `role` — edit staff
- `DELETE /app-api/v1/agents/r5-human-handoff/staff/:id` — soft deactivate; the row stays for audit

When a handoff is created, every active staff member receives the WhatsApp alert. If the list is empty the handoff falls back to the legacy single `staffPhone` setting and logs "no staff configured, using store number"; if neither is set the notification is "skipped" and the inbox remains the queue of record. All staff writes are audited with the signed-in Salla user (`handoff.staff.create`, `handoff.staff.update`, `handoff.staff.deactivate`).

#### Runtime enablement

When the Human Handoff agent is paused from the dashboard, no new handoff is created and no notification is sent for subsequent inbound messages; the customer receives a clear "Human handoff is paused" reply and the server logs "handoff disabled for store". Pending or assigned handoffs created before the pause stay in the inbox; staff can still reply and resolve them. Inbound customer messages continue to be stored on the conversation thread while the agent is paused.

Staff actions record the signed-in Salla user, for example `salla:987654`. Staff notifications use the existing WhatsApp integration and are sent only to a configured, allowlisted number. Migration `006_human_handoff.sql` creates the persisted conversation and handoff schema; migration `014_handoff_staff.sql` adds the per-store staff roster.

Press Ctrl+C to stop the API and worker. The Postgres container remains running.

### 5.3 Sanity check

```bash
curl http://localhost:3000/health
# {"ok":true}

curl -I http://localhost:3000/
# dashboard HTML

curl -i http://localhost:3000/app-api/v1/dashboard
# 401 Please sign in from your Salla dashboard

npm run dev:login
# prints a link to the dashboard that works for one hour
```

Open the printed link in a browser. It only works with a local database.

### 5.4 Public tunnel for Salla and Meta webhooks

Salla and Meta cannot call `localhost`. Start a Cloudflare quick tunnel:

```bash
cloudflared tunnel --url http://localhost:3000
```

Copy the `https://<random>.trycloudflare.com` URL, then set:

- Salla webhook: `https://<random>.trycloudflare.com/webhook/salla`
- Meta webhook: `https://<random>.trycloudflare.com/webhook/meta`

Quick-tunnel URLs change every time `cloudflared` restarts. Update both portals after a restart.

Check the public health endpoint:

```bash
curl https://<random>.trycloudflare.com/health
```

### 5.5 Tests

```bash
npm test
```

Database tests run only when `TEST_DATABASE_URL` is set. To start the test database:

```bash
docker compose up -d db_test
```

Then point `TEST_DATABASE_URL` at `localhost:5433`.

### 5.6 Local demo flow

1. Confirm the API, worker, Postgres, and tunnel are running.
2. Confirm Salla and Meta webhook URLs use the current tunnel.
3. Place a cash-on-delivery order on the demo store, using an allowlisted test phone.
4. The shopper should receive a WhatsApp confirm/cancel message.
5. After the tap, the Salla order should receive `COD-confirmed` or `COD-cancel-requested`.
6. To test the post-delivery agent, enable it in the dashboard and optionally save the store's HTTPS review link. An order whose status becomes delivered (not completed) sends the existing thank-you; it includes a review request only when that link is configured. Repeated events for the same order are suppressed.

---

## 6. Deploy live on Railway

The current live project is `fareeq-m1` on the RNDTEK Railway account. The API service is also named `fareeq-m1`. PostgreSQL is a separate Railway service.

### 6.1 Login and link

```bash
railway login
railway whoami
railway link
```

Select the RNDTEK workspace, project `fareeq-m1`, environment `production`, and service `fareeq-m1`.

If the project does not exist yet:

```bash
railway init --name fareeq-m1
```

### 6.2 Add PostgreSQL

```bash
railway add --database postgres
```

### 6.3 Set Railway variables

Set these on the **API service** and again on the **worker service**. Do not upload `.env`.

Required:

- `APP_MODE=development`
- `LOG_LEVEL=info`
- `DEMO_STORE_ID`
- `WA_TEST_RECIPIENT_ALLOWLIST`
- `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
- `FIELD_ENCRYPTION_KEY`
- `PHONE_HASH_KEY`
- `SALLA_CLIENT_ID`
- `SALLA_CLIENT_SECRET`
- `SALLA_WEBHOOK_SECRET`
- `SALLA_APP_ID`
- `SALLA_API_BASE`
- `SALLA_OAUTH_TOKEN_URL`
- `META_GRAPH_BASE`
- `META_APP_SECRET`
- `META_WEBHOOK_VERIFY_TOKEN`
- `WA_PHONE_NUMBER_ID`
- `WA_ACCESS_TOKEN`
- `WA_COD_TEMPLATE_NAME`
- `WA_COD_TEMPLATE_LANG`
- `GROQ_API_KEY`
- `COD_CONFIRMED_TAG`
- `COD_CANCEL_REQUESTED_TAG`

Do not set `PORT` on Railway. Railway provides it.

Example:

```bash
railway variables --service fareeq-m1 --set "APP_MODE=development"
railway variables --service fareeq-m1 --set "DATABASE_URL=\${{Postgres.DATABASE_URL}}"
```

Repeat for every secret. Never paste those values into chat, tickets, or this manual.

### 6.4 Build and start commands

Railway / Railpack needs a start command. This repo provides:

```json
"build": "tsc -p tsconfig.json",
"start": "node dist/api.js",
"start:worker": "node dist/worker.js"
```

The API service uses `npm start`. The worker service must use `npm run start:worker`.

### 6.5 Deploy the API

From the repo root:

```bash
railway up
```

Then check:

```bash
railway status
railway logs --deployment --lines 80
```

A healthy API log contains `api listening`.

### 6.6 Create a public domain

```bash
railway domain
```

Current domain:

```text
https://fareeq-m1-production-0b086471.up.railway.app
```

### 6.7 Run migrations on Railway Postgres

The Railway `DATABASE_URL` is usually an internal hostname, so `railway run npm run migrate` from a laptop may fail. Use one of these:

1. Open a public TCP proxy for Postgres, then run migrate with that public URL, or
2. SSH into the API service with a current Railway CLI and run:

```bash
node dist/db/migrate.js
```

Confirm `001` to `011` are applied. Migrate before starting the new version.

### 6.8 Deploy the worker

Create a second service, for example `fareeq-worker`, from the same repo. Give it the same variables as the API, including the Railway `DATABASE_URL`. Set its start command to:

```text
npm run start:worker
```

The worker does not need a public domain. It must stay running, or webhooks will be stored and never processed.

### 6.9 Point Salla and Meta at the live URLs

- Salla: `https://fareeq-m1-production-0b086471.up.railway.app/webhook/salla`
- Meta: `https://fareeq-m1-production-0b086471.up.railway.app/webhook/meta`

If you switch from a local tunnel to Railway, update both portals. If you switch back to local testing, put the tunnel URLs back.

### 6.10 Post-deploy checks

```bash
curl https://fareeq-m1-production-0b086471.up.railway.app/health
curl -I https://fareeq-m1-production-0b086471.up.railway.app/
curl -i https://fareeq-m1-production-0b086471.up.railway.app/app-api/v1/dashboard
```

Expected:

- `/health` → `{"ok":true}`
- `/` → dashboard HTML
- dashboard API without a bearer token → `401`

Then place a demo COD order and confirm the worker logs show the WhatsApp send and Salla tag.

---

## 7. Architecture of a live request

```mermaid
flowchart LR
  Salla[Salla store] -->|signed webhook| API[Fastify API]
  Meta[Meta WhatsApp] -->|signed webhook| API
  API --> DB[(PostgreSQL)]
  API --> Queue[pg-boss queue]
  Queue --> Worker[Worker]
  Worker --> SallaAPI[Salla Admin API]
  Worker --> MetaAPI[WhatsApp Cloud API]
  Worker --> Groq[Groq]
  Worker --> DB
  Dashboard[Dashboard] -->|GET /app-api/v1/dashboard| API
```

---

## 8. Troubleshooting

| Symptom | What to check |
|---|---|
| `Invalid or missing settings` | A required `.env` or Railway variable is empty. The error lists names only. |
| `APP_MODE=production is disabled` | Set `APP_MODE=development`. |
| API cannot connect to Postgres | Docker Desktop is running, `npm run db:up` succeeded, and local `DATABASE_URL` uses `localhost:5432`. |
| `docker info` cannot connect | Start Docker Desktop and wait for the daemon. |
| Webhooks never arrive locally | `cloudflared` is running, and Salla/Meta use the current tunnel URL. |
| Webhook returns 401 | `SALLA_WEBHOOK_SECRET` or `META_APP_SECRET` does not match the portal. |
| Events ignored | `DEMO_STORE_ID` does not match the store that sent the webhook. |
| No WhatsApp message | Kill switch is off (`npm run kill-switch -- status`), worker is running, the phone is on the allowlist and Meta test list, and `WA_ACCESS_TOKEN` has not expired. |
| Salla tag not written | App has `orders.read_write`, and the store token was saved after install. |
| Store token missing after install | Check API logs for `app.store.authorize`, then uninstall and reinstall on the demo store. |
| Checkout fails on the demo store | Enable cash on delivery and shipping rates. |
| Dashboard shows 0 | Older versions looked up the wrong store id. Deploy a version that includes `build/v1`. |
| Railway build fails with no start command | `package.json` must contain `"start": "node dist/api.js"`. |
| Railway API starts then crashes | A required Railway variable is missing, or migrations have not been run. |

### 8.1 Emergency stop (kill switch)

The command changes the database in `DATABASE_URL`. It works at once, without a restart.

```bash
npm run kill-switch -- status
npm run kill-switch -- on global "wrong messages going out"
npm run kill-switch -- on store <Salla merchant id> "why"
npm run kill-switch -- on agent r1-cod-confirmation "why"
npm run kill-switch -- off global
```

On Railway, SSH into the API service and use `node dist/tools/killSwitch.js on global "why"`.

#### 8.1.1 Cart recovery (R2) switches

R2 cart recovery is **off by default** on every store. It has two independent off-switches:

- Per store, in the `cart_recovery_settings` table:
  ```sql
  INSERT INTO cart_recovery_settings (store_id, cart_recovery_enabled, cart_recovery_delay_minutes)
  VALUES (<store id>, true, 30)
  ON CONFLICT (store_id) DO UPDATE SET cart_recovery_enabled = EXCLUDED.cart_recovery_enabled;
  ```
  While `cart_recovery_enabled = false`, abandoned.cart events are logged and nothing is sent.
- Globally, as an environment variable: set `CART_RECOVERY_KILL_SWITCH=true` and restart the API
  and worker. While it is on, no cart recovery message goes out, whatever any store has set.

Other R2 rules (also enforced by the code):

- +30 minute delay (per store `cart_recovery_delay_minutes`). The cart state is re-checked
  before sending; if an order was placed for the same cart, the send is cancelled.
- Riyadh quiet hours: never between 22:00 and 09:00 local time. A send that falls inside is
  deferred to 09:00.
- PDPL marketing consent: `marketing_consent.granted = true` for that store+shopper. Without
  consent, the send is logged ("no consent") and cancelled. COD confirmation is transactional
  and is NOT gated by this consent.
- One message per cart, ever. The `cart_recovery_sent_at` column is set when the message leaves;
  a cart row with a value there is never resent.

While it is on:

- No WhatsApp message and no Salla change goes out. A global or store stop also stops staff replies and call-list answers. An agent stop does not stop staff.
- Webhooks are still saved. Shopper answers are saved, and Salla gets them after the stop ends.
- COD orders that arrive during the stop go to the staff call list after the normal waiting time.

To see what agents did:

```sql
SELECT created_at, actor, agent_id, tool, target, decision, reason, result
FROM audit_log WHERE action = 'agent.action' ORDER BY id DESC LIMIT 50;
```

`result` is `ok`, `failed`, `refused` or `waiting_for_approval`. `started` means the app stopped before it saved the result, so check whether the message arrived.

### 8.2 Approved actions

After staff press Approve, the worker checks the rules again and runs the action. It never runs one twice.

| `action_requests.status` | Meaning |
|---|---|
| `pending` | Waiting for staff. After 24 hours it moves to the staff call list |
| `approved` | Waiting for the worker. If the worker is off for more than an hour, the action is not run |
| `executing` | Running now. After 10 minutes it shows as "not sure it worked" |
| `executed` | Done |
| `not_done` | It did not happen (a rule, the kill switch, or Salla/Meta said no). Staff can do it by hand |
| `unclear` | It may have happened. **Check first**, then do it by hand if needed |
| `rejected`, `expired`, `closed` | Finished without running |

Do not set a row back to `approved` by hand if it is `unclear` or `executing`. The action could happen twice.

---

## 9. Security rules

- Never commit `.env`, `.env.*`, or `.history/`.
- Never paste tokens, webhook secrets, or database passwords into chat or screenshots.
- Use the demo store only.
- Keep the WhatsApp allowlist limited to team test numbers.
- Rotate `WA_ACCESS_TOKEN` when Meta expires it.
- Keep `FIELD_ENCRYPTION_KEY` and `PHONE_HASH_KEY` stable for a given database.

---

## 10. Quick command sheet

Local:

```bash
npm install
cp .env.example .env
# fill .env, keep DATABASE_URL on localhost
npm run db:up
npm run migrate
npm run dev:api
npm run dev:worker
cloudflared tunnel --url http://localhost:3000
npm test
```

Railway:

```bash
railway login
railway link
railway add --database postgres
# set variables on API and worker
railway up
railway domain
# migrate Railway Postgres
# deploy worker with start command: npm run start:worker
```

Support: `support@rndtek.co.uk`
