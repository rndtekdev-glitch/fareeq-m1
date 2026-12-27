# Changelog

## Unreleased (branch `build/v1`)

### Added
- Agent on/off, handoff inbox and thank-you improvements from `feature/agents-fix`.
- CI workflow: typecheck, build, and all tests with Postgres. It first runs when the branch is pushed.
- Docs: START_HERE, build guide, roadmap, tracker, plan and status report.
- Real dashboard login. Staff open Fareeq inside Salla. We check Salla's token, then give a one-hour session.
- COD reminder: one reminder after 2 hours without an answer, never from 22:00 to 09:00 Riyadh time.
- COD timeout: 4 hours after the reminder, the order goes to the staff call list.
- Live dashboard: approvals, staff call list and customer conversations, in English and Arabic. It refreshes every 30 seconds.
- Dashboard buttons: approve, reject, confirmed, wants to cancel, dismiss, claim, open.
- The staff call list shows the customer's name, phone and order amount to signed-in staff.
- `npm run dev:login` prints a dashboard link for local work.
- New settings: `SALLA_APP_ID` (**needed for login**), `COD_REMINDER_AFTER_MINUTES`, `COD_TIMEOUT_AFTER_MINUTES`.
- Migrations 007, 008 and 009. **Run `npm run migrate` before starting this version.**

### Fixed
- Dashboard reads the correct store.
- A webhook is no longer lost if the queue fails. The provider's retry starts the job.
- The reply box in the inbox stays hidden until you claim a conversation.
- A COD message or Salla tag is no longer lost if WhatsApp or Salla fails once.
- Approve and reject work. Requests expire after 24 hours and move to the staff call list.
- Salla webhooks with a strategy other than `Signature` are refused.
- `npm start` exists again.

### Security
- The fixed `demo-token` is gone. Junk, changed and expired sessions are refused.
- Other websites can no longer call the API from a browser (no CORS headers).
- Handoffs, approvals and logins record the real Salla user.
- New approval requests store their input encrypted.
- Salla webhook log lines include the merchant id.

### Removed
- Fake sales numbers in voice replies, the made-up phone number, and invented staff list data.

### Known limits
- Approve only saves the decision. Fareeq does not run approved actions yet (item 13).
- The live lists are a script added to the built dashboard, because its Next.js source is not in this repo.
- Login is tested with a stand-in for Salla, not yet inside the real Salla dashboard.
- A reminder can still go out if the store cancelled the order in Salla after the first message.
- On the first run, old unanswered COD orders all move to the staff call list. No messages are sent for them.
- Rows written to `action_requests` by older versions still contain plain text.
- If a message is sent but saving the result fails, a retry can send it twice.
