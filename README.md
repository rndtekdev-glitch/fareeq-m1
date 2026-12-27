# Fareeq AI (فريق AI)

An AI Revenue Team for Salla merchants. Built by RNDTEK.

- **Website:** https://fareeq-website.vercel.app/
- **Support:** support@rndtek.co.uk
- **Salla app type:** Communication App (Public App), Easy Mode OAuth
- **Status:** submitted for Salla review. WhatsApp is in Meta Sandbox mode. See *Current status*.

---

## Table of contents
- [What Fareeq AI does](#what-fareeq-ai-does)
- [Current status](#current-status)
- [What's new in v0.2 (28 Dec 2026)](#whats-new-in-v02-28-dec-2026)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Repository layout](#repository-layout)
- [Configuration and environment variables](#configuration-and-environment-variables)
- [Running locally](#running-locally)
- [Running with Docker](#running-with-docker)
- [Deployment](#deployment)
- [Salla integration](#salla-integration)
- [Meta WhatsApp integration](#meta-whatsapp-integration)
- [Data flows](#data-flows)
- [Security and privacy](#security-and-privacy)
- [Known limitations](#known-limitations)
- [Troubleshooting](#troubleshooting)
- [Documentation index](#documentation-index)
- [Team and contact](#team-and-contact)

---

## What Fareeq AI does

Salla merchants lose revenue through missed COD confirmations, slow follow-ups and manual customer support. Fareeq AI is an AI revenue team that acts on store events and talks to the merchant's customers on WhatsApp. The dashboard presents the AI agents.

**Working and tested today:**

| Capability | What it does |
|---|---|
| WhatsApp COD confirmation | A cash-on-delivery order on Salla triggers a WhatsApp message with Confirm and Cancel buttons. The customer's answer is synced back to the Salla order as a tag. |
| Post-delivery thank-you | An enabled agent sends a thank-you when the order status becomes `delivered`. It adds a review request only when the store has saved a valid HTTPS review link; repeated delivery events for the same order do not send again. |
| Voice AI (Arabic / English) | A customer's WhatsApp voice note is transcribed with Groq. Fareeq AI replies in Arabic or English. *(Reply currently uses a fixed template; full conversational reply is partial — see Known limitations.)* |
| Human handoff | When enabled, a WhatsApp text request or voice-note handoff intent creates an encrypted conversation and handoff in PostgreSQL, queues an optional staff WhatsApp notification, and appears in the maintained `/inbox` page. Staff can claim, reply, and explicitly resolve; automation stays paused until resolution. |
| Cart recovery (R2) — v1 safe | Off by default per store. After an abandoned cart it waits 30 min, respects Riyadh quiet hours (22:00–09:00), checks marketing consent (PDPL), and sends exactly one message per cart. Global kill switch via `CART_RECOVERY_KILL_SWITCH`. |

Anything not listed above is not part of the tested product.

The post-delivery review link is optional and stored in that store's `store_agents.settings`. The dashboard manages it through `GET` and `PUT /app-api/v1/agents/l1-thank-you/settings`; sending a blank value clears the link.

---

## Current status

| Area | Status |
|---|---|
| Salla Communication App | Submitted for Salla review. Salla has requested a technical demo meeting. |
| Previous Salla app (General App, Custom Mode OAuth) | Kept as a backup and rollback. Not deleted. |
| Meta WhatsApp | New Meta app created, WABA subscribed, webhooks working. **Sandbox mode** — production needs Meta Business Verification. |
| Core flows | COD confirmation, post-delivery thank-you and human handoff implemented and tested; cart recovery v1-safe (off by default); voice-note handling partial. |
| Auth | Fixed — real Salla embedded-token sign-in. The demo-token hole is closed on `build/v1` and merged to `main`. |
| Backend | Deployed on Railway with PostgreSQL. ⚠️ Live Railway still runs the pre-fix version until the next deploy. |
| Dashboard | Static Next.js export served by the API. Live data (approvals, staff call list, handoffs) works; approve/reject buttons work. |
| Landing page | Deployed on Vercel. |
| Tests | 148 passing, 15 skipped (need a test Postgres), 0 failing. |

---

## What's new in v0.2 (28 Dec 2026)

Highlights from the `build/v1` branch, merged into `main` on 28 Dec 2026 (PR #1, 13 commits, 79 files):

- **Real Salla auth** — embedded-token sign-in; demo-token and permissive CORS removed.
- **Reliability** — idempotent webhooks, proper retries; COD messages and order tags are no longer lost on transient failures. Logs scrubbed of phone numbers.
- **Dashboard live data** — the long-standing "shows 0" issue is resolved. The cause was a merchant-id mismatch in the backend repository layer, not the frontend fetch. Approve/reject buttons are wired end-to-end.
- **Agent gate + approval queue** — every risky action (money, cancellations, address or price changes, coupons, bulk messages) passes through a single gate and the approval queue. Nothing is auto-executed.
- **R2 Cart Recovery (v1-safe)** — off by default per store, 30-min delay, Riyadh quiet hours, PDPL consent check, one message per cart ever, global kill switch env var.
- **Docker local stack** — `Dockerfile`, `docker-compose.local.yml` and `scripts/local-fakes.mjs` allow running the full product (API + worker + Postgres) on a laptop without touching live systems.
- **Full local proof** — `test-evidence/` folder with command logs and dashboard screenshots. 53/56 scenario checks pass; the 3 that don't are unbuilt v2 features (low-stock watchdog, voice AI calls).
- **Migrations** — `001` through `012`. `012_cart_recovery.sql` adds `cart_recovery_settings`, `cart_recovery_attempts` and `marketing_consent`.
- **Docs** — new `START_HERE.md`, `MANUAL.md` §8.1.1, `docs/14-roadmap-and-status.md`, `docs/15-live-run.md`, `progress/tracker.csv`, `CHANGELOG.md`.

---

## Architecture

```
Salla store  ──signed webhooks──►  Fastify API  ──jobs──►  Worker  ──►  Salla API / Meta WhatsApp / Groq
                                        │                       │
                                        ▼                       ▼
                                   PostgreSQL  ◄────────────────┘
                                        ▲
                                        │  GET /app-api/v1/dashboard
                                        │
                             Next.js dashboard (served by API)
                                   /  and  /inbox

Customer on WhatsApp  ◄───── Meta WhatsApp Cloud API
Merchant staff        ◄───── Dashboard  +  /inbox
Vercel landing page   ◄───── Public website
```

How it works:

1. Salla and Meta send signed webhooks to the Fastify API.
2. The API verifies each signature (HMAC-SHA256 over the raw body) and stores each event once (idempotent).
3. The API hands work to the worker via pg-boss. The worker runs the agent logic: it calls the Salla API, sends WhatsApp messages and sends audio to Groq.
4. PostgreSQL is the single store of record for tokens, events, conversations and handoff requests.
5. The dashboard reads its data through `GET /app-api/v1/dashboard`.

---

## Tech stack

| Layer | Technology |
|---|---|
| API | Node.js, Fastify |
| Worker | Node.js, separate process (pg-boss queue in Postgres) |
| Database | PostgreSQL (Railway) |
| Dashboard | Next.js (React), built with v0, static export served by Fastify |
| Messaging | Meta WhatsApp Cloud API |
| Voice transcription | Groq |
| Hosting | Railway (API, worker, database, dashboard); Vercel (landing page) |
| Tests | Vitest — 148 passing, 15 skipped, 0 failing on `main` |

**AI reply text:** currently the Groq path returns a fixed-template reply after transcription; moving intent + replies onto the Claude API (Haiku first, Sonnet when needed) with per-store token budgets is on the roadmap.

---

## Repository layout

```
.
├── src/                      # API, worker, agents, cart recovery, db repos, security
├── test/                     # Vitest suites
├── migrations/               # SQL migrations 001–012 (012 = cart recovery)
├── scripts/                  # local-fakes.mjs and helpers
├── public/                   # built Next.js dashboard
├── docs/                     # architecture, roadmap, live-run sheet, etc.
├── progress/                 # tracker.csv
├── test-evidence/            # local Docker test logs + screenshots (gitignored)
├── Dockerfile
├── docker-compose.yml        # databases only
├── docker-compose.local.yml  # full local stack (API + worker + Postgres)
├── .env.example              # empty values — real values live in Railway / local .env
├── README.md
├── START_HERE.md
├── MANUAL.md
├── CHANGELOG.md
├── PLAN.md
├── STATUS_REPORT.md
└── VERIFY_LOG.md
```

**Railway services:** `fareeq-m1` (API, Nixpacks builder) and `fareeq-worker` (worker). Live database migrations should be re-confirmed against the branch before every deploy.

---

## Configuration and environment variables

Secrets live in environment variables (Railway in production, a local `.env` file in development). They are **never** committed to the repository. `.env.example` ships with empty values.

| Variable | Purpose | Where set |
|---|---|---|
| `SALLA_CLIENT_ID` | Salla app client id | Railway |
| `SALLA_CLIENT_SECRET` | Salla app client secret | Railway |
| `SALLA_WEBHOOK_SECRET` | Verifies the signature of Salla webhooks | Railway |
| `SALLA_APP_ID` | Needed for dashboard login (Partner Portal app ID) | Railway |
| `DATABASE_URL` | PostgreSQL connection string | Railway |
| `WA_ACCESS_TOKEN`, `WA_PHONE_NUMBER_ID`, `META_APP_SECRET`, `WA_VERIFY_TOKEN` | WhatsApp Cloud API + Meta webhook verification | Railway |
| `WA_TEST_RECIPIENT_ALLOWLIST` | Comma-separated phone numbers allowed to receive outbound WA messages while in Sandbox | Railway |
| `GROQ_API_KEY` | Voice transcription | Railway |
| `TOKEN_ENCRYPTION_KEY` | Encrypts stored credentials and customer fields at rest | Railway |
| `CART_RECOVERY_KILL_SWITCH` | Set `true` to block ALL cart recovery messages across all stores | Railway |

Never paste real values into this file, into chat or into screenshots.

---

## Running locally

1. `npm install`
2. Copy `.env.example` to `.env` and fill local development values. Never commit `.env`.
3. Start Docker Desktop, then `npm run dev`. This builds the API and dashboard toggle module, starts local PostgreSQL, applies localhost migrations, and runs the API and worker. The dashboard is served at `http://localhost:3000`.
4. `npm test` for the full suite.

`npm run build` compiles server code and the dashboard module into `dist/`. Run it before starting a compiled service directly; `npm run dev` runs it automatically.

Webhooks need a public URL. For local work, use a tunnel (for example `cloudflared`) and set that URL in both the Salla Partner Portal and the Meta app. **Quick tunnels change their URL on every restart, so update both places each time.**

---

## Running with Docker

A full local stack (API + worker + Postgres + stubbed external calls) is available:

```bash
docker compose -f docker-compose.local.yml build --pull
docker compose -f docker-compose.local.yml up -d
# follow logs
docker compose -f docker-compose.local.yml logs -f
# stop when done
docker compose -f docker-compose.local.yml down
```

`scripts/local-fakes.mjs` captures outbound Salla/WhatsApp/Groq calls so the stack runs end-to-end without touching real accounts. The 28 Dec local run produced the files under `test-evidence/` as proof (logs + dashboard screenshots).

---

## Deployment

- **Railway:** the API (`fareeq-m1`) and the worker (`fareeq-worker`) run as separate services, plus Railway PostgreSQL. The builder is Nixpacks. The dashboard is served from the API's `public/` folder.
- **Vercel:** hosts the landing page only.
- After a deploy: check that both services are running, that the migrations have been applied, and that the Salla and Meta webhooks still verify.
- **Hosting region:** decision pending (PDPL implications).

> ⚠️ **Open item (28 Dec 2026):** the live Railway deploy still runs the pre-`build/v1` version that accepts the old `demo-token`. Deploying the merged `main` closes that hole. Until that happens, stop the API service if you can't deploy soon (Salla and WhatsApp webhooks will fail while it is stopped).

---

## Salla integration

App: **Fareeq AI (فريق AI)**, Communication App (Public App), Easy Mode OAuth.

**Install and token flow**

1. A merchant installs the app.
2. Salla sends the `app.store.authorize` webhook to the API. There is no `/callback`.
3. The API verifies the signature with `SALLA_WEBHOOK_SECRET` and saves the store id and tokens in PostgreSQL. The merchant id is logged on every webhook line.
4. The worker uses the saved token for later Salla API calls. Refresh is per-store locked and single-use (parallel refresh revokes access).

Configured in the Salla Partner Portal: scopes, webhooks with signature verification, trusted IPs and pricing plans. Subscribed events include `app.store.authorize`, `order.created`, `order.status.updated` and `abandoned.cart` (cart recovery is off by default on each store).

**Rollback app:** the older General App with Custom Mode OAuth (`/callback`) is kept as a backup. It uses a different token path, so do not mix the two apps in configuration or logs.

**Demo store:** use the Salla demo store for all testing. Cash on delivery must be enabled on the store's shipping carrier, or checkout fails.

---

## Meta WhatsApp integration

- A new Meta app exists, the WhatsApp Business Account is subscribed, and webhooks are working with signature verification.
- **Sandbox mode:** outbound messages can only reach verified test numbers. **No real customer has been messaged.** Production requires Meta Business Verification.
- Meta temporary access tokens expire after about 24 hours. Check the token before any demo or test.
- WhatsApp message template approval is required before production.

---

## Data flows

**COD confirmation**
1. A customer places a cash-on-delivery order in the Salla store.
2. Salla sends the order webhook. The API verifies the signature, stores the event once and answers quickly (< 30 s).
3. The worker loads the order and the store token, confirms the payment method is COD.
4. The worker sends the customer a WhatsApp message with Confirm and Cancel buttons.
5. The customer's tap returns as a signed Meta webhook. The worker adds a tag to the Salla order recording the answer and saves the outcome in PostgreSQL.

**Cart recovery (R2)**
1. Salla sends `abandoned.cart`. The API stores the event.
2. The worker checks per-store `cart_recovery_enabled` (default **FALSE**) and the global `CART_RECOVERY_KILL_SWITCH`. If either blocks, it stops and logs the reason.
3. Otherwise it queues a job for `+cart_recovery_delay_minutes` (default 30). If the send time falls inside Riyadh quiet hours (22:00–09:00), it defers to 09:00.
4. Before sending, it re-checks: cart still abandoned? no order placed? consent on file? If any check fails, the job is cancelled.
5. On send, it writes `cart_recovery_sent_at` so the same cart is never messaged twice.

**Voice AI**
1. The customer sends a WhatsApp voice note. Meta sends the webhook. The API verifies and stores it.
2. The worker retrieves the audio and sends it to Groq for transcription.
3. The worker replies in the customer's language (Arabic or English) through the Meta Cloud API. Full conversational reply is partial — see Known limitations.
4. The transcript and the reply are saved. Audio retention policy: TBD by RNDTEK legal.

**Human handoff**
1. The worker stores inbound WhatsApp messages and customer/store identity encrypted in PostgreSQL.
2. When the handoff agent is enabled, a handoff is persisted and its notification job is enqueued before the customer receives confirmation.
3. Staff use `/inbox` to view the conversation, claim it, and reply over the existing WhatsApp Cloud API.
4. While a handoff is pending or assigned, the bot does not send automated replies to that conversation. Staff must explicitly resolve it to return control to automation.
5. Optional staff WhatsApp notifications are sent only to the store-configured number; the inbox remains the primary queue.

Human handoff APIs (all under `/app-api/v1`, using the dashboard session from `POST /session`): `GET /handoffs`, `GET /handoffs/:id`, `POST /handoffs/:id/claim`, `POST /handoffs/:id/replies`, `POST /handoffs/:id/resolve`, and `GET/PUT /agents/r5-human-handoff/settings`. Migration `006_human_handoff.sql` seeds `r5-human-handoff` and creates the conversation, handoff and encrypted-message tables.

Full diagrams are in the Technical Architecture & End-to-End Data Flow document.

---

## Security and privacy

- Salla webhook signatures are verified with `SALLA_WEBHOOK_SECRET` (HMAC-SHA256 over the raw body). Meta webhook signatures are verified too. Events that fail verification are rejected.
- Trusted IPs are configured in the Salla Partner Portal.
- Secrets are kept in environment variables, not in source code.
- Each incoming event is stored once, so retried webhooks are not processed twice.
- Fareeq AI does not cancel orders on its own. Customer answers are written back as tags; anything risky routes through the approval queue.
- Tokens and customer fields are encrypted at rest using `TOKEN_ENCRYPTION_KEY` (AES-256).
- Logs are scrubbed of phone numbers and message payloads.
- Cart recovery requires marketing consent per customer+store (PDPL). Transactional COD confirmation is not affected by this check.
- **Data processed:** store tokens, order data, customer phone numbers, WhatsApp messages, voice notes and handoff requests.
- **Third-party services:** Salla, Meta WhatsApp Cloud API, Groq, Railway, Vercel (landing page only).
- **Retention periods, hosting region and deletion on uninstall:** to be confirmed by RNDTEK legal. See the Privacy & Data Handling Document.

No security or compliance certification is claimed.

---

## Known limitations

| Limitation | Detail | Resolution |
|---|---|---|
| Meta Sandbox | WhatsApp messages reach verified test numbers only. | Complete Meta Business Verification and move to production. |
| Live Railway deploy | Still on the pre-`build/v1` version; the old `demo-token` is still accepted on the live site. | Deploy `main` (now contains the auth fix) or stop the API service until redeployed. |
| Voice AI reply | Transcription works and language detection works, but the reply currently uses a fixed template rather than a model-generated answer. | Move intent + replies to the Claude API with per-store token budgets (roadmap). |
| Human handoff — staff list | Staff identities are hardcoded for the demo store. | Add dashboard/UI editing so merchants can manage staff dynamically. |
| Human handoff — enable toggle runtime check | Platform has the toggle; runtime enforcement path needs verification. | Add a runtime assertion + test. |
| Cart recovery scope | v1 sends one plain message per abandoned cart. No A/B wording, no incentive logic. | v2 — behind merchant approval, with holdout measurement. |
| Not in v1 (marked v2) | Cross-sell, store watchdog, shopper voice calls, no-code builder, external agents. | Roadmap. |

---

## Troubleshooting

| Symptom | Check |
|---|---|
| Store token not saved after install | Check Railway logs for the `app.store.authorize` webhook. Confirm the signature secret and the store id handling. Uninstall and reinstall. |
| Checkout fails on the demo store | Cash on delivery and shipping rates must be set on the carrier. |
| No WhatsApp message arrives | Check the logs for a send error. Confirm the number is on the Meta test list and the Meta token has not expired. |
| Webhooks stopped working after a restart | If using a tunnel, the URL changed. Update it in both Salla and Meta. |
| Salla API calls start failing for a store | The stored token may be invalid or expired. Reinstall on the demo store to issue a new one. |
| Dashboard shows 0 | Deploy a version that includes the merged `main` (PR #1). Previously caused by merchant-id mismatch in the backend repository layer. |
| Cart recovery sent nothing | Expected if `cart_recovery_enabled` is `false` (default) or `CART_RECOVERY_KILL_SWITCH=true`, or if the customer has no marketing consent, or the send time fell in quiet hours. |

---

## Documentation index

| Document | Purpose |
|---|---|
| `START_HERE.md` | How to pick up the work mid-way — read this first |
| `MANUAL.md` | Operator manual (incl. §8.1.1 Cart recovery settings) |
| `PLAN.md` | 25-item prioritised plan from Phase B |
| `STATUS_REPORT.md` | Phase A audit output |
| `docs/14-roadmap-and-status.md` | Agent-by-agent status, v1 vs v2 scope |
| `docs/15-live-run.md` | Run sheet for the live demo-store test (10 scenarios) |
| `progress/tracker.csv` | Per-task progress tracker |
| `CHANGELOG.md` | Version history |
| `VERIFY_LOG.md` | Every uncertain fact + how it was verified |
| Fareeq AI: One-Pager Product Overview | Executive summary for leadership and Salla |
| Technical Architecture & End-to-End Data Flow | Components, diagrams and the four main flows |
| Privacy & Data Handling Document | Data accessed, sub-processors, storage, retention, deletion |
| Live Demo Script & Checklist | Demo steps and speaking points |

---

## Team and contact

| Role | Person |
|---|---|
| Salla side, core platform, CEO updates | Awais |
| Meta / WhatsApp, QA, supplier & legal paperwork | Ekremah |
| Documentation and review | Maria, Sameen |
| Decisions, company accounts | CEO (Sir Ali) |

- **Webhook (Railway):** `https://fareeq-m1-production-0b086471.up.railway.app/webhook/salla`
- **Support:** support@rndtek.co.uk

---

*Version 0.2, 28 December 2026. Maintained by RNDTEK.*
