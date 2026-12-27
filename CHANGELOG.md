# Changelog

## Unreleased (branch `build/v1`)

### Added
- Agent on/off, handoff inbox and thank-you improvements from `feature/agents-fix`.
- CI workflow: typecheck, build, and all tests with Postgres. It first runs when the branch is pushed.
- Docs: START_HERE, build guide, roadmap, tracker, plan and status report.
- Migration 007. **Run `npm run migrate` before starting this version.**

### Fixed
- Dashboard reads the correct store.
- A webhook is no longer lost if the queue fails. The provider's retry starts the job.
- A COD message or Salla tag is no longer lost if WhatsApp or Salla fails once.
- Approve and reject work. Requests expire after 24 hours and move to the staff call list.
- Salla webhooks with a strategy other than `Signature` are refused.
- `npm start` exists again.

### Security
- New approval requests store their input encrypted.
- Salla webhook log lines include the merchant id.

### Removed
- Fake sales numbers in voice replies, the made-up phone number, and invented staff list data.

### Known limits
- No real login on the dashboard API yet.
- Rows written to `action_requests` by older versions still contain plain text.
- If a message is sent but saving the result fails, a retry can send it twice.
