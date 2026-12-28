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

// Salla's Easy-Mode Embedded Pages token (PASETO v4s.public) is verified with
// GET https://accounts.salla.sa/oauth2/user/info and `Authorization: Bearer <token>`.
// The reply wraps the identity in `{data: {id: <user_id>, merchant: {id: <merchant_id>, ...}, ...}}`.
// `oauth2/token/info` returns 404 globally and is NOT the right endpoint. We still
// accept a flat OAuth2 claim set (merchant_id / user_id / app_id / exp) for tests
// and in case Salla ever responds that way for the same bearer.
const introspectSchema = z
  .object({
    active: z.boolean().optional(),
    success: z.boolean().optional(),
    data: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

function toStringOrNull(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return null;
}

function parseExpToMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Treat large numbers as ms, otherwise as unix seconds. Both show up in the wild.
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.length > 0) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber > 1e12 ? asNumber : asNumber * 1000;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

interface SallaClaims {
  merchantId: string | null;
  userId: string | null;
  appId: string | null;
  /** `null` when no exp/expires_at key was present at all — user/info does not include it. */
  expMs: number | null;
}

function readClaims(payload: unknown): SallaClaims {
  if (!payload || typeof payload !== 'object') {
    return { merchantId: null, userId: null, appId: null, expMs: null };
  }
  const root = payload as Record<string, unknown>;
  // Salla's oauth2/user/info wraps claims in `data: { id, merchant: { id, ... }, ... }`.
  // The older /introspect gateway returned them flat; both shapes are accepted.
  const data: Record<string, unknown> =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;
  const merchantRaw =
    data.merchant_id ??
    (data.merchant && typeof data.merchant === 'object'
      ? (data.merchant as Record<string, unknown>).id
      : undefined) ??
    data.store_id;
  // user/info returns `id` for the user; the flat shape calls it `user_id`.
  const userRaw = data.user_id ?? data.id;
  const appRaw = data.app_id ?? data.client_id;
  const expRaw = 'exp' in data ? data.exp : 'expires_at' in data ? data.expires_at : undefined;
  return {
    merchantId: toStringOrNull(merchantRaw),
    userId: toStringOrNull(userRaw),
    appId: toStringOrNull(appRaw),
    expMs: expRaw === undefined ? null : parseExpToMs(expRaw),
  };
}

// Raised from 4096 because real Salla Embedded Pages JWTs can exceed that length
// when scopes or claims are added, which was tripping `safeParse` with a 400.
const loginBodySchema = z.object({ token: z.string().min(1).max(16_384) }).partial();

/** Pulls the Salla token from Authorization: Bearer or JSON body.token. */
function readSallaToken(
  authorizationHeader: string | string[] | undefined,
  body: unknown,
): string | null {
  const auth = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    const t = match?.[1]?.trim();
    if (t) return t;
  }
  const parsed = loginBodySchema.safeParse(body ?? {});
  if (parsed.success && parsed.data.token) return parsed.data.token;
  return null;
}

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
    const sallaToken = readSallaToken(request.headers.authorization, request.body);
    // No token in either the Authorization header or the body: we're past auth (this route is
    // exempt), so the correct answer is 400 — not 401.
    if (!sallaToken) return reply.status(400).send({ error: 'Missing Salla token' });
    if (!d.sallaAppId) {
      d.log.error('dashboard login refused: SALLA_APP_ID is not set');
      return reply.status(503).send({ error: 'Login is not configured' });
    }

    let response: unknown;
    try {
      response = await requestJson(
        d.introspectUrl,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${sallaToken}`,
            accept: 'application/json',
          },
        },
        { maxRetries: 1, timeoutMs: 10_000, ...d.http },
      );
    } catch (err: unknown) {
      const status = err instanceof HttpError ? err.status : null;
      const bodyPreview = err instanceof HttpError ? err.bodyPreview : '';
      // Log the URL, status and first 200 chars of Salla's reply so Railway logs show
      // exactly what Salla said — critical when the endpoint moves or returns a new shape.
      d.log.warn(
        {
          url: d.introspectUrl,
          status,
          bodyPreview,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'salla token check failed',
      );
      if (status !== null && status >= 400 && status < 500 && status !== 429) {
        return reply.status(401).send({ error: 'Salla did not accept this login' });
      }
      return reply.status(502).send({ error: 'Salla could not be reached. Please try again.' });
    }

    const parsed = introspectSchema.safeParse(response);
    if (!parsed.success) {
      d.log.warn('salla token refused: unparseable introspection response');
      return reply.status(401).send({ error: 'Salla did not accept this login' });
    }
    // Salla sometimes signals rejection with 200 OK plus active:false or success:false.
    if (parsed.data.active === false || parsed.data.success === false) {
      d.log.warn('salla token refused: introspection marked inactive');
      return reply.status(401).send({ error: 'Salla did not accept this login' });
    }

    const claims = readClaims(parsed.data);
    if (!claims.merchantId || !claims.userId) {
      d.log.warn('salla token refused: missing merchant_id or user_id in introspection response');
      return reply.status(401).send({ error: 'Salla did not accept this login' });
    }
    // Enforce exp only when the response actually carried one. oauth2/user/info does
    // not return exp — the proof the token is valid is Salla's 200 OK itself — but the
    // older flat gateway did include it, so refuse if it is explicitly present and past.
    if (claims.expMs !== null && !(claims.expMs > Date.now())) {
      d.log.warn('salla token refused: exp present but expired/unreadable');
      return reply.status(401).send({ error: 'Salla did not accept this login' });
    }
    if (claims.appId !== null) {
      // Reject a token issued for another app when the provider told us which app it is.
      if (claims.appId !== d.sallaAppId) {
        d.log.warn({ appIdMatches: false }, 'salla token refused: wrong app');
        return reply.status(401).send({ error: 'Salla did not accept this login' });
      }
    } else {
      // oauth2/user/info does not include app_id; the merchant_id check below is our
      // remaining defence that this token belongs to a store that installed this app.
      d.log.warn(
        { url: d.introspectUrl },
        'salla introspection response did not include app_id; enforcing merchant_id only',
      );
    }

    const store = await d.repo.getStoreByMerchant(claims.merchantId);
    if (!store || store.status !== 'active') {
      d.log.warn({ merchant: claims.merchantId }, 'dashboard login refused: app not installed on this store');
      return reply.status(403).send({ error: 'Install the app on your Salla store first' });
    }

    await d.repo.audit({
      storeId: store.id,
      actor: `salla:${claims.userId}`,
      action: 'dashboard.login',
      result: 'ok',
    });
    return { session: d.signer.issue(claims.merchantId, claims.userId), expiresIn: SESSION_TTL_SECONDS };
  });
}
