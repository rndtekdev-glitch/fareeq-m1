# VERIFY log

Every assumption the code makes about Salla, Meta or the law, and how to confirm it.
Update the **Status** column as we learn real payloads (use `npm run verify:fields` — it prints field names, never values).

Status: `OPEN` (not checked) · `DOCS` (seen in official docs, not yet in a real payload) · `CONFIRMED` (seen on the demo store / Meta test number) · `CHANGED` (reality differed; code updated)

| # | Item | Where in code | Status | How to verify | Notes / date |
|---|------|---------------|--------|---------------|--------------|
| V1 | Salla webhook header `X-Salla-Signature` = hex HMAC-SHA256 of raw body with the webhook secret; `X-Salla-Security-Strategy: Signature` | `src/security/signatures.ts` | DOCS | Real demo delivery: a 401 means the encoding differs (check base64 vs hex) | Header names from Salla webhook spec summary |
| V2 | Envelope `{event, merchant, created_at, data}`; store id is top-level `merchant` | `src/webhooks/routes.ts`, `src/salla/payload.ts` | DOCS | `npm run verify:fields` after a demo order | From PoC |
| V3 | `order.created` → `data.payment_method === "cod"` for COD | `src/salla/payload.ts` | DOCS (seen in API examples) | Demo COD order, check field list | |
| V4 | Customer phone at `data.customer.mobile` + `data.customer.mobile_code` | `src/salla/payload.ts` | OPEN | Demo COD order; if missing, fetch order details via API (M2) | Reader also tries `customer.phone`, `shipping.receiver.phone` |
| V5 | Total at `data.amounts.total.amount` / `.currency`; reference at `data.reference_id` | `src/salla/payload.ts` | OPEN | Demo order field list | |
| V6 | `app.store.authorize` → `data.access_token`, `data.refresh_token`, `data.expires` (unix seconds) | `src/salla/tokens.ts` | DOCS (PoC) | Install app on demo store, check field list (types only) | Code accepts seconds or ms |
| V7 | Token refresh: `POST https://accounts.salla.sa/oauth2/token`, form `grant_type=refresh_token`, returns `access_token`, `refresh_token`, `expires_in` | `src/salla/tokens.ts` | OPEN | First real refresh (force one on demo store near expiry) | Never auto-retried (single-use) |
| V8 | `POST /orders/{order_id}/tags {tag_name}` needs `orders.read_write` | `src/salla/client.ts` | DOCS | Confirm tap on demo store → tag visible on order | |
| V9 | `POST /orders/{order_id}/status {slug}` needs `orders.read_write` | `src/salla/client.ts` | DOCS | Set `COD_CONFIRMED_STATUS_SLUG`, confirm, check status | Which slug to use: pick from demo store statuses |
| V10 | Our app is granted `orders.read_write` in the Partner Portal | Portal | OPEN | Partner Portal → App → Scopes; a 401/403 on V8 means missing scope | orders.read is NOT enough |
| V11 | Salla retries failed webhook deliveries (~3 times) and expects a reply within ~30 s | `src/webhooks/routes.ts` | DOCS (PoC) | Stop API briefly during a demo order, watch retry | Handler is idempotent anyway |
| V12 | `app.uninstalled` arrives at the same webhook URL | `src/jobs/handler.ts` | DOCS (App Events) | Uninstall/reinstall on demo store | |
| V13 | Meta webhook signature header `X-Hub-Signature-256: sha256=<hex>` with app secret | `src/security/signatures.ts` | OPEN | First inbound tap; a 401 in logs means mismatch | |
| V14 | Interactive button reply at `messages[].interactive.button_reply.id`; template quick reply at `messages[].button.payload` | `src/whatsapp/client.ts` | OPEN | Tap both kinds on the test phone | |
| V15 | Graph API version in `META_GRAPH_BASE` (v23.0 placeholder) is current | `.env` | OPEN | Meta dashboard → API version | |
| V16 | Test number can only message verified test recipients; temporary token expires (~24 h) | Meta dashboard | OPEN | Meta API Setup page | Use system-user token for longer demos |
| V17 | Interactive buttons need an open 24-hour window; templates need Meta approval | `src/whatsapp/client.ts` | DOCS | Try without "hi" first → expect an error from Meta | |
| V18 | Demo store can take COD orders (payment method enabled) | Demo store settings | OPEN | Demo store → payment settings | |
| V19 | Production key management: per-store data keys wrapped by a KMS | `src/lib/crypto.ts` | OPEN (design) | Decide cloud + region (PDPL) | R1 dev uses one env key |
| V20 | Total number of apps on the Salla App Store (~832?) | — (business) | OPEN | apps.salla.sa in a browser, or Salla partner support | From PRD |
| V21 | COD share of Salla orders (SME stores) | — (business) | OPEN | Ask Salla partner team; measure on pilots | Sources disagree (72% shoppers vs 8% value) |
| V22 | Embedded login: `POST https://api.salla.dev/exchange-authority/v1/introspect`, header `S-Source: <app id>`, body `{token}`; answer has `merchant_id`, `user_id`, `exp` (date text) | `src/api/session.ts` | DOCS | Open the app inside the demo store dashboard | docs.salla.dev/embedded-sdk/authentication.md, 2026-12-28. Token lifetime is not documented. Salla's own SDK also sends `env`, `iss`, `subject`; the docs do not ask for them |

## Change history
- 2026-11-24 — created with M1 code (Phase 3 start).
