import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Repo } from '../db/types.js';
import { HttpError, requestJson, type HttpOptions } from '../lib/http.js';
import type { Logger } from '../logger.js';

/** Dashboard sessions end after this time. Staff then sign in again from Salla. */
export const SESSION_TTL_SECONDS = 60 * 60;

const claimsSchema = z.object({
  merchantId: z.string().min(1),
  userId: z.string().min(1),
  exp: z.number().int(),
});

/** Who is signed in: a Salla merchant and the Salla user inside it. */
export type SessionClaims = z.infer<typeof claimsSchema>;

/** Issues and checks signed dashboard sessions. The signing key is derived, never stored. */
export class SessionSigner {
  private readonly key: Buffer;

  constructor(masterKeyBase64: string) {
    this.key = Buffer.from(
      hkdfSync('sha256', Buffer.from(masterKeyBase64, 'base64'), '', 'fareeq-dashboard-session-v1', 32),
    );
  }

  private sign(payload: string): Buffer {
    return createHmac('sha256', this.key).update(payload).digest();
  }

  issue(merchantId: string, userId: string, nowMs: number = Date.now()): string {
    const claims: SessionClaims = {
      merchantId,
      userId,
      exp: Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS,
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${payload}.${this.sign(payload).toString('base64url')}`;
  }

  /** Returns the claims, or `null` when the session is forged, malformed or expired. */
  verify(session: string, nowMs: number = Date.now()): SessionClaims | null {
    const [payload, signature, ...rest] = session.split('.');
    if (!payload || !signature || rest.length > 0) return null;
    const given = Buffer.from(signature, 'base64url');
    const expected = this.sign(payload);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const claims = claimsSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
      return claims.exp * 1000 > nowMs ? claims : null;
    } catch {
      return null;
    }
  }
}

// https://docs.salla.dev/embedded-sdk/authentication.md (read 2026-12-28)
const introspectSchema = z.object({
  success: z.literal(true),
  data: z.object({
    merchant_id: z.union([z.number(), z.string().min(1)]).transform(String),
    user_id: z.union([z.number(), z.string().min(1)]).transform(String),
    exp: z.string().transform((value) => Date.parse(value)),
  }),
});

const loginBodySchema = z.object({ token: z.string().min(1).max(4096) });

export interface SessionRouteDeps {
  repo: Repo;
  signer: SessionSigner;
  log: Logger;
  sallaAppId: string;
  introspectUrl: string;
  demoStoreId: string;
  http?: HttpOptions;
}

/** `POST /session`: swaps the short-lived token Salla puts in the page URL for our own session. */
export async function sessionRoutes(fastify: FastifyInstance, d: SessionRouteDeps): Promise<void> {
  fastify.post('/session', async (request, reply) => {
    const body = loginBodySchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: 'Invalid request' });
    if (!d.sallaAppId) {
      d.log.error('dashboard login refused: SALLA_APP_ID is not set');
      return reply.status(503).send({ error: 'Login is not configured' });
    }

    let response: unknown;
    try {
      response = await requestJson(
        d.introspectUrl,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 's-source': d.sallaAppId },
          body: JSON.stringify({ token: body.data.token }),
        },
        { maxRetries: 1, timeoutMs: 10_000, ...d.http },
      );
    } catch (err: unknown) {
      const status = err instanceof HttpError ? err.status : null;
      d.log.warn({ status, errorName: err instanceof Error ? err.name : 'UnknownError' }, 'salla token check failed');
      if (status !== null && status >= 400 && status < 500 && status !== 429) {
        return reply.status(401).send({ error: 'Salla did not accept this login' });
      }
      return reply.status(502).send({ error: 'Salla could not be reached. Please try again.' });
    }

    const checked = introspectSchema.safeParse(response);
    // `!(exp > now)` also refuses an unreadable date.
    if (!checked.success || !(checked.data.data.exp > Date.now())) {
      d.log.warn('salla token refused: unsuccessful or expired');
      return reply.status(401).send({ error: 'Salla did not accept this login' });
    }

    const { merchant_id: merchantId, user_id: userId } = checked.data.data;
    const store = merchantId === d.demoStoreId ? await d.repo.getStoreByMerchant(merchantId) : null;
    if (store?.status !== 'active') {
      d.log.warn({ merchant: merchantId }, 'dashboard login refused: store is not active here');
      return reply.status(403).send({ error: 'Fareeq is not active for this store' });
    }

    await d.repo.audit({ storeId: store.id, actor: `salla:${userId}`, action: 'dashboard.login', result: 'ok' });
    return { session: d.signer.issue(merchantId, userId), expiresIn: SESSION_TTL_SECONDS };
  });
}
