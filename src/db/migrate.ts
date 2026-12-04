import 'dotenv/config';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { createLogger, type Logger } from '../logger.js';

/**
 * Applies SQL migration files in `dir` sequentially, recording each applied filename
 * in `schema_migrations` inside a transaction so migrations run at most once.
 *
 * @param pool - Active PostgreSQL connection pool.
 * @param dir - Directory containing `.sql` migration scripts (defaults to `./migrations`).
 * @param log - Optional Pino logger instance.
 * @returns Ordered list of migration filenames applied during this run.
 */
export async function migrate(
  pool: pg.Pool,
  dir: string = path.resolve('migrations'),
  log: Logger = createLogger(),
): Promise<string[]> {
  try {
    await pool.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())',
    );
    const files = (await readdir(dir)).filter((file) => file.endsWith('.sql')).sort();
    const applied: string[] = [];

    for (const file of files) {
      const done = await pool.query('SELECT 1 FROM schema_migrations WHERE name=$1', [file]);
      if (done.rowCount) {
        continue;
      }

      const sql = await readFile(path.join(dir, file), 'utf8');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
        log.info({ migration: file }, 'migration applied');
      } catch (err: unknown) {
        await client.query('ROLLBACK').catch((): undefined => undefined);
        log.error(
          {
            migration: file,
            errorName: err instanceof Error ? err.name : 'UnknownError',
          },
          'migration failed',
        );
        throw err;
      } finally {
        client.release();
      }
    }

    return applied;
  } catch (err: unknown) {
    log.error(
      { errorName: err instanceof Error ? err.name : 'UnknownError' },
      'database migration runner failed',
    );
    throw err;
  }
}

async function runCli(): Promise<void> {
  const log = createLogger();
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is not set');
  }
  const pool = new pg.Pool({ connectionString: url });
  try {
    const applied = await migrate(pool, path.resolve('migrations'), log);
    log.info(
      { appliedCount: applied.length, applied },
      applied.length ? 'database migrations complete' : 'database is up to date',
    );
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err: unknown): void => {
    createLogger().error(
      { errorName: err instanceof Error ? err.name : 'UnknownError' },
      'migration CLI exited with error',
    );
    process.exitCode = 1;
  });
}
