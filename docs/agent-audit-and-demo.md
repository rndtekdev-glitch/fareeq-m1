# Fareeq Agent Audit and CEO Demo Guide

> Old audit, kept for history. Login and COD timeouts were added later. See [the current status](14-roadmap-and-status.md).

Audit scope: the checked-out `feature/agents-fix` branch. This is a code audit, not a claim that the currently deployed service is running this branch. No service/browser was started and no production environment or database was changed.

## Executive summary

| Agent | Real status | Live-demoable now? | Main gap |
|---|---|---|---|
| COD Confirmation (`r1-cod-confirmation`) | Implemented, with integration/retry caveats | Yes, on a configured sandbox and demo store | Salla side effects are not recoverable after the COD flow is terminalized; the tag/status call can fail after that point. |
| Post-Delivery Thank You (`l1-thank-you`) | Implemented for the delivered event | Yes, if Salla emits the exact delivered status and the number is allowed | A failed send is recorded and then deduplicated; there is no automatic retry. |
| Low Stock Alert (`l1-low-stock`) | Demo-stub/catalog entry only | No | No worker trigger, notification implementation, migration seed, or supported toggle. |
| Voice AI (`r4-voice-ai`) | Partial; real transcription/classification, mock answers | Yes, but only as a visibly mock-data demo | It does not fetch sales/orders; the enable toggle is not supported or checked at runtime. |
| Human Handoff (`r5-human-handoff`) | Implemented demo workflow | Yes, with test recipients and demo-only access | App API accepts any non-empty Bearer token and uses one hardcoded staff identity; notification retry is not reliable. |

These are not five equally implemented autonomous agents. COD, thank-you, and handoff have actual webhook/message-to-side-effect paths. Voice has a real speech/intent path but hardcoded factual answers. Low stock is currently a label/manifest-like template, not an operating agent.

## How to read the status

- **Implemented** means there is a concrete runtime trigger and a code path to a persisted/externally visible effect. It does not mean every external failure is recoverable or production-grade.
- **Partial** means a real part of the advertised function exists, but an important advertised capability is stubbed or absent.
- **Demo-stub** means code/catalog representation exists, but the operational path needed to demonstrate the claimed behavior does not.
- The manifest trigger declarations and dashboard cards are not themselves proof of execution. The runtime worker branches and downstream clients/repos are the proof.

## 1. COD Confirmation — `r1-cod-confirmation`

**Status: Implemented.**

### Real end-to-end chain

1. `src/webhooks/routes.ts` `handleSallaWebhook` verifies the raw Salla signature, ignores merchants other than `DEMO_STORE_ID`, encrypts and persists the event, and queues `salla.event`.
2. `src/jobs/handler.ts` `handleSalla` handles the exact event name `order.created`. It checks that the store is active and that `r1-cod-confirmation` is enabled before calling `CodService.onOrderCreated`.
3. `src/salla/payload.ts` `readCodOrder` needs an order `id`; COD is recognized only when `payment_method` or `payment.method`, lowercased, is exactly `cod`. It reads phone/name and optional order total/reference from known payload paths. The declared manifest filter is not the runtime filter; this parser/service check is.
4. `src/cod/service.ts` creates a unique `cod_flows` row with encrypted customer fields and a 90-day `delete_after`, then calls the real WhatsApp Cloud API client.
5. Unless `WA_COD_TEMPLATE_NAME` is configured, `src/whatsapp/client.ts` sends an interactive Arabic prompt resembling: `مرحباً {name}، طلبك رقم {reference} بمبلغ {amount} قيد التأكيد. الرجاء تأكيد الطلب أو إلغاؤه.` The buttons carry `cod:confirm:{flowId}` / `cod:cancel:{flowId}`. With a configured template, Meta controls the displayed text; the code supplies the template name, language, order reference/amount, and button payloads.
6. A later Meta button webhook goes through `handleMeta` to `CodService.onButtonReply`. The code verifies the sender's phone hash against the flow and does a compare-and-set state transition. Confirm adds the configured tag (default `COD-confirmed`) to the real Salla order; cancel adds `COD-cancel-requested` and deliberately does **not** cancel the order. The customer gets the fixed Arabic confirmation/cancel acknowledgement if the send is allowed. `COD_CONFIRMED_STATUS_SLUG`, if set, additionally changes Salla order status after confirmation.

The persisted flow is in `cod_flows`; audit events include `cod.send_confirmation`, `cod.confirmed`, and `cod.cancel_requested`. A successful send logs `cod confirmation sent`; the webhook handler logs `order.created handled` with the service result.

### Toggle and identity

- The Dashboard toggles `r1-cod-confirmation`; `src/jobs/handler.ts` checks that stored state at `order.created`, so pause genuinely prevents new flows/messages. Existing flows/button taps are not disabled by pausing the agent.
- The ID is consistent among `src/cod/manifest.ts`, `migrations/004_seed_cod_agent.sql`, `src/db/pgRepo.ts`, `src/ui/agent-toggles.ts`, and `src/api/app-api.ts`.
- `getStoreAgents` treats COD as enabled by default when there is no store-specific override. Explicitly verify/enable it before the demo rather than assuming the card's appearance means it is enabled.

### Real versus fixed/demo behavior and caveats

- Salla order/tag/status and WhatsApp send operations are real external calls. The interactive prompt's fallback copy, tag defaults, and customer acknowledgements are code-defined, not AI-generated.
- No COD carrier is read or checked by this implementation. The order must have COD in the payment-method field the parser recognizes; a carrier setup may matter to the store checkout, but is not a Fareeq agent prerequisite in this code.
- The COD state is advanced before the Salla tag/status calls. If the Salla call fails after the compare-and-set, a repeated button tap sees a terminal flow and is ignored; there is no outbox/reconciliation path to retry the missing tag. Treat that as a real reliability limitation, not a happy-path guarantee.
- An outbound WhatsApp recipient must be in `WA_TEST_RECIPIENT_ALLOWLIST`; otherwise the flow is stored as skipped and no prompt is sent.
- The 90-day `delete_after` is recorded, but this codebase does not prove a running deletion job.

### Live demo script

**Prerequisites**

- Run the code from this branch (see the environment checklist below); configure the demo Salla store and active Salla token.
- Subscribe the Salla app to `order.created`; set the correct `DEMO_STORE_ID`; verify Salla webhook signing.
- Enable COD Confirmation.
- Use a COD checkout/order with a customer phone that is both a Meta sandbox-verified recipient and in `WA_TEST_RECIPIENT_ALLOWLIST`.
- For the code-generated Arabic interactive prompt, leave `WA_COD_TEMPLATE_NAME` empty. If using a Meta template, it must already be approved and its rendered text is Meta-configured.
- The store needs the Salla `orders.read_write` permission for the order tag. No carrier field is required by Fareeq.

**Perform**

1. Place a new cash-on-delivery order in the demo store.
2. Tap **تأكيد الطلب** in WhatsApp.

**Show**

- WhatsApp: the fallback Arabic confirmation prompt and then `تم تأكيد طلبك، شكراً لك ✅` (subject to sandbox send success).
- Salla order: the `COD-confirmed` tag, or the configured `COD_CONFIRMED_TAG`; optional status update only when `COD_CONFIRMED_STATUS_SLUG` is non-empty.
- Database: a `cod_flows` row for that Salla order, moving from awaiting confirmation to `confirmed`; logs include `cod confirmation sent` and `cod flow closed`.
- Optional contrast: tapping cancel sets `COD-cancel-requested`; it does not cancel the order.

## 2. Post-Delivery Thank You — `l1-thank-you`

**Status: Implemented for a narrow delivered-status trigger.**

### Real end-to-end chain

1. Salla sends `order.status.updated`; the normal signed webhook route persists the encrypted event and queues it to the worker.
2. `src/jobs/handler.ts` `readStatusUpdate` accepts the order nested under `data.order` (as well as a flat order object). It looks for a status slug first, then a name, and accepts only `delivered` or `تم التوصيل`. `completed` / `تم التنفيذ` is explicitly excluded.
3. The worker checks active store state and the `l1-thank-you` enabled value, reads the order ID and normalized customer phone, and atomically claims that store/order in `agent_delivery_attempts`.
4. It sends `THANK_YOU_MESSAGE` through WhatsApp. If a valid HTTPS review link is configured, it appends `يسعدنا معرفة رأيك بتجربتك: {link}`. It records the attempt as sent/failed and writes an audit row on success.

Customer message (without a review link): `شكراً لطلبك من متجرنا! نتمنى أن تعجبك مشترياتك.`

### Toggle, identity, migration, and caveats

- The ID `l1-thank-you` is consistent in `src/agents/templates.ts`, `migrations/005_seed_thank_you_agent.sql`, `src/db/pgRepo.ts`, UI, and API. Migration 005 seeds the agent, per-store default for stores present at migration time, and `agent_delivery_attempts`.
- Its toggle is checked in the worker at delivery time. The repo's default for stores without an override is enabled, so verify the actual state in the Dashboard/API.
- Review-link settings use `GET/PUT /app-api/v1/agents/l1-thank-you/settings`. The API accepts HTTPS only; the worker independently rejects non-HTTPS stored values and sends thank-you only.
- Actual Salla status/order/customer-phone data and WhatsApp delivery are real. Message text is fixed Arabic; the review link is merchant-configured.
- A send failure is marked `failed` and the webhook path returns normally; the unique delivery claim prevents a later event/retry from sending again. There is no automatic send retry/reconciliation.
- The worker needs the **delivered** status event subscription. Completed is not a substitute. Missing/unusable order phone causes a skip, with no fallback phone.

### Live demo script

**Prerequisites**

- Salla app subscribed to `order.status.updated`, correct demo merchant, valid token, and a working webhook/worker.
- Enable Post-Delivery Thank You. Configure an HTTPS review URL in the Dashboard if you want to demonstrate the appended review request.
- Use an order/customer phone allowed by both the Meta sandbox and `WA_TEST_RECIPIENT_ALLOWLIST`.

**Perform**

1. Start with a demo order whose customer phone is allowlisted.
2. Change its Salla status to the exact delivery status slug `delivered` (or the exact Arabic status name `تم التوصيل` when a usable slug is absent). Do not use `completed` / `تم التنفيذ`.

**Show**

- WhatsApp: the exact thank-you string above; with review link, the appended Arabic review sentence and configured URL.
- Database: one `agent_delivery_attempts` row keyed by store, agent `l1-thank-you`, and the Salla order ID, with status `sent`.
- Worker log: `post-delivery message sent` with `reviewRequestSent` true/false.
- Replay the same delivered status for the same order to show de-duplication: it should not send a second message.

## 3. Low Stock Alert — `l1-low-stock`

**Status: Demo-stub/catalog entry only; not operational.**

### What exists and what does not

- `src/agents/templates.ts` contains a template definition claiming a `salla.product.updated` trigger with `stock_below: 5` and a `core.notifyMerchant` tool.
- The worker in `src/jobs/handler.ts` has no `product.updated` branch and no low-stock notifier. It processes order creation, order status updates, abandoned carts, and Meta messages; a product update does not cause the claimed alert path.
- `migrations/004_seed_cod_agent.sql` through `006_human_handoff.sql` do not seed `l1-low-stock` or create low-stock runtime data.
- The ID appears in the hardcoded agent-list fallback and dashboard ordering, but `src/api/app-api.ts` only allows COD, thank-you, and handoff toggles. A low-stock toggle request is rejected as unavailable (409). The dashboard UI also disables this card.
- There is no proven merchant-facing WhatsApp/email/inbox alert and no saved low-stock event/result.

### Live demo script

**Cannot demonstrate a real low-stock alert live from this branch.** Do not lower inventory and imply that Fareeq will notify the merchant; there is no worker implementation to do it.

If useful to the CEO, show the disabled Low Stock card and make a non-production API request to `PATCH /app-api/v1/agents/l1-low-stock` with `{ "enabled": true }`; the expected result is 409 / “This agent is not available yet.” That rejection is the honest proof of current state, not an alert demo.

## 4. Voice AI — `r4-voice-ai`

**Status: Partial. Real audio transcription and intent classification; operational answers are mock data.**

### Real end-to-end chain

1. A signed Meta messages webhook containing an audio message is persisted and queued by `src/webhooks/routes.ts`.
2. `src/jobs/handler.ts` `handleMeta` records the inbound voice message in the conversation, downloads its media through `WhatsAppClient.downloadMedia`, then calls `transcribeAudio`.
3. `src/lib/stt.ts` uses Groq Whisper (`whisper-large-v3-turbo`) when `GROQ_API_KEY` exists, falling back to local `Xenova/whisper-tiny` via ffmpeg/WASM. Local transcription is configured with Arabic language. The transcript replaces the encrypted `[Voice message]` placeholder in the conversation.
4. `src/lib/intent.ts` asks Groq for one of `sales_today`, `pending_orders`, `talk_to_human`, or `unknown`. If the key is absent or the call/parsing fails, it returns `unknown`.
5. `talk_to_human` can invoke the separate human handoff workflow. For the other intents the worker sends hardcoded values, not live Salla results: `1,500 SAR (Mock Data)` for sales and `5 pending orders (Mock Data)` for pending orders. Unknown intent gets a fixed “didn't understand” response.

### Toggle, identity, migration, and limits

- `r4-voice-ai` appears in the display-order/fallback list, but has no migration seed; the API does not allow toggling it, and the worker does not check this ID's enabled state before handling audio.
- `migrations/002_plugin_core.sql` creates general voice operator/command tables, but this message path does not use them to authenticate a merchant/staff speaker or record voice command actions.
- Audio is downloaded to temporary files for transcription and removed; the conversation stores the transcript/placeholder, not the original voice recording.
- Thus, actual transcription and classifier output may be live, but there is no live sales/order query, merchant-authenticated voice command, or reliable switch to turn this path off as an agent.

### Live demo script

**Prerequisites**

- Meta webhook `messages` subscription and valid sandbox WhatsApp setup; the sender must be a permitted test number. Make sure the worker can reach Meta media and either Groq or the local model download.
- For a repeatable, clearly labeled demo, an allowlisted verified phone and a working Groq key avoid first-use local model download. Never present the canned figures as actual store data.
- If demonstrating voice-triggered handoff, separately enable Human Handoff and configure its staff notification recipient if desired.

**Perform**

1. Send a WhatsApp voice note asking “What were my sales today?” or “How many pending orders?” (English/Arabic transcription quality is provider/audio dependent).
2. To show the actual human-routing connection instead, say a clear request for a human; verify the transcript/LLM classifier and handoff separately.

**Show**

- For the sales/pending-order demo, the customer receives a response that explicitly contains `1,500 SAR (Mock Data)` or `5 pending orders (Mock Data)`. State plainly that these are fixed placeholders.
- The inbox conversation records the transcript. Logs include `voice intent parsed` and transcription provider logs, but not the transcript text.
- A request for a human can create a real `handoffs` row only if `r5-human-handoff` is enabled; that demonstrates handoff, not live voice analytics.
- There is no actual Salla sales/pending-order query or supported Voice AI enable toggle to demonstrate.

## 5. Human Handoff — `r5-human-handoff`

**Status: Implemented demo workflow; not production-grade staff routing/authentication.**

### Exact trigger and end-to-end chain

1. A signed Meta webhook with a text message or audio message is persisted and queued.
2. Text handoff is a substring check in `src/jobs/handler.ts` `isHumanHandoffIntent`: case-insensitive `human`, `agent`, Arabic `انسان` (with hamza forms `أإآ` folded to `ا`), or `موظف`. Plain text “help” alone does **not** match this keyword function.
3. Voice is transcribed, then matches those same keywords **or** the Groq classifier returns `talk_to_human`; the LLM prompt includes requests like “help me.” The LLM is optional because the keyword path remains.
4. `requestHumanHandoff` verifies `r5-human-handoff` is enabled. It persists an encrypted conversation/handoff and source message; uniqueness constraints prevent duplicate source-message handoffs and more than one open handoff per conversation. It enqueues `handoff.notify` before sending the customer acknowledgement.
5. Customer acknowledgement: `تم تسجيل طلبك في صندوق وارد المتجر. سيرد عليك أحد الموظفين في أقرب وقت.` plus English equivalent. If saving/queueing fails, the customer gets an explicit failure message rather than a false transfer confirmation.
6. Staff use `/inbox` and the `/app-api/v1/handoffs` endpoints: list/detail, claim, reply, resolve. Claim moves pending to assigned. Replies use WhatsApp and are persisted with client idempotency keys. While pending/assigned, later customer text is recorded but the bot sends no automated reply; later voice is transcribed into the thread and the bot stays silent. Explicit resolve returns the conversation to normal processing.
7. An optional staff WhatsApp notification is sent only if a store recipient is configured; the inbox is still the primary queue. The notification says `New customer handoff #{id} is available in the Fareeq store inbox.`

Tables: `conversations`, `handoffs`, `conversation_messages`; staff number is encrypted in `store_agents.settings`. Migration 006 seeds the agent and schema.

### Toggle, identity, security, and caveats

- `r5-human-handoff` is consistent across `src/agents/handoff.ts`, migration 006, API, worker, and inbox. It is seeded disabled for stores at migration time; new stores default disabled in `getStoreAgents`. Handoff requests are actually gated by this enabled state.
- Handoff state is durable and store-scoped, but the production-grade multi-user staffing model is absent. Every claim/reply/resolve is attributed to `merchant@demo.com`; no distinct staff login, role, or assignment exists.
- **Security warning:** the App API checks that a Bearer token exists, but does not validate its value; `/inbox` is public. Do not expose this demo inbox/API to untrusted users or real customer conversations.
- The manual inbox has manual refresh only, no live push/polling.
- A staff notification failure is marked failed and swallowed by the worker, so pg-boss does not get a failure to retry. A crash after send but before status update can leave `claimed`; notification recovery is not production-grade.
- A configured recipient must also be on the outbound WhatsApp test allowlist. No recipient means notification is skipped, not that the handoff is lost: the inbox remains the queue.

### Live demo script

**Prerequisites**

- Enable Human Handoff in `/inbox`.
- Use a Meta sandbox-verified/allowlisted customer test number. Optionally configure a staff WhatsApp number in handoff settings and add it to both Meta's test recipients and `WA_TEST_RECIPIENT_ALLOWLIST`.
- Keep this in a controlled demo environment only; inbox/API authorization is not real staff authentication.

**Perform and show the whole lifecycle**

1. From the customer test phone send: `Please connect me to a human agent`.
2. Show customer acknowledgement and the new **pending** conversation in `/inbox` (backed by `handoffs` and `conversation_messages`). If a staff number is configured, show the notification; otherwise state that the inbox itself is the queue.
3. In the inbox, open the conversation and click **Claim conversation**. Show `assigned` / `merchant@demo.com`.
4. While assigned, send `Is anyone there?` from the customer. Show that it appears in the thread but gets no automatic bot response.
5. Reply from the inbox. Show the reply reaches the customer over WhatsApp and appears as a staff outbound message.
6. Click **Resolve / return to automation**, then send another ordinary customer text. Show that automation has resumed (the generic text reply path responds).

Do not claim the handoff is staffed by separate authenticated users, auto-assigned, monitored in real time, or production-secure.

## Agent IDs and migrations

| Agent | Canonical ID | Migration/runtime evidence |
|---|---|---|
| COD Confirmation | `r1-cod-confirmation` | Seeded by 004; parser/service and Salla worker branch perform the work. |
| Post-Delivery Thank You | `l1-thank-you` | Seeded by 005; delivery-attempt table and `order.status.updated` worker path. |
| Low Stock Alert | `l1-low-stock` | Only in template/fallback/UI display lists; no agent migration or worker execution. |
| Voice AI | `r4-voice-ai` | Only in fallback/UI display lists and intent/STT code; no agent seed or runtime toggle gate. |
| Human Handoff | `r5-human-handoff` | Seeded by 006; conversation/handoff tables and end-to-end worker/API/inbox. |

`src/db/migrate.ts` sorts and applies all `.sql` files sequentially, each in a transaction. The Postgres integration test asserts the complete ordered migration list (`001` through `006`) and that a second migration run applies none. In this audit run, that integration test ran against a localhost test-marked database and logged successful application of `001_init.sql`, `002_plugin_core.sql`, `003_staff_call_list_view.sql`, `004_seed_cod_agent.sql`, `005_seed_thank_you_agent.sql`, and `006_human_handoff.sql`. This proves the migrations apply cleanly in the tested PostgreSQL environment; it does **not** prove the demo/deployed database has applied them.

## Pre-demo environment checklist

1. **Make sure the running code is this branch.** `feature/agents-fix` is the audited branch. Either run this branch locally with the API and worker plus a current HTTPS tunnel, or deploy this branch and verify the deployed commit. Do not assume the existing/older deployment contains these changes. Point both Salla and Meta webhook callback URLs at the URL for the running branch:
   - Salla: `/webhooks/salla`
   - Meta: `/webhooks/meta`
   Local API/worker start scripts are `npm run dev:api` and `npm run dev:worker`; local webhooks require the configured tunnel. This audit did not start either process.
2. **Check Salla store/token.** `DEMO_STORE_ID` must equal the intended Salla merchant ID; all other Salla merchants are ignored. Ensure the app is installed, `app.store.authorize` has saved tokens, and the access/refresh tokens and OAuth app configuration still work. Token refresh is implemented, but an expired/revoked token or invalid refresh credentials will prevent Salla calls. Subscribe to `order.created` for COD and `order.status.updated` for thank-you.
3. **Check WhatsApp sandbox recipients.** Add every customer and optional staff demo phone to Meta's verified/test recipients **and** the comma-separated `WA_TEST_RECIPIENT_ALLOWLIST` configuration. The runtime blocks outbound messages to any other number. Configure valid `WA_PHONE_NUMBER_ID`, `WA_ACCESS_TOKEN`, Meta app secret/verify token and webhook subscriptions. An optional COD template must be approved by Meta; otherwise use the code's interactive fallback.
4. **Check migrations on the demo DB.** Confirm migrations 004, 005, and 006 (and predecessors 001–003) are applied to the actual demo database before using COD, thank-you, or handoff. The local test DB migration run is not evidence about the demo DB.
5. **Do not assume env values are valid from this audit.** `TEST_DATABASE_URL` in the audit environment was set and resolved to `localhost` with a test-marked database name; the repository's destructive-test guard allowed the integration run. No URL, credential, or `.env` value was printed. This says nothing about `DATABASE_URL`, Salla credentials, Meta credentials, Groq availability, or live-token validity.
6. **No COD carrier configuration is required by the Fareeq COD code.** Ensure the Salla order itself is a COD order with a recognized payment method; don't conflate the store's carrier/shipping setup with Fareeq's runtime trigger.
7. **Protect demo scope.** `APP_MODE=production` is refused by config, Salla is demo-store-bound, and outbound WhatsApp is allowlist-bound. Human Handoff App API authentication is weaker than those safeguards and must only be exposed in a controlled demo.

## Verification run for this audit

- `npm run typecheck`: passed.
- `npm run build`: passed.
- `npx vitest run`: 71 passed, 1 failed. The failure is `test/signatures.test.ts` “rejects a wrong secret, a changed body, a missing header and another strategy”; it expects false but received true at line 14. This is a Salla signature test failure, not an agent-specific test. The handoff/COD/thank-you tests and the local Postgres integration/migration tests passed in this run.
- No application server or browser was started. No agent behavior was changed.

## Code and test references

- Webhook intake and signature checks: `src/webhooks/routes.ts` (`handleSallaWebhook`, `handleMetaWebhook`).
- Event worker and triggers: `src/jobs/handler.ts` (`handleSalla`, `handleMeta`, `isHumanHandoffIntent`, `requestHumanHandoff`, `handleHandoffNotification`).
- COD parsing/orchestration: `src/salla/payload.ts` (`readCodOrder`), `src/cod/service.ts` (`onOrderCreated`, `onButtonReply`), `src/whatsapp/client.ts` (`buildCodPayload`, `sendCodConfirmation`).
- Agent definitions and migrations: `src/cod/manifest.ts`, `src/agents/templates.ts`, `src/agents/handoff.ts`, `migrations/004_seed_cod_agent.sql`, `migrations/005_seed_thank_you_agent.sql`, `migrations/006_human_handoff.sql`.
- Agent controls and inbox: `src/api/app-api.ts`, `src/ui/agent-toggles.ts`, `src/ui/handoff-inbox.ts`, `src/ui/handoff-inbox.html`.
- Relevant tests: `test/flow.e2e.test.ts`, `test/agents.test.ts`, `test/db.test.ts`, `test/dbGuard.ts`.
