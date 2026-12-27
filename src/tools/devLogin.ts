// Prints a one-hour dashboard login link for local work. Usage: npm run dev:login
// It signs with your local FIELD_ENCRYPTION_KEY; the server has no login bypass.
import pg from 'pg';
import { SessionSigner } from '../api/session.js';
import { loadConfig } from '../config.js';
import { PgRepo } from '../db/pgRepo.js';

const cfg = loadConfig();
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(cfg.DATABASE_URL).hostname)) {
  throw new Error('npm run dev:login only works with a local DATABASE_URL.');
}

const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
try {
  await new PgRepo(pool).upsertStore(cfg.DEMO_STORE_ID);
  const session = new SessionSigner(cfg.FIELD_ENCRYPTION_KEY).issue(cfg.DEMO_STORE_ID, 'local-dev');
  console.log(`Open this link within one hour:\nhttp://localhost:${cfg.PORT}/#session=${session}`);
} finally {
  await pool.end();
}
