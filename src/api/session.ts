import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { decode as cborDecode } from 'cbor-x';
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

// ============================================================================
//  !!! TEMPORARY DEMO UNBLOCK — PASETO signature verification is SKIPPED !!!
//  Salla's embedded page tokens are PASETO v4 (`v4s.public.*`) and the Salla
//  introspection endpoint that accepts them is not publicly documented —
//  `oauth2/token/info` is 404 and `oauth2/user/info` rejects the v4s key prefix
//  with 401 "Unknown key prefix". Until we have Salla's public verification
//  key (or the right endpoint), this file decodes the PASETO payload LOCALLY
//  without checking the signature, so staff can open the dashboard from Salla.
//
//  SECURITY: anyone who can forge a PASETO-shaped token with an installed
//  store's merchant_id in the payload can sign in as that store's staff.
//  The install check is our only remaining defence here. Replace this with
//  real Ed25519 signature verification against Salla's public key BEFORE
//  onboarding customers other than the demo store.
// ============================================================================
//
// A token that does NOT start with v4s.public./v4.public. falls through to
// the legacy OAuth2 path: GET https://accounts.salla.sa/oauth2/user/info
// with `Authorization: Bearer <token>`. The reply wraps the identity in
// `{data: {id, merchant: {id, ...}, ...}}`. We also accept the flat
// `{merchant_id, user_id, app_id, exp}` shape for tests and for the older
// `/exchange-authority/v1/introspect` gateway.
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
  // The older /introspect gateway returned them flat; the PASETO payload may use any
  // of these spellings. Try each in order.
  const data: Record<string, unknown> =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;
  // `merchant` may be an object (`{id: N}`) OR a bare number/string in some payloads.
  const merchantFromObj =
    data.merchant && typeof data.merchant === 'object' && !Array.isArray(data.merchant)
      ? (data.merchant as Record<string, unknown>).id
      : undefined;
  const merchantAsScalar =
    typeof data.merchant === 'number' || typeof data.merchant === 'string'
      ? data.merchant
      : undefined;
  const merchantRaw =
    data.merchant_id ??
    merchantFromObj ??
    merchantAsScalar ??
    data.store_id ??
    data.sid ??
    data.sub;
  // user/info returns `id` for the user; the flat shape calls it `user_id`; PASETO payloads
  // may also put it in `sub` (OAuth2/JWT convention).
  const userRaw = data.user_id ?? data.id ?? data.uid;
  const appRaw = data.app_id ?? data.client_id ?? data.aud;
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

/** True when the token has the PASETO v4 public prefix we expect from Salla's embedded pages. */
function isPasetoV4Public(token: string): boolean {
  return token.startsWith('v4s.public.') || token.startsWith('v4.public.');
}

/** Outcome of a successful PASETO decode: the parsed object + which coder produced it. */
interface DecodedPaseto {
  payload: Record<string, unknown>;
  keys: string[];
  /** Which attempt produced the payload — for the Railway debug log. */
  coder: 'json-full' | 'json-stripped64' | 'json-prefix-scan' | 'cbor-full' | 'cbor-stripped64';
  bytesLen: number;
  hexHead: string;
  hexTail: string;
}

/**
 * If `text` starts with `{`, returns the substring up to and including the matching
 * closing `}` (depth-tracked, string-literal and escape aware). Returns `null` otherwise.
 * Used to pull a well-formed JSON object off the front of a buffer that has arbitrary
 * trailing binary — which is what Salla's PASETO payload layout appears to be.
 */
function findJsonObjectPrefix(text: string): string | null {
  if (text.length === 0 || text.charCodeAt(0) !== 0x7b /* { */) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === '\\') {
        escape = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(0, i + 1);
    }
  }
  return null;
}

interface DecodeFailure {
  reason: 'bad-shape' | 'bad-base64url' | 'no-decoder-matched';
  bytesLen: number;
  hexHead: string;
  hexTail: string;
}

function hexSlice(bytes: Buffer, start: number, end: number): string {
  if (bytes.length === 0) return '';
  const clampedStart = Math.max(0, Math.min(bytes.length, start));
  const clampedEnd = Math.max(clampedStart, Math.min(bytes.length, end));
  return bytes.subarray(clampedStart, clampedEnd).toString('hex');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  // cbor-x may return a Map for maps with non-string keys. Flatten string-key entries.
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of value) if (typeof k === 'string') out[k] = v;
    return out;
  }
  return value as Record<string, unknown>;
}

/**
 * Decodes the payload of a PASETO v4 public token WITHOUT verifying the signature.
 * Salla's v4s.public variant may use JSON OR CBOR as the payload encoding (PASERK v4s
 * allows CBOR), so we try both — each on the full buffer AND on the buffer with the
 * trailing 64-byte Ed25519 signature stripped. Returns a `DecodeFailure` with hex
 * previews when nothing matches, so Railway logs show the real shape.
 */
function decodePasetoV4Public(token: string): DecodedPaseto | DecodeFailure {
  const parts = token.split('.');
  const empty = { bytesLen: 0, hexHead: '', hexTail: '' } as const;
  // Expected: v4s.public.<base64url(payload[||signature])>[.<base64url(footer)>]
  if (parts.length < 3 || parts.length > 4) return { reason: 'bad-shape', ...empty };
  const payloadB64 = parts[2];
  if (!payloadB64) return { reason: 'bad-shape', ...empty };
  let bytes: Buffer;
  try {
    bytes = Buffer.from(payloadB64, 'base64url');
  } catch {
    return { reason: 'bad-base64url', ...empty };
  }

  const bytesLen = bytes.length;
  const hexHead = hexSlice(bytes, 0, 32);
  const hexTail = hexSlice(bytes, Math.max(0, bytesLen - 32), bytesLen);
  const stripped = bytesLen > 64 ? bytes.subarray(0, bytesLen - 64) : null;

  const attempts: Array<{ coder: DecodedPaseto['coder']; run: () => unknown }> = [
    { coder: 'json-full', run: () => JSON.parse(bytes.toString('utf8')) },
  ];
  if (stripped) {
    attempts.push({ coder: 'json-stripped64', run: () => JSON.parse(stripped.toString('utf8')) });
  }
  // Salla's observed shape is JSON followed by a 64-byte Ed25519 signature AND an
  // unpredictable amount of trailing zero padding, so neither json-full nor
  // json-stripped64 matches in production. Walk the UTF-8 string, respecting string
  // literals and backslash escapes, until the top-level `{` is matched, and parse
  // just that prefix. Node's utf8 decoder replaces invalid bytes with U+FFFD, so
  // binary in the trailer doesn't throw here.
  attempts.push({
    coder: 'json-prefix-scan',
    run: () => {
      const text = bytes.toString('utf8');
      const prefix = findJsonObjectPrefix(text);
      if (prefix === null) throw new Error('no json object prefix');
      return JSON.parse(prefix);
    },
  });
  attempts.push({ coder: 'cbor-full', run: () => cborDecode(bytes) });
  if (stripped) {
    attempts.push({ coder: 'cbor-stripped64', run: () => cborDecode(stripped) });
  }

  for (const attempt of attempts) {
    try {
      const decoded = asRecord(attempt.run());
      if (decoded) {
        return {
          payload: decoded,
          keys: Object.keys(decoded),
          coder: attempt.coder,
          bytesLen,
          hexHead,
          hexTail,
        };
      }
    } catch {
      // Not this encoding; try the next.
    }
  }
  return { reason: 'no-decoder-matched', bytesLen, hexHead, hexTail };
}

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

    // TEMPORARY DEMO PATH — see the "TEMPORARY DEMO UNBLOCK" notice at the top
    // of this file. Signature is NOT verified; do not keep this past the demo.
    // TODO(auth-paseto-verify): verify PASETO signature with Salla's Ed25519 public
    // key before onboarding non-demo stores, then delete this branch.
    if (isPasetoV4Public(sallaToken)) {
      const decoded = decodePasetoV4Public(sallaToken);
      if ('reason' in decoded) {
        // Log the payload length and hex previews so Railway shows the real shape and
        // we can tell whether to add another decoder (msgpack, length-prefixed, ...).
        d.log.warn(
          {
            tokenPrefix: sallaToken.slice(0, 10),
            tokenLen: sallaToken.length,
            reason: decoded.reason,
            payloadBytesLen: decoded.bytesLen,
            payloadHexHead: decoded.hexHead,
            payloadHexTail: decoded.hexTail,
          },
          'salla paseto token refused: unknown PASETO payload encoding',
        );
        return reply
          .status(400)
          .send({ error: 'Unknown PASETO payload encoding' });
      }
      // Log the payload KEYS (never values), which decoder matched, and the hex previews
      // so Railway shows the actual Salla shape and we can tighten the parser.
      d.log.warn(
        {
          payloadKeys: decoded.keys,
          coder: decoded.coder,
          tokenLen: sallaToken.length,
          payloadBytesLen: decoded.bytesLen,
          payloadHexHead: decoded.hexHead,
          payloadHexTail: decoded.hexTail,
        },
        'DEMO ONLY: accepted Salla PASETO v4 token WITHOUT signature verification — see TODO in src/api/session.ts',
      );
      const claims = readClaims(decoded.payload);
      if (!claims.merchantId) {
        d.log.warn(
          { payloadKeys: decoded.keys, coder: decoded.coder },
          'salla paseto token refused: payload does not include merchant_id',
        );
        return reply.status(400).send({ error: 'Salla token payload missing merchant_id' });
      }
      const store = await d.repo.getStoreByMerchant(claims.merchantId);
      if (!store || store.status !== 'active') {
        d.log.warn({ merchant: claims.merchantId }, 'dashboard login refused: app not installed on this store');
        return reply.status(403).send({ error: 'Install the app on your Salla store first' });
      }
      // user/info-style user_id may be absent in some PASETO payloads; fall back
      // to a stable placeholder so the session can still issue. Audits show "unknown".
      const userId = claims.userId ?? 'unknown';
      await d.repo.audit({
        storeId: store.id,
        actor: `salla:${userId}`,
        action: 'dashboard.login',
        result: 'ok',
      });
      return { session: d.signer.issue(claims.merchantId, userId), expiresIn: SESSION_TTL_SECONDS };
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
