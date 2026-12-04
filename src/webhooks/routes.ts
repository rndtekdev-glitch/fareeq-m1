// Webhook endpoints. Each one: read RAW body -> verify signature -> save once -> queue -> 200 fast.
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Repo } from '../db/types.js';
import type { FieldCrypto } from '../lib/crypto.js';
import { fieldNames, type Logger } from '../logger.js';
import type { Queue } from '../queue/queue.js';
import { sallaIdempotencyKey } from '../salla/payload.js';
import { verifyMetaSignature, verifySallaSignature } from '../security/signatures.js';

export interface WebhookDeps {
  repo: Repo; queue: Queue; crypto: FieldCrypto; log: Logger;
  sallaWebhookSecret: string; metaAppSecret: string; metaVerifyToken: string; demoStoreId: string;
}

const header = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export async function webhookRoutes(app: FastifyInstance, d: WebhookDeps) {
  // Keep the body as raw bytes in this plugin so signatures are checked on the exact bytes received.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  // Changed to singular /webhook/salla
  app.post('/webhook/salla', async (req, reply) => {
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw) || !verifySallaSignature(raw, header(req.headers['x-salla-signature']), d.sallaWebhookSecret, header(req.headers['x-salla-security-strategy']))) {
      d.log.warn({ route: 'salla' }, 'rejected: bad signature');
      return reply.code(401).send({ ok: false });
    }
    let body: any;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return reply.code(400).send({ ok: false }); }
    const merchant = body?.merchant !== undefined ? String(body.merchant) : null;
    if (merchant !== d.demoStoreId) {
      // STOP guard: R1 only processes the demo store. Answer 200 so Salla does not retry.
      d.log.warn({ event: body?.event }, 'ignored: not the demo store');
      return reply.code(200).send({ ok: true, ignored: true });
    }
    const key = sallaIdempotencyKey(body, createHash('sha256').update(raw).digest('hex'));
    const id = await d.repo.recordEvent({ source: 'salla', key, event: String(body.event ?? 'unknown'), merchantId: merchant, payloadEnc: d.crypto.encrypt(raw.toString('utf8')) });
    if (id === null) return reply.code(200).send({ ok: true, duplicate: true });
    d.log.info({ event: body.event, eventId: id, fields: fieldNames(body, 1) }, 'salla webhook accepted');
    await d.queue.send('salla.event', { eventId: id });
    return reply.code(200).send({ ok: true });
  });

  // Changed to singular /webhook/meta
  // Meta webhook verification handshake.
  app.get('/webhook/meta', async (req, reply) => {
    const q = req.query as Record<string, string>;
    if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === d.metaVerifyToken) return reply.code(200).type('text/plain').send(q['hub.challenge'] ?? '');
    return reply.code(403).send();
  });

  // Changed to singular /webhook/meta
  app.post('/webhook/meta', async (req, reply) => {
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw) || !verifyMetaSignature(raw, header(req.headers['x-hub-signature-256']), d.metaAppSecret)) {
      d.log.warn({ route: 'meta' }, 'rejected: bad signature');
      return reply.code(401).send();
    }
    let body: any;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return reply.code(400).send(); }
    // One event per inbound message id (Meta may retry and send duplicates). Status updates are skipped in M1.
    const messageIds: string[] = [];
    for (const e of body?.entry ?? []) for (const c of e?.changes ?? []) for (const m of c?.value?.messages ?? []) if (m?.id) messageIds.push(String(m.id));
    if (messageIds.length === 0) return reply.code(200).send();
    const key = `meta:msg:${messageIds.sort().join(',')}`;
    const id = await d.repo.recordEvent({ source: 'meta', key, event: 'messages', merchantId: null, payloadEnc: d.crypto.encrypt(raw.toString('utf8')) });
    if (id !== null) await d.queue.send('meta.event', { eventId: id });
    return reply.code(200).send();
  });
}