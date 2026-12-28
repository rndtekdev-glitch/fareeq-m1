import path from 'node:path';
import { readFile } from 'node:fs/promises';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { appApiRoutes } from './api/app-api.js';
import { SessionSigner, sessionRoutes } from './api/session.js';
import { buildManifests } from './agents/manifests.js';
import { CartRecoveryService } from './cart/recovery.js';
import { CodService } from './cod/service.js';
import { sweepCodFlows } from './cod/sweep.js';
import { GroqChat } from './llm/groq-chat.js';
import { VoiceReply } from './voice/reply.js';
import type { Config } from './config.js';
import { AgentActions } from './core/actions.js';
import { ApprovedActions } from './core/approvals.js';
import { registry } from './core/registry.js';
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
  actions: AgentActions;
  approved: ApprovedActions;
  cod: CodService;
  cartRecovery: CartRecoveryService;
  voiceReply: VoiceReply;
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
  const waConfig = {
    graphBase: cfg.META_GRAPH_BASE,
    phoneNumberId: cfg.WA_PHONE_NUMBER_ID,
    accessToken: cfg.WA_ACCESS_TOKEN,
    templateName: cfg.WA_COD_TEMPLATE_NAME,
    templateLang: cfg.WA_COD_TEMPLATE_LANG,
    allowlist: cfg.allowlist,
  };
  const wa = new WhatsAppClient(waConfig, http, log);
  const actions = new AgentActions({
    repo,
    crypto,
    wa,
    salla,
    log,
    manifests: buildManifests({
      confirmedTag: cfg.COD_CONFIRMED_TAG,
      cancelRequestedTag: cfg.COD_CANCEL_REQUESTED_TAG,
      codMessagesPerShopperPerDay: cfg.COD_MESSAGES_PER_SHOPPER_PER_DAY,
    }),
  });
  // Approved actions may cost money, so an unclear answer is never repeated.
  const once: HttpOptions = { ...http, retryServerErrors: false };
  const approved = new ApprovedActions({
    repo,
    crypto,
    queue,
    actions,
    registry,
    salla: new SallaClient(cfg.SALLA_API_BASE, tokens, once, log),
    wa: new WhatsAppClient(waConfig, once, log),
    log,
  });
  const cod = new CodService({
    repo,
    crypto,
    actions,
    log,
    confirmedTag: cfg.COD_CONFIRMED_TAG,
    cancelRequestedTag: cfg.COD_CANCEL_REQUESTED_TAG,
    confirmedStatusSlug: cfg.COD_CONFIRMED_STATUS_SLUG,
  });
  const cartRecovery = new CartRecoveryService({
    repo,
    crypto,
    actions,
    log,
    killSwitch: cfg.CART_RECOVERY_KILL_SWITCH,
  });
  const groqApiKey = process.env.GROQ_API_KEY;
  const chat = groqApiKey
    ? new GroqChat({
        repo,
        log,
        apiBase: cfg.GROQ_CHAT_API_BASE,
        apiKey: groqApiKey,
        fastModel: cfg.GROQ_CHAT_MODEL_FAST,
        model: cfg.GROQ_CHAT_MODEL,
        dailyTokenBudget: cfg.VOICE_DAILY_TOKEN_BUDGET,
        http,
      })
    : null;
  const voiceReply = new VoiceReply({ repo, crypto, chat, log });
  const handler = createJobHandler({
    repo,
    crypto,
    cod,
    cartRecovery,
    voiceReply,
    sweep: async () => {
      const now = new Date();
      await approved.requeue();
      if (now.getUTCMinutes() % 30 === 0) await cod.resendAnswers(now);
      await sweepCodFlows({
        repo,
        crypto,
        actions,
        log,
        reminderAfterMs: cfg.COD_REMINDER_AFTER_MINUTES * 60_000,
        timeoutAfterMs: cfg.COD_TIMEOUT_AFTER_MINUTES * 60_000,
        needsOpenWindow: !cfg.WA_COD_TEMPLATE_NAME,
      }, now);
      // Cart recovery: deliver scheduled attempts that are due (also applies quiet-hours defer).
      await cartRecovery.deliverDue(now);
    },
    tokens,
    actions,
    approved,
    media: wa,
    queue,
    log,
    demoStoreId: cfg.DEMO_STORE_ID,
  });

  return { crypto, tokens, salla, wa, actions, approved, cod, cartRecovery, voiceReply, handler };
}

/** Must load before the dashboard bundle, which calls the API as soon as it starts. */
const SESSION_SCRIPTS =
  '<script src="/ui/salla-embedded-sdk.js"></script><script src="/ui/session.js"></script>';

export async function buildApp(
  cfg: Config,
  repo: Repo,
  queue: Queue,
  log: Logger,
  { crypto, actions, approved, cod }: Pick<AppServices, 'crypto' | 'actions' | 'approved' | 'cod'>,
  http: HttpOptions = {},
): Promise<FastifyInstance> {
  const signer = new SessionSigner(cfg.FIELD_ENCRYPTION_KEY);
  const app = Fastify({
    logger: false,
    bodyLimit: 1024 * 1024,
  });

  try {
    // No CORS headers: the dashboard calls this API from its own origin, so browsers refuse other sites.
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

    // Outside the App API scope below, because that scope already requires a session.
    await app.register(
      async (scope): Promise<void> => {
        await sessionRoutes(scope, {
          repo,
          signer,
          log,
          sallaAppId: cfg.SALLA_APP_ID,
          introspectUrl: cfg.SALLA_INTROSPECT_URL,
          demoStoreId: cfg.DEMO_STORE_ID,
          http,
        });
      },
      { prefix: '/app-api/v1' },
    );

    // App API routes
    await app.register(
      async (scope): Promise<void> => {
        await appApiRoutes(scope, repo, cfg.DEMO_STORE_ID, log, crypto, actions, approved, cod, signer);
      },
      { prefix: '/app-api/v1' },
    );

    const publicRoot = path.join(process.cwd(), 'public');
    app.get('/', async (_request, reply) => {
      const index = await readFile(path.join(publicRoot, 'index.html'), 'utf8');
      const scriptTag =
        '<script type="module" src="/ui/agent-toggles.js"></script><script type="module" src="/ui/live-panels.js"></script>';
      if (!index.includes('</body>') || !index.includes('<head>')) {
        throw new Error('Dashboard index is missing its head or closing body tag');
      }
      const inboxLink =
        '<a href="/inbox" style="position:fixed;right:1rem;bottom:1rem;z-index:1001;padding:.75rem 1rem;border-radius:.5rem;background:#173b78;color:#fff;text-decoration:none">Human Handoff Inbox</a>';
      return reply
        .type('text/html; charset=utf-8')
        .header('referrer-policy', 'no-referrer') // The URL carries Salla's token.
        .send(
          index
            .replace('<head>', `<head>${SESSION_SCRIPTS}`)
            .replace('</body>', `${inboxLink}${scriptTag}</body>`),
        );
    });

    app.get('/ui/session.js', async (_request, reply) => {
      const script = await readFile(path.join(process.cwd(), 'dist', 'ui', 'session.js'), 'utf8');
      // tsc marks the file as a module, but it must run as a classic script before the dashboard.
      return reply
        .type('application/javascript; charset=utf-8')
        .send(script.replace(/^export \{\};$/m, ''));
    });

    app.get('/ui/salla-embedded-sdk.js', async (_request, reply) => {
      const sdk = await readFile(
        path.join(process.cwd(), 'node_modules', '@salla.sa', 'embedded-sdk', 'dist', 'umd', 'index.js'),
        'utf8',
      );
      // Browsers have no `process`. "production" also makes the SDK check who sent each message.
      return reply
        .type('application/javascript; charset=utf-8')
        .send(sdk.replaceAll('process.env.NODE_ENV', '"production"'));
    });

    app.get('/ui/agent-toggles.js', async (_request, reply) => {
      const script = await readFile(
        path.join(process.cwd(), 'dist', 'ui', 'agent-toggles.js'),
        'utf8',
      );
      return reply.type('application/javascript; charset=utf-8').send(script);
    });

    app.get('/ui/live-panels.js', async (_request, reply) => {
      const script = await readFile(path.join(process.cwd(), 'dist', 'ui', 'live-panels.js'), 'utf8');
      return reply.type('application/javascript; charset=utf-8').send(script);
    });

    app.get('/inbox', async (_request, reply) => {
      const html = await readFile(path.join(process.cwd(), 'src', 'ui', 'handoff-inbox.html'), 'utf8');
      return reply
        .type('text/html; charset=utf-8')
        .header('referrer-policy', 'no-referrer')
        .send(html.replace('<head>', `<head>${SESSION_SCRIPTS}`));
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
