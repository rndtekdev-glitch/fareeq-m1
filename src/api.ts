import pg from 'pg';
import { buildApp, buildServices } from './app.js';
import { loadConfig } from './config.js';
import { PgRepo } from './db/pgRepo.js';
import { createLogger } from './logger.js';
import { PgBossQueue } from './queue/queue.js';

async function startApiServer(): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger(cfg.LOG_LEVEL);
  const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
  let queue: PgBossQueue | undefined;

  try {
    queue = await PgBossQueue.start(cfg.DATABASE_URL, log);
    const repo = new PgRepo(pool, log);
    const services = buildServices(cfg, repo, log, queue);
    const app = await buildApp(
      cfg,
      repo,
      queue,
      log,
      services.crypto,
      services.wa,
      services.cod,
    );

    await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
    log.info({ port: cfg.PORT, mode: cfg.APP_MODE }, 'api listening (demo store only)');

    const stop = async (signal: string): Promise<void> => {
      log.info({ signal }, 'shutting down API server');
      try {
        await app.close();
        await queue?.stop();
        await pool.end();
        process.exit(0);
      } catch (err: unknown) {
        log.error(
          { errorName: err instanceof Error ? err.name : 'UnknownError' },
          'API shutdown encountered an error',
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
      'API server failed to start',
    );
    await queue?.stop().catch((): undefined => undefined);
    await pool.end().catch((): undefined => undefined);
    process.exit(1);
  }
}

void startApiServer();
