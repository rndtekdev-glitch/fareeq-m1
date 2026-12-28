# Changelog

## Unreleased (branch `build/v1`)

### Fixed
- auth(embedded): Salla's real PASETO payload layout is `JSON + 64-byte Ed25519 signature + unpredictable zero padding`, so neither `json-full` nor `json-stripped64` matches in production (Railway hex preview confirmed `7b 22 64 61 74 61 22 3a 7b 22 6d 65 72 63 68 61 6e 74` = `{"data":{"merchant`). Added a `json-prefix-scan` decoder that walks the UTF-8 text respecting string literals and backslash escapes, matches the top-level `{`/`}` pair, and parses just that prefix; it sits between the `json-stripped64` and `cbor-full` attempts so any payload whose first object closes cleanly decodes without reaching CBOR. Node's utf8 decoder replaces invalid bytes with U+FFFD, so binary in the trailer doesn't throw the walker.
- auth(embedded): the PASETO v4 payload is not always JSON — Salla's `v4s.public` variant may use CBOR (per PASERK v4s). The decoder tries JSON on the whole buffer, JSON on the buffer minus the 64-byte Ed25519 signature, `json-prefix-scan`, CBOR on the whole buffer, then CBOR on the buffer minus 64 bytes; the first that produces an object wins. Every attempt — success or no-decoder-matched — logs the payload byte length and the first and last 32 bytes as hex, plus which coder matched. `readClaims` also looks for the merchant in `merchant` as a bare number/string, `sub`, `sid` and `store_id`, and for the user in `sub`, `uid` and `id`. Added `cbor-x` to dependencies.
- auth(embedded): **temporary demo unblock.** Salla's embedded page tokens are PASETO v4 (`v4s.public.*`) and `oauth2/user/info` rejects the v4s key prefix with 401 "Unknown key prefix"; the correct introspection endpoint for this prefix is not publicly documented. `POST /app-api/v1/session` detects a `v4s.public.` / `v4.public.` prefix and decodes the payload **locally without verifying the Ed25519 signature**, extracts `merchant_id` and issues a session only when the store is installed in our `stores` table. A `TODO(auth-paseto-verify)` in `src/api/session.ts` tracks the signature-verify work that must land before non-demo onboarding. Non-PASETO tokens still go through the `oauth2/user/info` HTTP path.
- auth(embedded): point Salla introspection at `https://accounts.salla.sa/oauth2/user/info` (GET + `Authorization: Bearer <token>`). The previous default, `oauth2/token/info`, returns 404 globally and does not exist on Salla. `readClaims` reads the wrapped `{data: {id, merchant: {id, ...}}}` shape; when the response omits `app_id` or `exp` the route logs a warning and enforces the `merchant_id` match against installed stores. On any non-2xx reply the warn log includes the full Salla URL and the first 200 chars of the response body (new `HttpError.bodyPreview`) so Railway logs show exactly what Salla said.
- auth(embedded): Salla introspection-based session exchange. `POST /app-api/v1/session` now accepts the Salla token either on the JSON body or as `Authorization: Bearer`, raises the body-length clamp from 4 KB to 16 KB (real Salla PASETO tokens exceed 4 KB, which was tripping the live 400), and returns 403 with "Install the app on your Salla store first" when the store isn't in our `stores` table.

### Added
- R5 human handoff v1 complete: a dynamic staff roster managed from the dashboard (add, rename, deactivate), replacing the single hardcoded notification number. Every active staff member receives the handoff alert on WhatsApp. If no staff are configured the handoff falls back to the legacy per-store `staffPhone` setting and logs "no staff configured, using store number" (or "skipped" if neither is set).
- R5 handoff runtime enablement: when the handoff agent is paused, the inbound webhook, voice intent and text intent paths skip handoff creation and notification, log "handoff disabled for store", and tell the customer handoff is paused. Pending/assigned handoffs created before the pause stay in the inbox; staff can still reply and resolve them, but no new ones are created.
- New API endpoints under `/app-api/v1/agents/r5-human-handoff/staff`: `GET` (list active), `POST` (create), `PATCH /:id` (edit), `DELETE /:id` (soft deactivate). All writes require a dashboard session and are audited with the Salla user id (`handoff.staff.create`, `handoff.staff.update`, `handoff.staff.deactivate`).
- Handoff inbox UI gains a Staff management section (table + add form + deactivate button) next to the existing fallback-number input.
- Migration 014 adds `handoff_staff` with a unique `(store_id, wa_number_hash)` index and a `(store_id, is_active, created_at)` listing index. Name and number are encrypted at rest; `wa_number_hash` uses the same keyed hash as `phone_hash` for lookups.
- R6 voice reply: real conversational answers for inbound WhatsApp voice notes via Groq chat (same key as Whisper transcription). Fast model `GROQ_CHAT_MODEL_FAST` is tried first and escalates to `GROQ_CHAT_MODEL` when the reply is empty or very short. Per-store daily token budget `VOICE_DAILY_TOKEN_BUDGET` (default 20000); over the budget we fall back to the previous fixed template and log "voice budget exhausted". The system prompt enforces same-language reply (Arabic or English), ≤ 80 words, polite Saudi-appropriate tone, and refuses medical/legal/financial advice. Any voice command that would change store state (coupon, price, hide product, cancel/refund order, stock) is NEVER auto-run — it is recorded as an approval request on `action_requests` with `channel='voice'`.
- Migration 013 adds `voice_llm_usage` for the daily budget counter.
- R2 cart recovery, v1 safe (off by default). New setting `cart_recovery_enabled` per store and new env `CART_RECOVERY_KILL_SWITCH` for a global stop. Delivery is delayed by `cart_recovery_delay_minutes` (default 30); the cart state is re-checked before sending and the send is cancelled if an order was placed. Riyadh quiet hours 22:00–09:00 defer sending to 09:00. PDPL marketing consent is checked (cart recovery only; COD confirmation is unaffected). One message per cart, ever, tracked by `cart_recovery_sent_at`.
- Migration 012 adds `cart_recovery_settings`, `cart_recovery_attempts`, and `marketing_consent` tables.
- Agent on/off, handoff inbox and thank-you improvements from `feature/agents-fix`.
- CI workflow: typecheck, build, and all tests with Postgres. It first runs when the branch is pushed.
- Docs: START_HERE, build guide, roadmap, tracker, plan and status report.
- Real dashboard login. Staff open Fareeq inside Salla. We check Salla's token, then give a one-hour session.
- COD reminder: one reminder after 2 hours without an answer, never from 22:00 to 09:00 Riyadh time.
- COD timeout: 4 hours after the reminder, the order goes to the staff call list.
- Live dashboard: approvals, staff call list and customer conversations, in English and Arabic. It refreshes every 30 seconds.
- Dashboard buttons: approve, reject, confirmed, wants to cancel, dismiss, claim, open.
- The staff call list shows the customer's name, phone and order amount to signed-in staff.
- One gate for every agent action (`src/core/actions.ts`). It checks the kill switches, the store, the agent's rules and its limits, and writes one audit row.
- Kill switch command for everything, one store or one agent: `npm run kill-switch`. It works at once.
- Limits: messages we start per shopper per day, and actions per agent per hour.
- An answer given while Fareeq is stopped is saved, and Salla is told later (checked every 30 minutes, for up to 7 days).
- Audit rows for agent on/off and agent settings changes.
- Approved actions now run by themselves, at most once each (`src/core/approvals.ts`). The rules are checked again first.
- An approved action that did not run, or may not have worked, goes to the staff call list with its details.
- `npm run dev:login` prints a dashboard link for local work.
- New settings: `SALLA_APP_ID` (**needed for login**), `COD_REMINDER_AFTER_MINUTES`, `COD_TIMEOUT_AFTER_MINUTES`, `COD_MESSAGES_PER_SHOPPER_PER_DAY`.
- Migrations 007, 008, 009, 010 and 011. **Run `npm run migrate` before starting this version.**

### Fixed
- Dashboard reads the correct store.
- A webhook is no longer lost if the queue fails. The provider's retry starts the job.
- The reply box in the inbox stays hidden until you claim a conversation.
- A COD message or Salla tag is no longer lost if WhatsApp or Salla fails once.
- Approve and reject work. Requests expire after 24 hours and move to the staff call list.
- Salla webhooks with a strategy other than `Signature` are refused.
- `npm start` exists again.

### Security
- The app does not start if `COD_CONFIRMED_STATUS_SLUG` would cancel, refund or delete an order.
- The fixed `demo-token` is gone. Junk, changed and expired sessions are refused.
- Other websites can no longer call the API from a browser (no CORS headers).
- Handoffs, approvals and logins record the real Salla user.
- New approval requests store their input encrypted.
- Salla webhook log lines include the merchant id.

### Removed
- Fake sales numbers in voice replies, the made-up phone number, and invented staff list data.

### Known limits
- No current agent step needs approval, so the approval list stays empty until AI suggestions arrive (item 15).
- Shopper opt-out is not stored yet, and Salla permissions are not checked before a call (Salla refuses it instead).
- A COD order that arrives during a stop is not messaged later. It goes to the staff call list.
- Before an approved action runs, Fareeq does not read the order again from Salla. If staff changed the order in between, Fareeq does not know.
- The live lists are a script added to the built dashboard, because its Next.js source is not in this repo.
- Login is tested with a stand-in for Salla, not yet inside the real Salla dashboard.
- A reminder can still go out if the store cancelled the order in Salla after the first message.
- On the first run, old unanswered COD orders all move to the staff call list. No messages are sent for them.
- Rows written to `action_requests` by older versions still contain plain text.
- If a message is sent but saving the result fails, a retry can send it twice.
