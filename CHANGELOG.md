# Changelog

## Unreleased (branch `build/v1`)

### Added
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
