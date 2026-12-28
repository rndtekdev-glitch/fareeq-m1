// Dashboard login: Salla's embedded page token is verified at Salla's OAuth2
// user-info endpoint (GET + Bearer), then swapped for our own session. The login
// route is exempt from the App API auth middleware (see src/app.ts), so the
// exchange is possible without a prior session.
import { randomBytes } from 'node:crypto';
import { encode as cborEncode } from 'cbor-x';
import { describe, expect, it } from 'vitest';
import { SESSION_TTL_SECONDS, SessionSigner } from '../src/api/session.js';
import { buildApp, buildServices } from '../src/app.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { InlineQueue } from '../src/queue/queue.js';
import { DEMO, fakeFetch, json, KEY_A, KEY_B, silentLog, staffHeaders, testConfig } from './helpers.js';

const inOneHourSec = () => Math.floor(Date.now() / 1000) + 3_600;

/**
 * Crafts a Salla-shaped PASETO v4 public token with a JSON payload the handler can decode.
 * The 64 "signature" bytes are random — the handler does NOT verify the signature (see the
 * TEMPORARY DEMO UNBLOCK notice in src/api/session.ts).
 */
function craftPasetoV4(payload: Record<string, unknown>, prefix: 'v4s.public.' | 'v4.public.' = 'v4s.public.'): string {
  const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const fakeSig = randomBytes(64);
  const combined = Buffer.concat([payloadBytes, fakeSig]);
  return prefix + combined.toString('base64url');
}

/** Same as craftPasetoV4 but the payload is CBOR-encoded, which is what Salla's v4s.public may use. */
function craftPasetoV4Cbor(payload: Record<string, unknown>, prefix: 'v4s.public.' | 'v4.public.' = 'v4s.public.'): string {
  const payloadBytes = Buffer.from(cborEncode(payload));
  const fakeSig = randomBytes(64);
  const combined = Buffer.concat([payloadBytes, fakeSig]);
  return prefix + combined.toString('base64url');
}

/**
 * Crafts a token with a JSON payload followed by `trailer` raw bytes — simulating
 * Salla's real layout: JSON + 64-byte Ed25519 signature + unpredictable zero padding.
 * Decodes only via the json-prefix-scan path, since neither json-full nor
 * json-stripped64 can match when the trailer length isn't exactly 64.
 */
function craftPasetoV4JsonWithTrailer(payload: Record<string, unknown>, trailer: Buffer): string {
  const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const combined = Buffer.concat([payloadBytes, trailer]);
  return 'v4s.public.' + combined.toString('base64url');
}

// Salla's oauth2/user/info returns `{data: {id: <user_id>, merchant: {id: <merchant_id>, ...}, ...}}`.
// `over` is deep-merged into `data` so a single test can tweak merchant.id, add exp, etc.
const acceptedData = (over: Record<string, unknown> = {}) => {
  const { merchant: merchantOver, ...rest } = over as { merchant?: Record<string, unknown> } & Record<string, unknown>;
  return {
    id: 987,
    merchant: { id: Number(DEMO), ...(merchantOver ?? {}) },
    ...rest,
  };
};
const accepted = (over: Record<string, unknown> = {}) => json({ data: acceptedData(over) });

async function setup(reply: () => Response | Promise<Response> = accepted, env: Record<string, string> = {}) {
  const cfg = testConfig(env);
  const repo = new MemoryRepo();
  const ff = fakeFetch([{ match: (u) => u.includes('user/info'), reply }]);
  const queue = new InlineQueue();
  const http = { fetchFn: ff.fn, sleep: async () => {} };
  const svc = buildServices(cfg, repo, silentLog(), queue, http);
  const app = await buildApp(cfg, repo, queue, silentLog(), svc, http);
  const store = await repo.upsertStore(DEMO);
  const login = (payload: object = { token: 'em_tok_1' }) =>
    app.inject({ method: 'POST', url: '/app-api/v1/session', payload });
  const loginHeader = (sallaToken: string) =>
    app.inject({
      method: 'POST',
      url: '/app-api/v1/session',
      payload: {},
      headers: { authorization: `Bearer ${sallaToken}` },
    });
  const get = (authorization?: string) =>
    app.inject({ method: 'GET', url: '/app-api/v1/dashboard', headers: authorization ? { authorization } : {} });
  return { app, repo, store, ff, login, loginHeader, get };
}

describe('Login', () => {
  it('checks the token with Salla (GET user/info, Bearer header, no body) and returns a session that opens the dashboard', async () => {
    const t = await setup();
    const res = await t.login();
    expect(res.statusCode).toBe(200);
    expect(t.ff.calls).toHaveLength(1);
    expect(t.ff.calls[0]).toMatchObject({
      method: 'GET',
      url: 'https://accounts.salla.test/oauth2/user/info',
    });
    expect(t.ff.calls[0]!.headers.authorization).toBe('Bearer em_tok_1');
    // No `s-source` header, and no body — user/info is a GET with only the Bearer header.
    expect(t.ff.calls[0]!.headers).not.toHaveProperty('s-source');
    expect(t.ff.calls[0]!.body).toBeUndefined();
    expect((await t.get(`Bearer ${res.json().session}`)).statusCode).toBe(200);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:987', action: 'dashboard.login' });
  });

  it('also accepts the Salla token via Authorization: Bearer on the login request', async () => {
    const t = await setup();
    const res = await t.loginHeader('em_tok_header');
    expect(res.statusCode).toBe(200);
    expect(t.ff.calls[0]!.headers.authorization).toBe('Bearer em_tok_header');
  });

  it.each([
    ['Salla refuses the token', () => json({ error: 'invalid_token' }, 401), 401],
    ['Salla answers 200 with success false', () => json({ success: false, data: {} }), 401],
    ['the token has expired (when exp is present)', () => accepted({ exp: Math.floor(Date.now() / 1000) - 60 }), 401],
    ['the expiry is unreadable (when exp is present)', () => accepted({ exp: 'soon' }), 401],
    ['the token belongs to another store', () => accepted({ merchant: { id: 999 } }), 403],
    ['the token was issued for another app (when app_id is present)', () => accepted({ app_id: 'different-app' }), 401],
    ['Salla is down', () => json({}, 503), 502],
  ])('refuses when %s', async (_name, reply, status) => {
    const res = await (await setup(reply)).login();
    expect(res.statusCode).toBe(status);
    expect(res.json()).not.toHaveProperty('session');
  });

  it('accepts a user/info response that omits exp (Salla user/info does not return one)', async () => {
    // Prove the common production case works: no exp, no app_id, just {data:{id, merchant:{id}}}.
    const t = await setup();
    const res = await t.login();
    expect(res.statusCode).toBe(200);
    // `accepted()` without overrides has no exp and no app_id — this is the real user/info shape.
    expect(res.json()).toHaveProperty('session');
  });

  it('still enforces app_id when Salla happens to include one', async () => {
    const wrong = await setup(() => accepted({ app_id: 'different-app', exp: inOneHourSec() }));
    expect((await wrong.login()).statusCode).toBe(401);
    const right = await setup(() => accepted({ app_id: 'app-1', exp: inOneHourSec() }));
    expect((await right.login()).statusCode).toBe(200);
  });

  it('refuses a malformed body/header with 400 (past auth), not 401, and does not call Salla', async () => {
    const t = await setup();
    const res = await t.login({});
    expect(res.statusCode).toBe(400);
    expect(t.ff.calls).toHaveLength(0);
  });

  it('refuses a missing app ID with 503 and never calls Salla', async () => {
    const noApp = await setup(accepted, { SALLA_APP_ID: '' });
    expect((await noApp.login()).statusCode).toBe(503);
    expect(noApp.ff.calls).toHaveLength(0);
  });

  it('refuses an uninstalled store with 403 and the install-first message', async () => {
    const gone = await setup();
    await gone.repo.setStoreStatus(gone.store.id, 'uninstalled');
    const res = await gone.login();
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'Install the app on your Salla store first' });
  });

  it('accepts a very long Salla JWT (above the old 4096-char clamp that was returning 400)', async () => {
    const t = await setup();
    const long = 'a'.repeat(6_000); // JWTs this long show up in the wild with extended scopes.
    const res = await t.login({ token: long });
    expect(res.statusCode).toBe(200);
    expect(t.ff.calls[0]!.headers.authorization).toBe(`Bearer ${long}`);
  });
});

// TEMPORARY DEMO PATH: PASETO v4 tokens are decoded locally WITHOUT signature verification
// because we don't yet know Salla's introspection endpoint for the v4s.public key prefix.
// See the TEMPORARY DEMO UNBLOCK notice in src/api/session.ts.
describe('Login (PASETO v4 demo path)', () => {
  it('decodes a v4s.public token locally, skips the Salla HTTP call, and issues a session for an installed store', async () => {
    const t = await setup();
    const token = craftPasetoV4({ data: { id: 42, merchant: { id: Number(DEMO), username: 'demo-shop' } } });
    const res = await t.loginHeader(token);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty('session');
    // The PASETO branch MUST NOT call Salla's user/info endpoint.
    expect(t.ff.calls).toHaveLength(0);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:42', action: 'dashboard.login' });
  });

  it('also accepts the v4.public. prefix and the flat merchant_id/user_id shape', async () => {
    const t = await setup();
    const token = craftPasetoV4({ merchant_id: Number(DEMO), user_id: 99 }, 'v4.public.');
    const res = await t.login({ token });
    expect(res.statusCode).toBe(200);
    expect(t.ff.calls).toHaveLength(0);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:99' });
  });

  it('decodes a CBOR-encoded PASETO payload (Salla v4s.public may use CBOR per PASERK v4s)', async () => {
    const t = await setup();
    const token = craftPasetoV4Cbor({ data: { merchant: { id: Number(DEMO) }, id: 7 } });
    const res = await t.loginHeader(token);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty('session');
    expect(t.ff.calls).toHaveLength(0);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:7', action: 'dashboard.login' });
  });

  it('reads a CBOR payload where `merchant` is a bare number instead of a `{id}` object', async () => {
    // readClaims now accepts data.merchant as a scalar in addition to {id: ...}.
    const t = await setup();
    const token = craftPasetoV4Cbor({ data: { merchant: Number(DEMO), id: 11 } });
    const res = await t.loginHeader(token);
    expect(res.statusCode).toBe(200);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:11' });
  });

  it('reads a CBOR payload where the only merchant hint is `sub` or `store_id`', async () => {
    const t = await setup();
    const viaSub = await t.loginHeader(craftPasetoV4Cbor({ sub: Number(DEMO), uid: 'u-1' }));
    expect(viaSub.statusCode).toBe(200);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:u-1' });
    const viaStoreId = await t.loginHeader(craftPasetoV4Cbor({ store_id: Number(DEMO), id: 22 }));
    expect(viaStoreId.statusCode).toBe(200);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:22' });
  });

  it('decodes JSON payload followed by a 64-byte signature AND trailing zero padding (Salla real layout)', async () => {
    // Trailer = 64 random "signature" bytes + 100 zero bytes. json-full fails (extra
    // chars after JSON), json-stripped64 fails (padding is still there), only
    // json-prefix-scan matches.
    const t = await setup();
    const trailer = Buffer.concat([randomBytes(64), Buffer.alloc(100, 0)]);
    const token = craftPasetoV4JsonWithTrailer(
      { data: { merchant: { id: Number(DEMO) }, id: 7 } },
      trailer,
    );
    const res = await t.loginHeader(token);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty('session');
    expect(t.ff.calls).toHaveLength(0);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:7', action: 'dashboard.login' });
  });

  it('decodes the specific Salla shape {"data":{"merchant":{"id":1588526893},"id":7}} + arbitrary binary trailer', async () => {
    // Use a merchant id other than DEMO so we also exercise the "wrong store → 403"
    // path for a prefix-scan payload. Trailer here is pure random bytes (not zero
    // padded) to confirm the walker stops at the top-level `}` regardless of what
    // follows.
    const t = await setup();
    const sallaMerchant = 1_588_526_893;
    const token = craftPasetoV4JsonWithTrailer(
      { data: { merchant: { id: sallaMerchant }, id: 7 } },
      randomBytes(200),
    );
    const notInstalled = await t.loginHeader(token);
    expect(notInstalled.statusCode).toBe(403);
    expect(notInstalled.json()).toMatchObject({ error: 'Install the app on your Salla store first' });

    // When that merchant IS installed, the same token should issue a session.
    await t.repo.upsertStore(String(sallaMerchant));
    const okRes = await t.loginHeader(token);
    expect(okRes.statusCode).toBe(200);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:7', action: 'dashboard.login' });
    expect(t.ff.calls).toHaveLength(0);
  });

  it('returns 403 "Install the app" when the merchant_id in the payload is for a store that has not installed the app', async () => {
    const t = await setup();
    const token = craftPasetoV4({ data: { merchant: { id: 999_000 }, id: 1 } });
    const res = await t.loginHeader(token);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'Install the app on your Salla store first' });
    expect(t.ff.calls).toHaveLength(0);
  });

  it('returns 400 when the PASETO payload has no merchant_id of any kind', async () => {
    const t = await setup();
    const token = craftPasetoV4({ data: { id: 1, something_else: true } });
    const res = await t.loginHeader(token);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'Salla token payload missing merchant_id' });
    expect(t.ff.calls).toHaveLength(0);
  });

  it('returns 400 when no decoder matches the PASETO payload (empty payload part, pure text bytes, or too many dot segments)', async () => {
    const t = await setup();
    // Payloads that no decoder in the chain (JSON full/stripped, CBOR full/stripped) accepts.
    // "not json at all just text" is UTF-8 printable text — not valid JSON, and the leading byte 0x6e
    // decodes under CBOR as a short text string, not a map, so asRecord filters it out.
    const noDecoderBytes = Buffer.from('not json at all just text').toString('base64url');
    for (const bad of [
      'v4s.public.', // empty payload part
      'v4s.public.' + noDecoderBytes + '.footer', // valid 4-part shape, payload matches no decoder
      'v4s.public.' + noDecoderBytes + '.f1.f2', // 5 dot-separated parts — outside the v4 public layout
    ]) {
      const res = await t.loginHeader(bad);
      expect(res.statusCode, `token: ${bad.slice(0, 48)}…`).toBe(400);
    }
    // None of these made it to the Salla user/info HTTP call.
    expect(t.ff.calls).toHaveLength(0);
  });

  it('does NOT shortcut non-PASETO tokens — they still go through the Salla user/info HTTP path', async () => {
    const t = await setup();
    const res = await t.login({ token: 'em_tok_1' }); // no v4(s).public. prefix
    expect(res.statusCode).toBe(200);
    expect(t.ff.calls).toHaveLength(1);
    expect(t.ff.calls[0]!.url).toBe('https://accounts.salla.test/oauth2/user/info');
  });

  it('issues a session that opens the dashboard on protected routes', async () => {
    const t = await setup();
    const token = craftPasetoV4({ data: { id: 42, merchant: { id: Number(DEMO) } } });
    const login = await t.loginHeader(token);
    const session = login.json().session as string;
    const dash = await t.get(`Bearer ${session}`);
    expect(dash.statusCode).toBe(200);
  });
});

describe('Session', () => {
  it('refuses no token, junk, the old demo token, a changed session and another key', async () => {
    const t = await setup();
    const good = new SessionSigner(KEY_A).issue(DEMO, '1');
    const [, signature] = good.split('.');
    const forged = Buffer.from(JSON.stringify({ merchantId: DEMO, userId: '2', exp: 9_999_999_999 })).toString('base64url');
    const bad = [undefined, 'Bearer junk', 'Bearer demo-token', `Bearer ${forged}.${signature}`, `Bearer ${good}.x`,
      `Bearer ${new SessionSigner(KEY_B).issue(DEMO, '1')}`, `Bearer ${new SessionSigner(KEY_A).issue('999', '1')}`];
    for (const header of bad) expect((await t.get(header)).statusCode).toBe(401);
    expect((await t.get(`Bearer ${good}`)).statusCode).toBe(200);
  });

  it('refuses a raw Salla URL token on protected routes (401 — must be exchanged first)', async () => {
    const t = await setup();
    // Even a Salla token that WOULD be accepted by /session must not open the dashboard
    // on its own: /dashboard requires the signed server session issued by the exchange.
    const res = await t.get('Bearer em_tok_1');
    expect(res.statusCode).toBe(401);
  });

  it('ends after one hour, and at once when the app is uninstalled', async () => {
    const signer = new SessionSigner(KEY_A);
    const session = signer.issue(DEMO, '1', 0);
    expect(signer.verify(session, SESSION_TTL_SECONDS * 1000 - 1)).toMatchObject({ userId: '1' });
    expect(signer.verify(session, SESSION_TTL_SECONDS * 1000)).toBeNull();
    const t = await setup();
    await t.repo.setStoreStatus(t.store.id, 'uninstalled');
    expect((await t.get(staffHeaders().authorization)).statusCode).toBe(403);
  });

  it('protects every App API route except login', async () => {
    const { app } = await setup();
    for (const [method, path] of [['GET', 'agents'], ['PATCH', 'agents/x'], ['GET', 'handoffs'], ['GET', 'handoffs/1'],
      ['POST', 'handoffs/1/claim'], ['POST', 'handoffs/1/replies'], ['POST', 'handoffs/1/resolve'], ['GET', 'approvals'],
      ['POST', 'approvals/1/decide'], ['GET', 'staff-call-list'],
      ['POST', 'staff-call-list/cod/1/resolve'], ['POST', 'staff-call-list/approval/1/dismiss'], ['GET', 'dashboard']] as const) {
      const res = await app.inject({ method, url: `/app-api/v1/${path}`, ...(method === 'GET' ? {} : { payload: {} }) });
      expect(res.statusCode, `${method} ${path}`).toBe(401);
    }
  });
});

describe('Pages', () => {
  it('sends no CORS headers to other sites', async () => {
    const { app } = await setup();
    const origin = 'https://evil.example';
    const get = await app.inject({ method: 'GET', url: '/app-api/v1/dashboard', headers: { origin, ...staffHeaders() } });
    const preflight = await app.inject({ method: 'OPTIONS', url: '/app-api/v1/dashboard', headers: { origin, 'access-control-request-method': 'GET' } });
    for (const res of [get, preflight]) expect(res.headers).not.toHaveProperty('access-control-allow-origin');
  });

  it('loads the login script before the dashboard, and keeps the token out of referrers', async () => {
    const { app } = await setup();
    for (const url of ['/?token=abc', '/inbox']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      const first = res.body.search(/<script/);
      expect(res.body.slice(first)).toMatch(/^<script src="\/ui\/salla-embedded-sdk\.js"><\/script><script src="\/ui\/session\.js">/);
    }
    const sdk = await app.inject({ method: 'GET', url: '/ui/salla-embedded-sdk.js' });
    expect(sdk.statusCode).toBe(200);
    expect(sdk.body).not.toContain('process.env');
  });
});
