# Build guide

You need Node 22 or newer, npm, and Docker Desktop.

## 1. Install

```bash
npm ci
cp .env.example .env
```

Fill in `.env` yourself. [MANUAL.md](../MANUAL.md) section 4 explains each value.
For the local database use the `DATABASE_URL` from section 4.4.

## 2. Database

```bash
npm run db:up
npm run migrate
```

## 3. Run

```bash
npm run build
npm run dev:api
npm run dev:worker
```

Run the API and the worker in two terminals. Build first: the inbox and the on/off switches load from `dist/`.

- Dashboard: run `npm run dev:login` and open the link it prints. It works for one hour.
- Handoff inbox: use the button on the dashboard, in the same tab.
- Health: http://localhost:3000/health

## 4. Test

`npm test` skips the database tests unless `TEST_DATABASE_URL` is set. Always run them before a commit:

```powershell
docker compose up -d db_test
$env:TEST_DATABASE_URL = "postgres://fareeq:fareeq_local_only@localhost:5433/fareeq_test"
npm test
```

**These tests delete everything in that database.** They refuse to run unless it is local and has "test" in its name.

Tests use fake WhatsApp and Salla. They do not prove the live services work.
