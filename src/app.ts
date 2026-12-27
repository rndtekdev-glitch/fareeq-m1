import path from 'node:path';
import { readFile } from 'node:fs/promises';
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

export function buildServices(
  cfg: Config,
  repo: Repo,
  log: Logger,
  queue: Queue,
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
    queue,
    log,
    demoStoreId: cfg.DEMO_STORE_ID,
  });

  return { crypto, tokens, salla, wa, cod, handler };
}

export async function buildApp(
  cfg: Config,
  repo: Repo,
  queue: Queue,
  log: Logger,
  crypto: FieldCrypto,
  wa: WhatsAppClient,
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    bodyLimit: 1024 * 1024,
  });

  try {
    await app.register(cors, {
      origin: true,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    });

    app.get('/health', async (): Promise<{ ok: boolean }> => ({ ok: true }));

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

    // App API routes
    await app.register(
      async (scope): Promise<void> => {
        await appApiRoutes(scope, repo, cfg.DEMO_STORE_ID, log, crypto, wa);
      },
      { prefix: '/app-api/v1' },
    );

    const publicRoot = path.join(process.cwd(), 'public');
    app.get('/', async (_request, reply) => {
      const index = await readFile(path.join(publicRoot, 'index.html'), 'utf8');
      const scriptTag = '<script type="module" src="/ui/agent-toggles.js"></script>';
      if (!index.includes('</body>')) {
        throw new Error('Dashboard index is missing its closing body tag');
      }
      const inboxLink =
        '<a href="/inbox" style="position:fixed;right:1rem;bottom:1rem;z-index:1001;padding:.75rem 1rem;border-radius:.5rem;background:#173b78;color:#fff;text-decoration:none">Human Handoff Inbox</a>';
      return reply
        .type('text/html; charset=utf-8')
        .send(index.replace('</body>', `${inboxLink}${scriptTag}</body>`));
    });

    app.get('/ui/agent-toggles.js', async (_request, reply) => {
      const script = await readFile(
        path.join(process.cwd(), 'dist', 'ui', 'agent-toggles.js'),
        'utf8',
      );
      return reply.type('application/javascript; charset=utf-8').send(script);
    });

    app.get('/inbox', async (_request, reply) => {
      const html = await readFile(path.join(process.cwd(), 'src', 'ui', 'handoff-inbox.html'), 'utf8');
      return reply.type('text/html; charset=utf-8').send(html);
    });

    app.get('/ui/handoff-inbox.js', async (_request, reply) => {
      const script = await readFile(
        path.join(process.cwd(), 'dist', 'ui', 'handoff-inbox.js'),
        'utf8',
      );
      return reply.type('application/javascript; charset=utf-8').send(script);
    });

    // Static Merchant UI assets. The dashboard index is served above so the maintained
    // agent-control module can be loaded without modifying generated Next.js output.
    await app.register(fastifyStatic, {
      root: publicRoot,
      prefix: '/',
      index: false,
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
