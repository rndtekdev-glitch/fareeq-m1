// Worker process: runs queued jobs (the COD agent). Run: npm run dev:worker
import pg from 'pg';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { PgRepo } from './db/pgRepo.js';
import { PgBossQueue } from './queue/queue.js';
import { buildServices } from './app.js';

const cfg = loadConfig();
const log = createLogger(cfg.LOG_LEVEL);
const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
const { handler } = buildServices(cfg, new PgRepo(pool), log);
const queue = await PgBossQueue.start(cfg.DATABASE_URL);
await queue.work(handler);
log.info({ mode: cfg.APP_MODE }, 'worker started (demo store only)');

const stop = async () => { await queue.stop(); await pool.end(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
