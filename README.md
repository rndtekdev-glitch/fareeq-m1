# Fareeq — R1 COD Confirmation Agent (Milestone M1)

Fareeq confirms cash-on-delivery (COD) orders on WhatsApp for Salla merchants.
This repo is **R1 only**, and **M1** is the thin CEO demo:

> Salla demo store COD order → `order.created` webhook (signature verified) → WhatsApp **Confirm / Cancel**
> buttons from the Meta **test** number → shopper taps → order tagged in Salla.

> **STOP — safety rules built into the code**
> - `APP_MODE=production` refuses to start. R1 is demo-store only.
> - Webhooks from any store other than `DEMO_STORE_ID` are ignored (answered 200, nothing stored).
> - WhatsApp sends only to numbers on `WA_TEST_RECIPIENT_ALLOWLIST`. Everything else is blocked and logged.
> - Cancel never cancels an order. It only adds the tag `COD-cancel-requested` (approval queue comes in M2).
> - Logs show field **names**, never values. Payloads and phone numbers are stored encrypted.

## 1. What you need on your laptop

- Node.js 22+ and npm
- Docker Desktop (for Postgres) — or any Postgres 16
- A tunnel: `cloudflared` (recommended) or `ngrok`
- Claude Code (optional, to work on the repo)
- Access to: Salla Partner Portal (CEO account) with the **demo store**, and a Meta developer app with the WhatsApp **test number**

## 2. First-time setup

```bash
git clone <your-remote> fareeq   # or unzip the delivered archive
cd fareeq
npm install
cp .env.example .env             # then fill .env yourself — never paste secrets in chat
docker compose up -d db          # local Postgres on port 5432
```

Put this line in `.env` for the local database (local-only password from docker-compose.yml):

```
DATABASE_URL=postgres://fareeq:fareeq_local_only@localhost:5432/fareeq
```

Generate the two encryption keys and paste them into `.env`:

```bash
node -e "console.log('FIELD_ENCRYPTION_KEY=' + require('crypto').randomBytes(32).toString('base64'))"
node -e "console.log('PHONE_HASH_KEY=' + require('crypto').randomBytes(32).toString('base64'))"
```

Create the tables:

```bash
npm run migrate
```

## 3. Run the tests

```bash
npm test                                   # unit + flow tests (no network, no database needed)
docker compose up -d db_test               # optional: Postgres for integration tests on port 5433
TEST_DATABASE_URL=postgres://fareeq:fareeq_local_only@localhost:5433/fareeq_test npm test
npm run typecheck
```

Expected: **7 test files, 43 tests passed** with `TEST_DATABASE_URL` set (39 without it; the Postgres file is skipped).

## 4. Start the app and the tunnel

Three terminals:

```bash
npm run dev:api        # terminal 1 — webhooks on http://localhost:3000
npm run dev:worker     # terminal 2 — the COD agent
cloudflared tunnel --url http://localhost:3000   # terminal 3 — prints https://<random>.trycloudflare.com
```

Check: `curl http://localhost:3000/health` → `{"ok":true}`

## 5. Connect Salla (demo store only)

In the Salla Partner Portal → your app:

1. **Scopes:** include **Orders: read & write** (`orders.read_write`) — needed to tag/update orders. (VERIFY in portal.)
2. **Webhooks / store events:** URL = `https://<tunnel>/webhooks/salla`, security strategy **Signature**, and copy the webhook secret into `SALLA_WEBHOOK_SECRET`.
3. Subscribe to: `order.created` (plus app events `app.store.authorize`, `app.uninstalled` are sent by Salla to the same URL — VERIFY).
4. Put the demo store's merchant id in `DEMO_STORE_ID`. Restart the API and worker after editing `.env`.
5. **Install the app on the demo store** (Easy Mode). The `app.store.authorize` webhook delivers the tokens; the worker stores them encrypted.
6. In the demo store, make sure **Cash on delivery** is enabled as a payment method (VERIFY where in demo store settings).

## 6. Connect WhatsApp (Meta TEST number only)

In the Meta developer dashboard → your app → WhatsApp → API Setup:

1. Copy the **Phone number ID** → `WA_PHONE_NUMBER_ID`; create a token → `WA_ACCESS_TOKEN`
   (the temporary token expires after about 24 hours — VERIFY; use a system-user token later).
2. Add your own phone as a **test recipient** (Meta only lets the test number message verified numbers),
   and put the same number in `WA_TEST_RECIPIENT_ALLOWLIST` (digits, e.g. `9665XXXXXXXX`).
3. App settings → copy **App secret** → `META_APP_SECRET`.
4. WhatsApp → Configuration → Webhook: callback `https://<tunnel>/webhooks/meta`, verify token = your own random
   string also set in `META_WEBHOOK_VERIFY_TOKEN`. Subscribe to the **messages** field.
5. Choose how the first message is sent:
   - **Quick demo (no template):** leave `WA_COD_TEMPLATE_NAME` empty. Send "hi" from your phone to the test
     number first — this opens the 24-hour window that interactive buttons need.
   - **Like production:** create a utility template `cod_confirm` (Arabic) with body variables `{{1}}` order ref and
     `{{2}}` total, and two quick-reply buttons (Confirm / Cancel). After Meta approves it, set `WA_COD_TEMPLATE_NAME=cod_confirm`.

## 7. Run the M1 demo

1. Place a COD order on the **demo store** with your allow-listed phone as the customer mobile.
2. Within seconds your phone gets the WhatsApp message with **تأكيد الطلب / إلغاء الطلب**.
3. Tap **تأكيد الطلب** → you get "تم تأكيد طلبك" and the order shows the tag **COD-confirmed** in the demo store.
4. Optional: set `COD_CONFIRMED_STATUS_SLUG` (e.g. a status slug from your demo store) to also move the status.
5. Record real payload **field names** (no values) for the VERIFY log:

```bash
npm run verify:fields
```

Paste the output into `VERIFY_LOG.md` and update the status of each item.

### What to screenshot for the CEO

1. Demo store checkout with **Cash on delivery** selected.
2. Terminal 1/2 logs: "salla webhook accepted" → "cod confirmation sent" (field names only, no personal data).
3. Phone: the WhatsApp message with the two buttons.
4. Phone: the confirmation reply after tapping.
5. Demo store order page showing the **COD-confirmed** tag (and status, if configured).
6. `npm test` output: all tests passing.

## 8. Project layout

```
src/
  api.ts / worker.ts        two processes (webhooks in, agent jobs out)
  app.ts                    builds Fastify app and services
  config.ts                 env checks + safety rules
  logger.ts                 pino; fieldNames() = names only
  security/signatures.ts    Salla + Meta HMAC on raw body
  salla/                    payload reader, token manager (single-use refresh in a lock), API client
  whatsapp/client.ts        Cloud API client with allowlist guard, button parsing
  cod/                      state machine + COD agent service
  webhooks/routes.ts        verify → save once → queue → 200
  queue/queue.ts            pg-boss (real) / inline (tests)
  db/                       Postgres repo, memory repo (tests), migrations runner
  tools/fieldReport.ts      prints field NAMES of real payloads for VERIFY_LOG.md
migrations/001_init.sql
test/                       Vitest unit, flow (e2e with fakes) and Postgres integration tests
VERIFY_LOG.md               every assumption we still need to confirm, with status
```

## 9. Not in M1 (coming next)

- M2: approval queue, reminder after 6 h, "unconfirmed" staff call list, custom sub-status.
- M3: merchant Embedded Page (Salla token introspection).
- M4: PDPL deletion jobs, AI free-text replies (Claude Haiku), monitoring.
