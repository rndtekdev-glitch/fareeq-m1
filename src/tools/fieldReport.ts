/**
 * CLI diagnostic utility that prints ONLY field names and value types (never values)
 * of the latest stored webhook payload per `(source, event)` pair.
 * Run: `npm run verify:fields`
 */
import pg from 'pg';
import { loadConfig } from '../config.js';
import { FieldCrypto } from '../lib/crypto.js';
import { createLogger, fieldNames } from '../logger.js';

interface LatestWebhookRow {
  source: string;
  event: string;
  payload_enc: string;
  received_at: string | Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getNestedValue(root: unknown, dotPath: string): unknown {
  let current: unknown = root;
  for (const segment of dotPath.split('.')) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function describeFieldType(value: unknown): string {
  if (Array.isArray(value)) {
    return 'array';
  }
  if (value === null) {
    return 'null';
  }
  return typeof value;
}

async function generateFieldReport(): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger(cfg.LOG_LEVEL);
  const crypto = new FieldCrypto(cfg.FIELD_ENCRYPTION_KEY, cfg.PHONE_HASH_KEY);
  const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });

  try {
    const result = await pool.query<LatestWebhookRow>(
      `SELECT DISTINCT ON (source, event) source, event, payload_enc, received_at
       FROM webhook_events ORDER BY source, event, received_at DESC`,
    );

    for (const row of result.rows) {
      const body: unknown = JSON.parse(crypto.decrypt(row.payload_enc));
      const typedFields = fieldNames(body, 4).map((name) => {
        const value = getNestedValue(body, name);
        return `${name}: ${describeFieldType(value)}`;
      });

      console.log(
        `\n## ${row.source} / ${row.event}  (latest: ${new Date(row.received_at).toISOString()})`,
      );
      for (const entry of typedFields) {
        console.log(`- ${entry}`);
      }
    }
  } catch (err: unknown) {
    log.error(
      { errorName: err instanceof Error ? err.name : 'UnknownError' },
      'failed to generate webhook field report',
    );
    throw err;
  } finally {
    await pool.end();
  }
}

generateFieldReport().catch((): void => {
  process.exitCode = 1;
});
