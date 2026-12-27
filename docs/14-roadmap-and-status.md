# Roadmap and status

Version 1 scope was approved by Awais on 2026-12-28. Item numbers are from [PLAN.md](../PLAN.md).

## Version 1

| Agent | Now | Left to do |
|---|---|---|
| R1 COD confirmation | Works in tests, with reminder and timeout | Live run (14) |
| Human handoff | Works in tests, with an inbox and real login | Live run (14) |
| Thank-you message | Works in tests | Live run (14) |
| R2 cart recovery | One basic message, no on/off or consent | Item 17 |
| R4 revenue numbers | Not started | Item 18 |
| R6 merchant voice (read-only) | Transcribes and can hand off; does not answer questions | Items 15, 16 |

## Platform

| Part | Now | Left to do |
|---|---|---|
| Approval queue | Decisions work, with dashboard buttons | Nothing creates requests, and approved actions are not run (12, 13) |
| Audit log | COD, tokens, handoff, approvals | Every agent action (12) |
| Policy engine, tool registry, kill switch | Code only, **not connected** | Item 12 |
| Dashboard login | Works with a stand-in for Salla | Live run (14) |
| Live dashboard | Lists and buttons work with real database rows | Live run (14) |

## Version 2 (out of scope now)

| Item | Why later |
|---|---|
| R3 next order / cross-sell | Needs order history first |
| R5 store watchdog, low-stock alert | Needs product and stock data |
| R6 shopper calls | CST rules, consent and a phone provider |
| L2 no-code builder | Needs the policy engine working first |
| L3 external agents | Needs consent and PDPL work first |
