Fareeq AI (فريق AI)

An AI Revenue Team for Salla merchants. Built by RNDTEK.

Website: https://fareeq-website.vercel.app/
Support: support@rndtek.co.uk
Salla app type: Communication App (Public App), Easy Mode OAuth
Status: submitted for Salla review. WhatsApp is in Meta Sandbox mode. See Current status.

Markers in this file: [CONFIRM] means the detail must be checked against the repository or the running system and filled in. Nothing marked this way is claimed as fact.

Table of contents
What Fareeq AI does
Current status
Architecture
Tech stack
Repository layout
Configuration and environment variables
Running locally
Deployment
Salla integration
Meta WhatsApp integration
Data flows
Security and privacy
Known limitations
Troubleshooting
Documentation index
Team and contact
What Fareeq AI does

Salla merchants lose revenue through missed COD confirmations, slow follow-ups and manual customer support. Fareeq AI is an AI revenue team that acts on store events and talks to the merchant's customers on WhatsApp. The dashboard presents five AI agents.

Working and tested today:

Capability	What it does
WhatsApp COD confirmation	A cash-on-delivery order on Salla triggers a WhatsApp message with Confirm and Cancel buttons. The customer's answer is synced back to the Salla order as a tag.
Post-delivery thank-you	An enabled agent sends a thank-you when the order status becomes delivered (not completed). It adds a review request only when the store has saved a valid HTTPS review link; repeated delivery events for the same order do not send again.
Voice AI (Arabic / English)	A customer's WhatsApp voice note is transcribed with Groq. Fareeq AI replies in Arabic or English.
Human handoff	When enabled, a WhatsApp text request or voice-note handoff intent creates an encrypted conversation and handoff in PostgreSQL, notifies every active staff member on the merchant-managed roster (or the legacy fallback number if empty), and appears in the maintained `/inbox` page. The merchant adds, renames, and deactivates staff from the dashboard. Staff can claim, reply, and explicitly resolve; automation stays paused until resolution. Toggling the agent off blocks new handoffs and notifications without removing existing open handoffs.

Anything not listed above is not part of the tested product.

The post-delivery review link is optional and stored in that store's `store_agents.settings`. The dashboard manages it through `GET` and `PUT /app-api/v1/agents/l1-thank-you/settings`; sending a blank value clears the link.

Current status
Area	Status
Salla Communication App	Submitted for Salla review. Salla has requested a technical demo meeting.
Previous Salla app (General App, Custom Mode OAuth)	Kept as a backup and rollback. Not deleted.
Meta WhatsApp	New Meta app created, WABA subscribed, webhooks working. Sandbox mode.
Core flows	COD confirmation and post-delivery thank-you are implemented; voice-note handling remains limited, and human handoff is implemented for the demo store with a demo claimant identity.
Backend	Deployed on Railway with PostgreSQL.
Dashboard	The static Next.js export is served by the API. COD, post-delivery, and handoff switches persist through the API. The separate maintained handoff inbox is served at `/inbox`; generated Next.js assets are unchanged.
Landing page	Deployed on Vercel.
Architecture
Railway
signed webhooks
signed webhooks
send messages
audio
text
order tags
GET /app-api/v1/dashboard
Salla store and API
Customer on WhatsApp
Merchant staff
Fastify API
Worker
PostgreSQL
Next.js dashboard served from the public folder
Meta WhatsApp Cloud API
Groq voice transcription
Vercel landing page

How it works:

Salla and Meta send signed webhooks to the Fastify API. The API verifies each signature and stores each event once.
The API hands the work to the worker, which runs the agent logic: it calls the Salla API, sends WhatsApp messages and sends audio to Groq.
PostgreSQL is the single store of record for tokens, events, conversations and handoff requests.
The dashboard reads its data through GET /app-api/v1/dashboard.
Tech stack
Layer	Technology
API	Node.js, Fastify
Worker	Node.js, a separate process from the API
Database	PostgreSQL (Railway)
Dashboard	Next.js (React), built with v0, static export served by Fastify
Messaging	Meta WhatsApp Cloud API
Voice transcription	Groq
Hosting	Railway (API, worker, database, dashboard), Vercel (landing page)
Tests	Vitest. [CONFIRM] current test count and setup.

[CONFIRM] Whether a language model generates the reply text, and which provider. If one does, list it here and in the privacy document.

Repository layout

[CONFIRM] Replace this section with the real tree. Known parts:

Part	Repository / service name
API	fareeq-m1 (Railway service, Nixpacks builder)
Worker	fareeq-worker (Railway service)
Database migrations	001 to 011 in the repo. Live database had 001 to 003 on 10 December 2026. [CONFIRM] before deploying.
Dashboard	Next.js export in the Fastify public folder
Landing page	Separate Vercel project
text
[CONFIRM: paste the output of `tree -L 2` here]
Configuration and environment variables

Secrets live in environment variables (Railway in production, a local .env file in development). They are never committed to the repository. Ship an .env.example with empty values.

Variable	Purpose	Where set
SALLA_CLIENT_ID	Salla app client id	Railway
SALLA_CLIENT_SECRET	Salla app client secret	Railway
SALLA_WEBHOOK_SECRET	Verifies the signature of Salla webhooks	Railway
SALLA_APP_ID	Needed for dashboard login (Partner Portal app ID)	Railway
Database connection string	PostgreSQL access	Railway. [CONFIRM] variable name
Meta / WhatsApp access token, phone number id, app secret, webhook verify token	WhatsApp Cloud API and Meta webhook checks	Railway. [CONFIRM] variable names
Groq API key	Voice transcription	Railway. [CONFIRM] variable name
Token encryption key	Encrypts stored credentials	[CONFIRM] whether used and its name

Never paste real values into this file, into chat or into screenshots.

Running locally

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env` and fill in the local development values. Never commit `.env`.
3. Start Docker Desktop, then run `npm run dev`. This builds the API and maintained dashboard toggle module, starts local PostgreSQL, applies localhost migrations, and runs the API and worker. The dashboard is served at `http://localhost:3000`.
4. Run `npm test` for the unit and end-to-end tests.

`npm run build` compiles both server code and the maintained dashboard module into `dist/`. Run it before starting a compiled service directly; `npm run dev` runs it automatically.

Webhooks need a public URL. For local work, use a tunnel (for example cloudflared) and set that URL in both the Salla Partner Portal and the Meta app. Quick tunnels change their URL on every restart, so update both places each time.

Deployment
Railway: the API (fareeq-m1) and the worker (fareeq-worker) run as separate services, plus Railway PostgreSQL. The builder is Nixpacks. The dashboard is served from the API's public folder.
Vercel: hosts the landing page only.
After a deploy: check that both services are running, that the migrations have run, and that the Salla and Meta webhooks still verify.
Hosting region: [CONFIRM] decision pending (PDPL implications).
Salla integration

App: Fareeq AI (فريق AI), Communication App (Public App), Easy Mode OAuth.

Install and token flow

A merchant installs the app.
Salla sends the app.store.authorize webhook to the API. There is no /callback.
The API verifies the signature with SALLA_WEBHOOK_SECRET and saves the store id and tokens in PostgreSQL.
The worker uses the saved token for later Salla API calls.

Configured in the Salla Partner Portal: scopes, webhooks with signature verification, trusted IPs and pricing plans. [CONFIRM] exact scopes and subscribed events, and copy them here from the Portal screen.

Rollback app: the older General App with Custom Mode OAuth (/callback) is kept as a backup. It uses a different token path, so do not mix the two apps in configuration or logs. [CONFIRM] token expiry on the rollback app before relying on it.

Demo store: use the Salla demo store for all testing. Cash on delivery must be enabled on the store's shipping carrier, or checkout fails.

Meta WhatsApp integration
A new Meta app exists, the WhatsApp Business Account is subscribed, and webhooks are working with signature verification.
Sandbox mode: outbound messages can only reach verified test numbers. No real customer has been messaged.
Production requires Meta Business Verification. No date is promised, because timing depends on Meta's review.
Meta temporary access tokens expire after about 24 hours. Check the token before any demo or test.
[CONFIRM] WhatsApp message template approval status before production.
Data flows
COD confirmation
A customer places a cash-on-delivery order in the Salla store.
Salla sends the order webhook. The API verifies the signature, stores the event once and answers quickly.
The worker loads the order and the store token, and checks that the payment method is cash on delivery.
The worker sends the customer a WhatsApp message with Confirm and Cancel buttons.
The customer's tap returns as a signed Meta webhook.
The worker adds a tag to the Salla order that records the answer, and saves the outcome in PostgreSQL.
Voice AI
The customer sends a WhatsApp voice note.
Meta sends the webhook. The API verifies and stores it.
The worker retrieves the audio and sends it to Groq for transcription.
The worker prepares a reply in the customer's language (Arabic or English) and sends it through the Meta Cloud API.
The transcript and the reply are saved. [CONFIRM] whether the audio file itself is kept.
Human handoff
The worker stores inbound WhatsApp messages and customer/store identity encrypted in PostgreSQL. When the handoff agent is enabled, a handoff is persisted and its notification job is enqueued before the customer receives confirmation.
Staff use `/inbox` to view the conversation, claim it, and reply over the existing WhatsApp Cloud API. While a handoff is pending or assigned, the bot does not send automated replies to that conversation. Staff must explicitly resolve it to return control to automation.
Staff WhatsApp notifications are sent to every active member on the per-store handoff staff roster (managed from the dashboard); if the roster is empty the legacy single staff number is used as a fallback. The inbox remains the primary queue. The API serves the demo store only. Staff sign in through Salla, and each action records the Salla user ID. When the handoff agent is paused from the dashboard, no new handoff or notification is created and the customer receives a clear paused message; existing open handoffs remain and can still be answered.

Human handoff APIs (all under `/app-api/v1`, using the dashboard session from `POST /session`):
`GET /handoffs`, `GET /handoffs/:id`, `POST /handoffs/:id/claim`, `POST /handoffs/:id/replies`, `POST /handoffs/:id/resolve`, `GET/PUT /agents/r5-human-handoff/settings` (legacy fallback number), and the staff roster endpoints `GET/POST /agents/r5-human-handoff/staff`, `PATCH/DELETE /agents/r5-human-handoff/staff/:id`.
Migration `006_human_handoff.sql` seeds `r5-human-handoff` and creates the conversation, handoff, and encrypted-message tables. Migration `014_handoff_staff.sql` adds the per-store staff roster (`handoff_staff`) used for notifications.

Full diagrams are in the Technical Architecture & End-to-End Data Flow document.

Security and privacy
Salla webhook signatures are verified with SALLA_WEBHOOK_SECRET. Meta webhook signatures are verified too. Events that fail verification are rejected.
Trusted IPs are configured in the Salla Partner Portal.
Secrets are kept in environment variables, not in source code.
Each incoming event is stored once, so retried webhooks are not processed twice.
Fareeq AI does not cancel orders on its own. Customer answers are written back as tags.
[CONFIRM] encryption of tokens and customer fields at rest, and database access controls.
Data processed: store tokens, order data, customer phone numbers, WhatsApp messages, voice notes and handoff requests.
Third-party services: Salla, Meta WhatsApp Cloud API, Groq, Railway, Vercel (landing page only).
Retention periods, hosting region and deletion on uninstall: [TO BE CONFIRMED BY RNDTEK LEGAL]. See the Privacy & Data Handling Document.

No security or compliance certification is claimed.

Known limitations
Limitation	Detail	Resolution
Meta Sandbox	WhatsApp messages reach verified test numbers only.	Complete Meta Business Verification and move to production.
Dashboard live data	Works on build/v1. Approve only saves the decision; approved actions are not run yet.	PLAN.md item 13.

Likely causes of the dashboard issue (to check, not yet confirmed):

The API address is fixed at build time in the static export, and the value was missing or wrong when the export was built.
/app-api/* is registered after the static file handler, so the API path returns the dashboard page instead of JSON.
The endpoint returns 401, 403 or 404, and the page falls back to 0.
The JSON field names do not match what the page expects.
CORS, only if the page and the API are on different origins.
Troubleshooting
Symptom	Check
Store token not saved after install	Check the Railway logs for the app.store.authorize webhook. Confirm the signature secret and the store id handling. Uninstall and reinstall.
Checkout fails on the demo store	Cash on delivery and shipping rates must be set on the carrier.
No WhatsApp message arrives	Check the logs for a send error. Confirm the number is on the Meta test list and the Meta token has not expired.
Webhooks stopped working after a restart	If using a tunnel, the URL changed. Update it in both Salla and Meta.
Salla API calls start failing for a store	The stored token may be invalid or expired. Reinstall on the demo store to issue a new one.
Dashboard shows 0	Deploy a version that includes build/v1. See Known limitations.
Documentation index
Document	Purpose
Fareeq AI: One-Pager Product Overview	Executive summary for leadership and Salla
Technical Architecture & End-to-End Data Flow	Components, diagrams and the four main flows
Privacy & Data Handling Document	Data accessed, sub-processors, storage, retention, deletion (for Salla review)
Live Demo Script & Checklist	Demo steps and speaking points
Team and contact
Role	Person
Salla side, core platform, CEO updates	Awais
Meta / WhatsApp, QA	Ekremah
Documentation and review	Maria, Sameen
Decisions, company accounts	CEO (Sir Ali)

##  Webhook railway
https://fareeq-m1-production-0b086471.up.railway.app/webhook/salla

Support: support@rndtek.co.uk

Version 0.1, 18 December 2026. Maintained by RNDTEK.
