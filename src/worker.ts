import pg from 'pg';
import { buildServices } from './app.js';
import { loadConfig } from './config.js';
import { PgRepo } from './db/pgRepo.js';
import { createLogger } from './logger.js';
import { PgBossQueue } from './queue/queue.js';

async function startWorker(): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger(cfg.LOG_LEVEL);
  const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
  let queue: PgBossQueue | undefined;

  try {
    queue = await PgBossQueue.start(cfg.DATABASE_URL, log);
    const { handler } = buildServices(cfg, new PgRepo(pool, log), log, queue);
    await queue.work(handler);
    await queue.scheduleCodSweep();
    log.info({ mode: cfg.APP_MODE }, 'worker started (demo store only)');

    const stop = async (signal: string): Promise<void> => {
      log.info({ signal }, 'shutting down worker');
      try {
        await queue?.stop();
        await pool.end();
        process.exit(0);
      } catch (err: unknown) {
        log.error(
          { errorName: err instanceof Error ? err.name : 'UnknownError' },
          'worker shutdown encountered an error',
        );
        process.exit(1);
      }
    };

    process.on('SIGINT', (): void => {
      void stop('SIGINT');
    });
    process.on('SIGTERM', (): void => {
      void stop('SIGTERM');
    });
  } catch (err: unknown) {
    log.error(
      { errorName: err instanceof Error ? err.name : 'UnknownError' },
      'worker failed to start',
    );
    await queue?.stop().catch((): undefined => undefined);
    await pool.end().catch((): undefined => undefined);
    process.exit(1);
  }
}

void startWorker();