import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Repo } from '../db/types.js';
import type { FieldCrypto } from '../lib/crypto.js';
import { fieldNames, type Logger } from '../logger.js';
import type { Queue } from '../queue/queue.js';
import { sallaIdempotencyKey } from '../salla/payload.js';
import { verifyMetaSignature, verifySallaSignature } from '../security/signatures.js';

/** Dependencies required by {@link webhookRoutes}. */
export interface WebhookDeps {
  repo: Repo;
  queue: Queue;
  crypto: FieldCrypto;
  log: Logger;
  sallaWebhookSecret: string;
  metaAppSecret: string;
  metaVerifyToken: string;
  demoStoreId: string;
}

function readHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractMetaMessageIds(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.entry)) {
    return [];
  }

  const messageIds: string[] = [];
  for (const entry of body.entry) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) {
      continue;
    }
    for (const change of entry.changes) {
      if (!isRecord(change) || !isRecord(change.value) || !Array.isArray(change.value.messages)) {
        continue;
      }
      for (const message of change.value.messages) {
        if (isRecord(message) && (typeof message.id === 'string' || typeof message.id === 'number')) {
          messageIds.push(String(message.id));
        }
      }
    }
  }
  return messageIds;
}

export async function webhookRoutes(app: FastifyInstance, d: WebhookDeps): Promise<void> {
  // Keep body as raw bytes so HMAC signatures are verified against exact wire bytes.
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (_req, body, done) => done(null, body),
  );

  const enqueue = async (job: 'salla.event' | 'meta.event', eventId: number): Promise<void> => {
    await d.queue.send(job, { eventId });
    await d.repo.markEventQueued(eventId);
  };

  /**
   * If the first delivery was stored but never reached the queue, the provider's retry
   * must start the job; otherwise the event would be dropped as a duplicate.
   */
  const requeueIfLost = async (job: 'salla.event' | 'meta.event', key: string): Promise<boolean> => {
    const eventId = await d.repo.findUnqueuedEvent(key);
    if (eventId === null) return false;
    await enqueue(job, eventId);
    return true;
  };

  const handleSallaWebhook = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
    const raw = req.body;
    if (
      !Buffer.isBuffer(raw) ||
      !verifySallaSignature(
        raw,
        readHeader(req.headers['x-salla-signature']),
        d.sallaWebhookSecret,
        readHeader(req.headers['x-salla-security-strategy']),
      )
    ) {
      d.log.warn({ route: 'salla' }, 'rejected: bad signature');
      return reply.code(401).send({ ok: false });
    }

    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      return reply.code(400).send({ ok: false });
    }

    const record = isRecord(body) ? body : {};
    const merchant = record.merchant !== undefined ? String(record.merchant).trim() : null;
    const expectedMerchant = String(d.demoStoreId).trim();
    const eventName = typeof record.event === 'string' ? record.event : 'unknown';

    if (merchant !== expectedMerchant) {
      d.log.warn(
        { event: eventName, receivedMerchant: merchant, expectedMerchant: expectedMerchant },
        'ignored: not the demo store'
      );
      return reply.code(200).send({ ok: true, ignored: true });
    }

    try {
      const rawHash = createHash('sha256').update(raw).digest('hex');
      const key = sallaIdempotencyKey(record, rawHash);
      const id = await d.repo.recordEvent({
        source: 'salla',
        key,
        event: eventName,
        merchantId: merchant,
        payloadEnc: d.crypto.encrypt(raw.toString('utf8')),
      });

      if (id === null) {
        const requeued = await requeueIfLost('salla.event', key);
        d.log.info({ event: eventName, merchant, requeued }, 'duplicate salla webhook');
        return reply.code(200).send({ ok: true, duplicate: true });
      }

      d.log.info(
        { event: eventName, merchant, eventId: id, fields: fieldNames(record, 1) },
        'salla webhook accepted',
      );
      await enqueue('salla.event', id);
      return reply.code(200).send({ ok: true });
    } catch (err: unknown) {
      d.log.error(
        {
          route: 'salla',
          event: eventName,
          merchant,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'failed to persist or enqueue salla webhook',
      );
      return reply.code(500).send({ ok: false });
    }
  };

  const handleMetaVerification = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
    const query = isRecord(req.query) ? req.query : {};
    if (
      query['hub.mode'] === 'subscribe' &&
      query['hub.verify_token'] === d.metaVerifyToken
    ) {
      const challenge =
        typeof query['hub.challenge'] === 'string' ? query['hub.challenge'] : '';
      return reply.code(200).type('text/plain').send(challenge);
    }
    return reply.code(403).send();
  };

  const handleMetaWebhook = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
    const raw = req.body;
    d.log.info('Incoming Meta Webhook Request received');

    if (
      !Buffer.isBuffer(raw) ||
      !verifyMetaSignature(raw, readHeader(req.headers['x-hub-signature-256']), d.metaAppSecret)
    ) {
      d.log.warn(
        {
          route: 'meta',
          isBuffer: Buffer.isBuffer(raw),
          hasSignature: Boolean(req.headers['x-hub-signature-256']),
        },
        'rejected: bad signature'
      );
      return reply.code(401).send();
    }

    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      return reply.code(400).send();
    }

    const messageIds = extractMetaMessageIds(body);
    if (messageIds.length === 0) {
      d.log.info('Meta Webhook: No message IDs found (status update or empty)');
      return reply.code(200).send();
    }

    try {
      const key = `meta:msg:${messageIds.sort().join(',')}`;
      const id = await d.repo.recordEvent({
        source: 'meta',
        key,
        event: 'messages',
        merchantId: null,
        payloadEnc: d.crypto.encrypt(raw.toString('utf8')),
      });

      if (id !== null) {
        d.log.info(
          { eventId: id, messageCount: messageIds.length, fields: fieldNames(body, 1) },
          'meta webhook accepted and queued',
        );
        await enqueue('meta.event', id);
      } else {
        const requeued = await requeueIfLost('meta.event', key);
        d.log.info({ requeued }, 'duplicate meta webhook');
      }
      return reply.code(200).send();
    } catch (err: unknown) {
      d.log.error(
        {
          route: 'meta',
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'failed to persist or enqueue meta webhook',
      );
      return reply.code(500).send();
    }
  };

  app.post('/webhook/salla', handleSallaWebhook);
  app.post('/webhooks/salla', handleSallaWebhook);

  app.get('/webhook/meta', handleMetaVerification);
  app.get('/webhooks/meta', handleMetaVerification);

  app.post('/webhook/meta', handleMetaWebhook);
  app.post('/webhooks/meta', handleMetaWebhook);
}
