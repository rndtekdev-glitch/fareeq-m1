// Builds the Fastify app and the shared services. Used by api.ts, worker.ts and the tests.
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import path from 'node:path';
import type { Config } from './config.js';
import type { Repo } from './db/types.js';
import { FieldCrypto } from './lib/crypto.js';
import type { HttpOptions } from './lib/http.js';
import type { Logger } from './logger.js';
import { CodService } from './cod/service.js';
import { SallaClient } from './salla/client.js';
import { TokenManager } from './salla/tokens.js';
import { WhatsAppClient } from './whatsapp/client.js';
import { webhookRoutes } from './webhooks/routes.js';
import type { Queue } from './queue/queue.js';
import { createJobHandler } from './jobs/handler.js';
import { appApiRoutes } from './api/app-api.js';

export function buildServices(cfg: Config, repo: Repo, log: Logger, http: HttpOptions = {}) {
  const crypto = new FieldCrypto(cfg.FIELD_ENCRYPTION_KEY, cfg.PHONE_HASH_KEY);
  const tokens = new TokenManager({ repo, crypto, clientId: cfg.SALLA_CLIENT_ID, clientSecret: cfg.SALLA_CLIENT_SECRET, tokenUrl: cfg.SALLA_OAUTH_TOKEN_URL, http });
  const salla = new SallaClient(cfg.SALLA_API_BASE, tokens, http);
  const wa = new WhatsAppClient({
    graphBase: cfg.META_GRAPH_BASE, phoneNumberId: cfg.WA_PHONE_NUMBER_ID, accessToken: cfg.WA_ACCESS_TOKEN,
    templateName: cfg.WA_COD_TEMPLATE_NAME, templateLang: cfg.WA_COD_TEMPLATE_LANG, allowlist: cfg.allowlist,
  }, http);
  const cod = new CodService({
    repo, crypto, salla, wa, log, confirmedTag: cfg.COD_CONFIRMED_TAG, cancelRequestedTag: cfg.COD_CANCEL_REQUESTED_TAG,
    confirmedStatusSlug: cfg.COD_CONFIRMED_STATUS_SLUG,
  });
  const handler = createJobHandler({ repo, crypto, cod, tokens, wa, log, demoStoreId: cfg.DEMO_STORE_ID });
  return { crypto, tokens, salla, wa, cod, handler };
}

export async function buildApp(cfg: Config, repo: Repo, queue: Queue, log: Logger, crypto: FieldCrypto) {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  
  app.get('/health', async () => ({ ok: true }));

  // 1. Register Webhooks FIRST (so static file handler doesn't catch the GET request)
  await app.register(async (scope) => webhookRoutes(scope, {
    repo, queue, crypto, log, sallaWebhookSecret: cfg.SALLA_WEBHOOK_SECRET, metaAppSecret: cfg.META_APP_SECRET,
    metaVerifyToken: cfg.META_WEBHOOK_VERIFY_TOKEN, demoStoreId: cfg.DEMO_STORE_ID,
  }));

  // 2. Register App API Routes
  await app.register(async (scope) => appApiRoutes(scope, repo), { prefix: '/app-api/v1' });

  // 3. Register Static Files LAST (for Merchant UI)
  // Serving the Embedded Page (Merchant UI)
  await app.register(fastifyStatic, {
    root: path.join(process.cwd(), 'public'),
    prefix: '/', 
  });

  return app;
}