# Start here

Fareeq AI is a WhatsApp helper app for Salla stores. It confirms cash-on-delivery (COD) orders,
sends thank-you messages, and passes customers to store staff.

## Read in this order

1. [progress/tracker.csv](progress/tracker.csv): what is done and what is next.
2. [PLAN.md](PLAN.md): the approved plan. Item numbers are used everywhere.
3. [docs/14-roadmap-and-status.md](docs/14-roadmap-and-status.md): each agent, and what is v2.
4. [docs/10-build-guide.md](docs/10-build-guide.md): run it on your laptop.
5. [MANUAL.md](MANUAL.md): Salla, Meta and Railway setup.
6. [STATUS_REPORT.md](STATUS_REPORT.md): the audit of 2026-12-28, before the fixes.
7. [VERIFY_LOG.md](VERIFY_LOG.md): Salla and Meta facts we still need to confirm.

## Where things are

| Path | What |
|---|---|
| `src/api.ts`, `src/worker.ts` | The two processes |
| `src/webhooks/` | Receives Salla and Meta webhooks, checks signatures |
| `src/jobs/handler.ts` | Decides what each event does |
| `src/cod/` | COD flow (fixed code, no AI) |
| `src/core/actions.ts` | The gate. Every WhatsApp message and Salla change must go through it |
| `src/core/approvals.ts` | Runs approved actions, once |
| `src/core/`, `src/agent-tools/` | Policy engine, limits and tools used by the gate |
| `src/agents/manifests.ts` | What each agent may do, and its limits |
| `public/` | The built dashboard. Its Next.js source is not in this repo |
| `src/ui/` | Scripts added to that page (login, agent switches, live lists) and the inbox |
| `migrations/` | Database changes, applied in order |

## Rules

- Never commit `.env`, keys or tokens.
- Money, cancellations and bulk messages always need approval.
- Emergency stop: `npm run kill-switch -- on global "why"`. See [MANUAL.md](MANUAL.md), section 8.1.
- R2 cart recovery is **off by default**. Turn it on per store (`cart_recovery_enabled`) once consent and copy are agreed. Global block: set `CART_RECOVERY_KILL_SWITCH=true`.
- "Done" means a test or a live run was seen to pass.
- After each piece of work, update the tracker and [CHANGELOG.md](CHANGELOG.md).

## Warning

The version on Railway is old and still accepts the public `demo-token` (checked 28 December 2026). See [docs/15-live-run.md](docs/15-live-run.md).

Login is not yet tested inside the real Salla dashboard. Do that (item 14) before you use real customer data.
