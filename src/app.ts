import path from 'node:path';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { appApiRoutes } from './api/app-api.js';
import { CodService } from './cod/service.js';
import type { Config } from './config.js';
import type { Repo } from './db/types.js';
import { createJobHandler } from './jobs/handler.js';
import { FieldCrypto } from './lib/crypto.js';
import type { HttpOptions } from './lib/http.js';
import type { Logger } from './logger.js';
import type { JobHandler, Queue } from './queue/queue.js';
import { SallaClient } from './salla/client.js';
import { TokenManager } from './salla/tokens.js';
import { webhookRoutes } from './webhooks/routes.js';
import { WhatsAppClient } from './whatsapp/client.js';

/** Shared domain services and job handler constructed by {@link buildServices}. */
export interface AppServices {
  crypto: FieldCrypto;
  tokens: TokenManager;
  salla: SallaClient;
  wa: WhatsAppClient;
  cod: CodService;
  handler: JobHandler;
}

/**
 * Instantiates the shared encryption, OAuth token, API client, COD workflow,
 * and worker job-handler services used by the worker process and test suites.
 */
export function buildServices(
  cfg: Config,
  repo: Repo,
  log: Logger,
  http: HttpOptions = {},
): AppServices {
  const crypto = new FieldCrypto(cfg.FIELD_ENCRYPTION_KEY, cfg.PHONE_HASH_KEY);
  const tokens = new TokenManager({
    repo,
    crypto,
    clientId: cfg.SALLA_CLIENT_ID,
    clientSecret: cfg.SALLA_CLIENT_SECRET,
    tokenUrl: cfg.SALLA_OAUTH_TOKEN_URL,
    http,
    log,
  });
  const salla = new SallaClient(cfg.SALLA_API_BASE, tokens, http, log);
  const wa = new WhatsAppClient(
    {
      graphBase: cfg.META_GRAPH_BASE,
      phoneNumberId: cfg.WA_PHONE_NUMBER_ID,
      accessToken: cfg.WA_ACCESS_TOKEN,
      templateName: cfg.WA_COD_TEMPLATE_NAME,
      templateLang: cfg.WA_COD_TEMPLATE_LANG,
      allowlist: cfg.allowlist,
    },
    http,
    log,
  );
  const cod = new CodService({
    repo,
    crypto,
    salla,
    wa,
    log,
    confirmedTag: cfg.COD_CONFIRMED_TAG,
    cancelRequestedTag: cfg.COD_CANCEL_REQUESTED_TAG,
    confirmedStatusSlug: cfg.COD_CONFIRMED_STATUS_SLUG,
  });
  const handler = createJobHandler({
    repo,
    crypto,
    cod,
    tokens,
    wa,
    log,
    demoStoreId: cfg.DEMO_STORE_ID,
  });

  return { crypto, tokens, salla, wa, cod, handler };
}

/**
 * Builds and configures the Fastify HTTP server, registering routes in strict precedence:
 * 1. CORS
 * 2. Health probe (`/health`)
 * 3. Webhook ingestion (`/webhook/*` and `/webhooks/*`) with raw-body parsing
 * 4. Merchant dashboard REST API (`/app-api/v1/*`)
 * 5. Static embedded UI assets (`public/`) with index.html fallback
 */
export async function buildApp(
  cfg: Config,
  repo: Repo,
  queue: Queue,
  log: Logger,
  crypto: FieldCrypto,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });

  try {
    // CORS must be registered before routes so preflight OPTIONS and dashboard fetches work
    await app.register(cors, {
      origin: true,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    });

    app.get('/health', async (): Promise<{ ok: boolean }> => ({ ok: true }));

    // Register webhooks first so raw-buffer JSON parsing stays scoped and static routes never shadow GET /webhook/meta.
    await app.register(async (scope): Promise<void> => {
      await webhookRoutes(scope, {
        repo,
        queue,
        crypto,
        log,
        sallaWebhookSecret: cfg.SALLA_WEBHOOK_SECRET,
        metaAppSecret: cfg.META_APP_SECRET,
        metaVerifyToken: cfg.META_WEBHOOK_VERIFY_TOKEN,
        demoStoreId: cfg.DEMO_STORE_ID,
      });
    });

    // Register App API routes
    await app.register(
      async (scope): Promise<void> => {
        await appApiRoutes(scope, repo, log);
      },
      { prefix: '/app-api/v1' },
    );

    // Register static Merchant UI assets last.
    // Added 'index' to ensure root '/' serves index.html
    await app.register(fastifyStatic, {
      root: path.join(process.cwd(), 'public'),
      prefix: '/',
      index: ['index.html'],
    });

    return app;
  } catch (err: unknown) {
    log.error(
      { errorName: err instanceof Error ? err.name : 'UnknownError' },
      'failed to build Fastify application',
    );
    throw err;
  }
}
