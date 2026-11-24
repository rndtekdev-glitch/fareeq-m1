// API process: receives webhooks and queues jobs. Run: npm run dev:api
import pg from 'pg';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { PgRepo } from './db/pgRepo.js';
import { PgBossQueue } from './queue/queue.js';
import { FieldCrypto } from './lib/crypto.js';
import { buildApp } from './app.js';

const cfg = loadConfig();
const log = createLogger(cfg.LOG_LEVEL);
const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
const queue = await PgBossQueue.start(cfg.DATABASE_URL);
const app = await buildApp(cfg, new PgRepo(pool), queue, log, new FieldCrypto(cfg.FIELD_ENCRYPTION_KEY, cfg.PHONE_HASH_KEY));
await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
log.info({ port: cfg.PORT, mode: cfg.APP_MODE }, 'api listening (demo store only)');

const stop = async () => { await app.close(); await queue.stop(); await pool.end(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
