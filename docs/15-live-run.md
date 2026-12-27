# Live run on the demo store (plan item 14)

Status: **not run yet.** Fill in the Result column only with what you saw. Never write tokens or phone numbers here.

## Checked on 28 December 2026 (read only)

| Check | Result |
|---|---|
| Live `/health` and dashboard page | Answer 200 |
| Live version | **Old.** `/ui/session.js` is missing (404), so `build/v1` is not deployed |
| Old `demo-token` on the live site | **Still accepted (200).** Anyone who knows it can call the live API. Deploying `build/v1` fixes this |
| Local `.env` | Does not exist on the work computer |
| Railway login | Not logged in on the work computer |

## A. Before the run

| # | Who | Step |
|---|---|---|
| 1 | Awais | Run `railway login`, then `railway link` (project `fareeq-m1`) |
| 2 | Awais | In Railway, set `SALLA_APP_ID` on the API and worker services |
| 3 | Awais | In Railway, set a fresh `WA_ACCESS_TOKEN` on both. Test tokens last about 24 hours |
| 4 | Awais | Test phone is in `WA_TEST_RECIPIENT_ALLOWLIST` and on Meta's test list |
| 5 | Awais | Both services have the same `FIELD_ENCRYPTION_KEY` and `PHONE_HASH_KEY`. Do not change them: saved data becomes unreadable |
| 6 | Awais | Partner Portal: scope `orders.read_write`; events `order.created`, `order.status.updated`, `app.store.authorize`, `app.uninstalled`; signature on |
| 7 | Awais | Do **not** subscribe to `abandoned.cart` yet. The cart message has no consent check (item 17) |
| 8 | Awais | Demo store has cash on delivery and shipping switched on |

For a quick reminder test, set `COD_REMINDER_AFTER_MINUTES=2` and `COD_TIMEOUT_AFTER_MINUTES=2`. No reminders go out from 22:00 to 09:00 Riyadh time. Put them back to 120 and 240 afterwards.

## B. Deploy (each step needs a yes from Awais)

1. Back up the Railway database.
2. Note the current deployment, so that you can go back to it.
3. Run migrations up to `011`. See [MANUAL.md](../MANUAL.md), section 6.7.
4. Deploy `build/v1` to the API service, then to the worker (`npm run start:worker`).
5. Check: `/health` is 200, `/ui/session.js` is 200, and the old `demo-token` gives 401.
6. Turn on the kill switch, then off again, to prove the emergency stop works.

## C. The run

| # | Do | Expect | VERIFY_LOG | Result |
|---|---|---|---|---|
| 1 | Install (or reinstall) the app on the demo store | Log line `tokens saved` | V1, V2, V6 | |
| 2 | Open Fareeq inside the Salla dashboard | Dashboard opens without a link or password | V22 | |
| 3 | Send "hi" from the test phone | A reply arrives. This opens the 24-hour window | V13, V16 | |
| 4 | Place a cash on delivery order with that phone | WhatsApp message with two buttons | V3, V4, V5, V17, V18 | |
| 5 | Tap Confirm | Thank-you reply, and the tag `COD-confirmed` on the Salla order | V8, V10, V14 | |
| 6 | New order, tap Cancel | Tag `COD-cancel-requested`. The order is **not** cancelled | V8 | |
| 7 | New order, do nothing | One reminder, then the order is on the staff call list | | |
| 8 | Press Confirmed on the call list | Tag on the Salla order, and the item leaves the list | V8 | |
| 9 | Kill switch on, new order | No message. `audit_log` shows `refused`, `killed` | | |
| 10 | Kill switch off, mark an order as delivered in Salla | Thank-you message | | |

One phone gets at most 3 COD messages in 24 hours. Set `COD_MESSAGES_PER_SHOPPER_PER_DAY=20` on both services for the run, then put it back to 3.

## D. If it goes wrong

- Wrong messages going out: `node dist/tools/killSwitch.js on global "why"` in the Railway API service.
- The new version does not start: go back to the noted deployment in Railway. That version has the `demo-token` problem, so do not leave it running.
