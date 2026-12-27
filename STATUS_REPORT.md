# Fareeq AI: Status Report (Phase A)

Date: 2026-12-28. Branch: `main` at `06b0658`. No code was fixed or changed.

**How to read this:** "Reproduced" means I ran it and saw it. "Read in code" means I saw it in the source but did not run it.

## 1. Short summary

- **The COD happy path works** in tests: order → WhatsApp buttons → tap → Salla tag. WhatsApp and Salla were faked. I did not test the live services.
- **The app is a COD demo, not yet a complete product.** R3, R4, R5 and shopper calls do not exist.
- **The cause we had for the "dashboard shows 0" bug is wrong.** The page does fetch live data. The backend looks up the wrong store id.
- **The dashboard API has no real login.** Any token works.
- **The policy engine, approval queue and kill switch are not connected.** The code exists, but the app never calls it.
- **There is newer work that is not on `main`.** Branch `feature/agents-fix` (2026-12-27) fixes several bugs below. We must decide on it before planning.
- **That branch also contains a committed credential.** See section 2.

## 2. Needs your attention now

| # | Issue | Action |
|---|---|---|
| 1 | `Fareek aapi.txt` is committed and pushed on `origin/feature/agents-fix`. It holds one 53-character value that looks like an API key. I did not print it. The repo is not publicly visible (GitHub returns 404 without login). | **Revoke that key.** Deleting the file is not enough, because it stays in git history. |
| 2 | Any non-empty Bearer token opens the dashboard API. The page itself ships with `demo-token`. On `feature/agents-fix` it is worse: the same API returns decrypted customer messages. | Do not deploy `feature/agents-fix` publicly until login is real. |

## 3. Test results

Package manager: npm (`package-lock.json`). Node 24.16. `npm ci`, typecheck and build all pass.

| Run | Pass | Fail | Not run |
|---|---|---|---|
| `main`, normal `npm test` (no test database) | 41 | 1 | 4 skipped |
| `main`, database tests with a Postgres | 0 | setup fails | 4 |
| `main`, database tests, stale line corrected in a scratch copy | 4 | 0 | 0 |
| `feature/agents-fix`, all tests with a Postgres | 71 | 1 | 0 |

**Failing: `test/signatures.test.ts`, "rejects a wrong secret… and another strategy"**
- The test expects a webhook with strategy `Token` to be refused. The code now ignores that header (`src/security/signatures.ts:50`).
- It broke in the 2026-12-19 signature refactor. It fails on both branches.
- This is not an open door: the HMAC is still checked. Wrong secrets and changed bodies are refused.

**Skipped: the 4 tests in `test/db.test.ts`**
- They need `TEST_DATABASE_URL`.
- With a database, setup still fails. The test expects 2 migrations and there are now 3 (`test/db.test.ts:19`).

**Real process check:** I started the real API and worker on a throwaway Postgres. `/health` was OK and the page loaded. A signed `app.store.authorize` webhook went through the queue and the token was saved.

**Not covered by any test on `main`:** dashboard API, approvals, agent on/off, text messages, voice, handoff, cart recovery, thank-you message.

## 4. Agent and platform status (`main`)

| Item | Status | Evidence |
|---|---|---|
| **R1 COD confirmation** | **Partial** | Happy path works: `src/cod/service.ts`, `test/flow.e2e.test.ts` (10 pass). No reminder or timeout, and failures are lost (bugs 4–6). |
| **R2 Cart recovery** | **Partial (stub)** | One fixed message in `src/jobs/handler.ts:148`. No consent check, on/off switch, delay or result tracking. Sends twice for the same cart. No test. |
| **R3 Next order / cross-sell** | **Missing** | No code. Only tables in `sql/06-schema-draft.sql`, which is never applied. |
| **R4 Revenue dashboard** | **Missing** | The page shows agents and lists, with no revenue data. |
| **R5 Store watchdog** | **Missing** | "Low stock" is only a catalog entry in `src/agents/templates.ts`. |
| **R6 Voice, merchant assistant** | **Partial** | Transcription and intent code exist. Answers are fake: "1,500 SAR", "5 orders" (`handler.ts:188`). It does not check who is speaking. No test. |
| **R6 Voice, shopper calls** | **Missing** | No code. |
| Human handoff (extra) | Partial | Saves a row. Staff cannot act on it on `main`. The branch has a full inbox. |
| L1 templates | Partial | Thank-you message only. It ignores its on/off switch. |
| L2 no-code builder | Missing | Database `kind` value only. |
| L3 external agents | Missing | Empty tables only. |
| Approval queue | Partial, broken | Approve/reject always fails (bug 3). `CoreApprovalQueue` only writes logs. Approved actions are never run. |
| Audit log | Partial | COD and token events are written. Approvals and agent changes are not. |
| Tool registry | Partial, not connected | 5 tools in `src/core/registry.ts`. Nothing calls them. `cod.pending_count` always returns 0. |
| Policy engine | Partial, not connected | `src/core/policy.ts` has 1 rule test. Only that test calls it. |
| Kill switch | Partial, not connected | With the global switch ON in the database, a COD message was still sent. |

The dashboard uses different names: it calls voice `r4-voice-ai` and handoff `r5-human-handoff`. Your list says R4 is revenue and R5 is watchdog. We should pick one.

### Milestones

| Goal | Status |
|---|---|
| Signed webhooks, each stored once | Done in tests. One gap: bug 6. |
| Tokens saved; refresh is locked and single-use | Done in tests. A real refresh is not verified (`VERIFY_LOG.md` V7). |
| COD end to end on the live demo store | Not verified by me |
| Dashboard with live data | Broken on `main` |
| Production mode | Blocked on purpose in `src/config.ts` |

## 5. Bugs

### Critical

1. **Dashboard always shows 0. Reproduced.**
   - The API uses the Salla merchant id `1588526893` as the store id (`src/api/app-api.ts:6`). Rows are saved under the internal id, for example `1`.
   - The page does call `GET /app-api/v1/dashboard`, so the frontend fetch is not the problem.
   - The store lookup is fixed on `feature/agents-fix`.
   - **Staff Call List will still show 0 after that fix.** It lists `unconfirmed` COD orders, and no code ever sets that state.
2. **No real login on the dashboard API. Reproduced.** A random token returned 200. Present on both branches.
3. **Approve/reject always fails. Reproduced.** The insert leaves out the required `expires_at` (`src/db/pgRepo.ts`, `decideApproval`). Present on both branches.

### High

4. **COD message is lost if WhatsApp fails once. Reproduced.** The order is marked `skipped`, so the retry does nothing.
5. **Salla tag is lost if Salla fails once. Reproduced.** The order shows `confirmed` in our database, but the retry never adds the tag.
6. **A webhook is lost if the queue fails. Reproduced.** The event is saved first. Salla's retry is then treated as a duplicate, so no work runs.
7. **Agent on/off does not work. Reproduced.** The API returns 400, the page never calls it, and the worker ignores the setting for COD. Fixed on the branch for COD, thank-you and handoff.
8. **Customer text is stored unencrypted. Reproduced.** `action_requests.input_enc` is plain JSON, and a phone number was readable in it. This breaks our AES-256 rule.
9. **Phone numbers and message text go into the logs. Reproduced.** See `handler.ts:236`. The redaction list misses top-level fields.
10. **Fake sales numbers are sent as voice replies.** Read in code. They are labelled "Mock Data", but should not be in a product.

Bugs 4–6 are in files that are the same on `feature/agents-fix`, so they are still there.

### Medium

11. Thank-you message is not sent for Arabic status names, or when the phone and country code are separate. Reproduced.
12. Cart recovery sends twice for the same cart. Reproduced.
13. A missing phone falls back to `966500000000`, which could belong to a real person (`handler.ts:15`).
14. The normal text reply is Urdu in Latin letters: "Aapka message…" (`handler.ts:268`). Customers are Saudi.
15. The staff list API returns made-up data: a fixed phone, city and "12 tasks today" (`app-api.ts`).
16. Intent detection uses Groq, not Claude as our rules say. There is no token budget, cache or consent check.
17. Tokens refresh only when a Salla call happens. A store quiet for about a month could lose its refresh token. A failed refresh does not mark the store `needs_reauth`.
18. No job deletes old data. `delete_after` is saved but never used. Uninstall keeps tokens and customer data.
19. Some webhook log lines do not include the merchant id (`src/webhooks/routes.ts`).
20. CORS allows every website (`src/app.ts:95`).
21. 5 high-severity `npm audit` findings, all through `@xenova/transformers` (the local voice fallback).

### Low

22. `MANUAL.md` tells Railway to use `npm start`, but that script was removed. If Railway depends on it, the next deploy will not start.
23. `npm run test:db` points to a test project that does not exist.
24. `README.md` still has many `[CONFIRM]` gaps and gives the wrong cause for the dashboard bug.
25. A WhatsApp send can repeat after a server error, so a customer could get a message twice. Read in code.

### External blocker

26. **Meta/WhatsApp Sandbox.** From you and the README; I cannot check it from code. Our own allowlist also blocks other numbers. Business Verification has no fixed date.

## 6. Missing files

These are named in your brief but are not on any path in this repo: `START_HERE.md`, `docs/14-roadmap-and-status.md`, `docs/10-build-guide.md`, `docs/16-verify-log.md`, `progress/tracker.csv`, `CHANGELOG.md`.

I used `README.md`, `MANUAL.md` and `VERIFY_LOG.md`. If the others exist somewhere, please share them. If not, we will create them.

## 7. Unmerged branches

| Branch | What it has | Suggestion |
|---|---|---|
| `feature/agents-fix` | 1 commit ahead of `main`, 0 behind. Store id fix, working toggles, handoff inbox, migrations 004–006, more tests. | Use as the base, **without** the key file. Review first. |
| `feature/m2-approval-wa` | WhatsApp approval buttons. Saving to the database is still a TODO. 43 commits behind. | Reuse ideas only. |
| `ekremah-block-c`, `feature/ekremah-m1-complete` | Older M1 fixes and README edits | Check, then close. |
| `feature/m2-core` | Nothing new | Close. |

The parent folder `E:\salla_app\fareeq-m1` is a second copy of this repo, on `feature/agents-fix`. Work in one folder only. Its uncommitted `docs/agent-audit-and-demo.md` is useful and should be saved.

## 8. Salla facts checked

| Fact | Result |
|---|---|
| `X-Salla-Signature`, SHA-256 over the raw body, strategy `Signature` | Found in [Salla webhook docs](https://docs.salla.dev/webhooks) |
| `order.status.updated` event | Found in the [same docs](https://docs.salla.dev/webhooks) |
| `abandoned.cart` event | Found in the [cart event docs](https://docs.salla.dev/webhook-events/carts). Phone field in the webhook not confirmed. |
| `POST /orders/{id}/status` takes `slug` or `status_id`, scope `orders.read_write` | Found in [Update Order Status](https://docs.salla.dev/5394148e0) |
| Embedded page login by token introspection | Mentioned in the [Embedded SDK docs](https://docs.salla.dev/embedded-sdk/overview). Exact format still to read. |
| 30-second reply limit, 3 retries, rate limits per plan | **Not confirmed.** My search did not show them. |

These come from search results, not a full read of each page. Most rows in `VERIFY_LOG.md` are still `OPEN`.

## 9. Risks

- **Privacy (PDPL):** unencrypted text, personal data in logs, no deletion job, voice sent to Groq, hosting region not decided.
- **Demo:** Meta temporary tokens last about 24 hours. The dashboard shows 0 today.
- **Multi-store:** the app is locked to one store. There is no row-level security and no per-store WhatsApp number.
- **Unknown live state:** I did not touch Railway, the live database, Salla or Meta. I do not know which commit is deployed.
- **Dashboard source code:** only the built files are here. We need the Next.js source to change the page properly.

## 10. Top 10 things left

1. Revoke the leaked key.
2. Decide on `feature/agents-fix`, then get all tests green.
3. Add real login using Salla's embedded token.
4. Stop losing COD messages, tags and webhooks (bugs 4–6).
5. Add COD reminder and timeout, so the Staff Call List fills.
6. Fix approvals, and run the approved action.
7. Connect the policy engine, kill switch and audit log to every agent action.
8. Fix privacy: encrypt all text, clean the logs, add deletion jobs.
9. Decide the scope of R2–R6 and L2/L3: build now, or mark "v2". Remove fake data either way.
10. Go live: Meta verification, templates, production mode, monitoring, and the missing docs.

## 11. Questions for you

1. Can I use `feature/agents-fix` as the base, without the key file?
2. Where is the Next.js source of the dashboard?
3. When is the Salla demo? This decides what goes first.
4. Which agents must be in version 1? My suggestion: R1, handoff and a simple R4. Mark R3, R5, shopper calls, L2 and L3 as v2.
