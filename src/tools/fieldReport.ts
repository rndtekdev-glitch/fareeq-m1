// Prints the FIELD NAMES (never values) of the latest stored webhook payload per event type.
// Use it to fill VERIFY_LOG.md from real demo-store deliveries. Run: npm run verify:fields
import pg from 'pg';
import { loadConfig } from '../config.js';
import { FieldCrypto } from '../lib/crypto.js';
import { fieldNames } from '../logger.js';

const cfg = loadConfig();
const crypto = new FieldCrypto(cfg.FIELD_ENCRYPTION_KEY, cfg.PHONE_HASH_KEY);
const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
const r = await pool.query(
  `SELECT DISTINCT ON (source, event) source, event, payload_enc, received_at
   FROM webhook_events ORDER BY source, event, received_at DESC`);
for (const row of r.rows) {
  const body = JSON.parse(crypto.decrypt(row.payload_enc));
  // Show which field types exist too (string/number/object), still without values.
  const typed = fieldNames(body, 4).map((n) => {
    const v = n.split('.').reduce((a: any, k) => (a == null ? undefined : a[k]), body);
    return `${n}: ${Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v}`;
  });
  console.log(`\n## ${row.source} / ${row.event}  (latest: ${new Date(row.received_at).toISOString()})`);
  for (const t of typed) console.log(`- ${t}`);
}
await pool.end();
