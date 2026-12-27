# Fareeq AI: Plan (Phase B)

Date: 2026-12-28. Status: **waiting for Awais's approval. No code written yet.**
Bug numbers refer to [STATUS_REPORT.md](STATUS_REPORT.md).

**Base:** `feature/agents-fix`, without `Fareek aapi.txt` (approved by Awais).
**Effort:** S = small, M = medium, L = large. These are relative sizes, not dates.

## What the base branch already solves

- The dashboard finds the right store (bug 1, first half).
- On/off works for COD, thank-you and handoff (bug 7).
- Thank-you message reads the Salla payload correctly (bug 11).
- Message text is no longer logged, and handoff text is encrypted (bug 9, part of bug 8).
- It adds a handoff inbox and safer database tests.

## Scope I propose for version 1

| In version 1 | Marked "v2" in the roadmap |
|---|---|
| R1 COD, human handoff, thank-you message | R3 cross-sell: needs order history first |
| R2 cart recovery (simple, with consent) | R5 watchdog: needs product and stock data |
| R4 simple revenue numbers | R6 shopper calls: CST rules and a phone provider |
| R6 merchant voice questions, read-only, real data | L2 no-code builder, L3 external agents |

v2 items will be removed from the dashboard or shown as "Coming later".

## (a) Make it run, tests green

| # | What | Files | Proof | Effort | Risk |
|---|---|---|---|---|---|
| 1 | Bring in the branch as a new commit **without the key file**, so the key never enters `main` history. Work on a new branch, then a PR. | whole branch | `git log main -- "Fareek aapi.txt"` is empty; full tests run | S | Low |
| 2 | Refuse Salla webhooks with a strategy other than `Signature`. | `src/security/signatures.ts` | The failing signature test passes | S | Low. If Salla sends no strategy header, still accept a valid signature. |
| 3 | Run all tests, with Postgres, on every PR. Fix the `npm start` script. | `package.json`, `.github/workflows/` | CI run is green | S | Low |
| 4 | Create `START_HERE.md`, `CHANGELOG.md`, `progress/tracker.csv`, a roadmap and a build guide. Save the audit doc from the parent folder. | docs | A clean clone runs using only the guide | S | Low |

## (b) Fix known bugs

| # | What | Files | Proof | Effort | Risk |
|---|---|---|---|---|---|
| 5 | **Real login.** Check Salla's embedded token on the server, then use a short session. Remove `demo-token`. Limit CORS. (Bugs 2, 20) | `src/api/`, `src/app.ts`, `src/ui/` | Tests: junk token gets 401; one store cannot read another store | M | **High.** I must read the exact Salla format first. |
| 6 | **Never lose a webhook.** Save the event and its job together, or re-queue events that got stuck. (Bug 6) | `src/webhooks/routes.ts`, `src/queue/`, `src/db/` | Test: queue fails, Salla retries, the order is handled once | M | Medium |
| 7 | **Never lose a COD message or tag.** Track each outside action, and retry until done. (Bugs 4, 5, 25) | `src/cod/service.ts`, new migration | Tests: WhatsApp down then up; Salla down then up; one result each | M | Medium. Avoid double messages. |
| 8 | **Fix approvals:** add the expiry date and encrypt the input. (Bugs 3, 8) | `src/db/pgRepo.ts`, new migration | Postgres test: approve, reject, expire | S | Low |
| 9 | Clean up: remove the fake phone, city and task numbers, the Urdu reply, and the fallback phone. Add merchant id to all webhook logs. (Bugs 13–15, 19) | `src/jobs/handler.ts`, `src/api/app-api.ts`, `src/webhooks/routes.ts` | Tests check replies, API data and logs | S | Low |

## (c) Finish the MVP path (COD end to end)

| # | What | Files | Proof | Effort | Risk |
|---|---|---|---|---|---|
| 10 | COD reminder, then timeout to `unconfirmed`. This fills the Staff Call List. (Bug 1, second half) | `src/cod/`, `src/worker.ts`, `src/queue/` | Test with a fake clock: reminder, timeout, order shows in the list | M | Medium. Respect quiet hours and the 24-hour window. |
| 11 | Dashboard shows live approvals, call list and handoffs, with working buttons. | `src/ui/`, `src/api/` | Browser check with real rows in Postgres | M | Medium. **Needs the Next.js source**, or we keep adding scripts to the built page. |
| 12 | Connect the policy engine, kill switch, usage limits and audit log to every agent action. | `src/core/`, `src/jobs/handler.ts`, `src/cod/service.ts` | Test: kill switch on means nothing is sent; every action has an audit row | L | Medium |
| 13 | Run an approved action exactly once, after checking the rules again. | `src/core/approvals.ts`, `src/worker.ts` | Test: approve twice, action runs once | M | Medium |
| 14 | **Live run on the demo store:** install, order, tap, tag, dashboard. Update `VERIFY_LOG.md`. | none | You and I watch it work | S | High. Needs live Meta token and test phones. |

After item 14 we are ready for the Salla demo.

## (d) Finish the other agents

| # | What | Files | Proof | Effort | Risk |
|---|---|---|---|---|---|
| 15 | Move intent and replies to the Claude API: Haiku first, daily token budget per store, caching. (Bug 16) | `src/lib/intent.ts`, new `src/llm/` | Tests: budget reached uses a template; prompt injection cannot trigger an action | M | Medium. Needs a Claude API key. Speech-to-text still needs a provider. |
| 16 | R6 merchant voice: only verified staff numbers, real answers, no write actions. (Bug 10) | `src/jobs/handler.ts`, `src/lib/stt.ts` | Test: unknown number is refused; the number matches the database | M | Medium. Arabic transcription errors. |
| 17 | R2 cart recovery: on/off, consent, delay, one message per cart, stop after purchase. (Bug 12) | new `src/cart/` | Tests for each rule | M | Medium. The phone field in Salla's webhook is not confirmed. |
| 18 | R4 simple revenue: COD confirmed, cancelled, value, recovered carts. | `src/api/`, `src/db/` | Test: totals match the inserted rows | M | Low. Only claim what we can measure. |
| 19 | Mark v2 items in the roadmap and dashboard. | docs, `src/ui/` | Review | S | Low |

## (e) Production readiness

| # | What | Files | Proof | Effort | Risk |
|---|---|---|---|---|---|
| 20 | Privacy: delete old data on schedule, and delete tokens and data after uninstall. (Bug 18) | `src/worker.ts`, new migration | Test: expired rows are gone, others stay | M | Medium. **Legal must give the time limits.** |
| 21 | Refresh tokens on a schedule. Mark a store `needs_reauth` if refresh fails. (Bug 17) | `src/salla/tokens.ts`, `src/worker.ts` | Test: one refresh only; failure marks the store | S | High if wrong: a mistake can revoke access. |
| 22 | Support many stores: remove the one-store lock, add row-level security and per-store WhatsApp numbers. | `src/config.ts`, `src/db/`, `src/whatsapp/` | Test: store A can never see store B | L | High |
| 23 | Remove or replace the local voice library. (Bug 21) | `src/lib/stt.ts`, `package.json` | `npm audit` shows 0 high | S | Low |
| 24 | Production mode, health checks, alerts, backups, runbooks. | `src/config.ts`, docs | Restore a backup; an alert fires in a test | M | Medium. Needs CEO approval to go live. |
| 25 | Meta Business Verification and approved templates. | Meta dashboard | A real message to a new number | none in code | **External. Start now.** |

## If the demo is soon

Do these first: **1, 2, 5, 7, 8, 9, 10, 11, 14.** Leave the rest for after the demo.

## What I need from you

1. **Revoke the leaked key.** Before anything is deployed.
2. **Approve this plan and the version 1 scope**, or tell me what to change.
3. **Demo date**, so I know which order to use.
4. **Next.js source of the dashboard**, before item 11.
5. **Start Meta Business Verification**, because it takes the longest.
6. **Later:** a Claude API key (item 15), and data time limits from Legal (item 20).

I will ask again before every push, merge, deploy, or change to live data.
