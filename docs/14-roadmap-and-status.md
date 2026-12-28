# Roadmap and status

Version 1 scope was approved by Awais on 2026-12-28. Item numbers are from [PLAN.md](../PLAN.md).

## Version 1

| Agent | Now | Left to do |
|---|---|---|
| R1 COD confirmation | Works in tests, with reminder and timeout | Live run (14) |
| Human handoff | v1 complete: inbox, dynamic staff roster (CRUD from dashboard), runtime enablement enforcement (toggle off = no new handoff, no notification), legacy single-number fallback kept | Live run (14) |
| Thank-you message | Works in tests | Live run (14) |
| R2 cart recovery | v1 safe (off by default): per-store switch, global kill switch, +30 min delay with Riyadh quiet hours, PDPL consent, one message per cart | Live run (14); merchant UI to flip the switch |
| R4 revenue numbers | Not started | Item 18 |
| R6 voice reply | v1 working: Groq chat answers in the shopper's language (≤ 80 words), with per-store daily token budget, fast → big model escalation, refusal → handoff, and write-action safety (state-change requests go to the approval queue, never auto-run) | Live run (14) |

## Platform

| Part | Now | Left to do |
|---|---|---|
| Approval queue | Staff approve, and the worker runs the action once after checking the rules again | Nothing asks for approval yet: AI suggestions (15). Read the order again from Salla before a change |
| Audit log | Every agent action, plus staff buttons and settings | - |
| Policy engine, kill switch, limits | Every agent action passes them | Live run (14); store shopper opt-out |
| Dashboard login | auth(embedded): Salla introspection-based session exchange. `POST /app-api/v1/session` verifies the embedded page token at `https://accounts.salla.sa/oauth2/token/info` (Authorization: Bearer), checks `app_id` against `SALLA_APP_ID`, and returns 403 "Install the app on your Salla store first" when the store isn't in `stores`. Accepts the token on either the JSON body or the Authorization header; body clamp raised to 16 KB so long Salla JWTs no longer trip a 400. | Live run (14) |
| Live dashboard | Lists and buttons work with real database rows | Live run (14) |

## Version 2 (out of scope now)

| Item | Why later |
|---|---|
| R3 next order / cross-sell | Needs order history first |
| R5 store watchdog, low-stock alert | Needs product and stock data |
| R6 shopper calls | CST rules, consent and a phone provider |
| L2 no-code builder | Needs the policy engine working first |
| L3 external agents | Needs consent and PDPL work first |
