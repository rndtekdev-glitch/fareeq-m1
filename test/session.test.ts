// Dashboard login: Salla's page token is checked with Salla, then swapped for our own session.
import { describe, expect, it } from 'vitest';
import { SESSION_TTL_SECONDS, SessionSigner } from '../src/api/session.js';
import { buildApp, buildServices } from '../src/app.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { InlineQueue } from '../src/queue/queue.js';
import { DEMO, fakeFetch, json, KEY_A, KEY_B, silentLog, staffHeaders, testConfig } from './helpers.js';

const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString();
const accepted = (over: object = {}) =>
  json({ status: 200, success: true, data: { merchant_id: Number(DEMO), user_id: 987, exp: inOneHour(), ...over } });

async function setup(reply: () => Response | Promise<Response> = accepted, env: Record<string, string> = {}) {
  const cfg = testConfig(env);
  const repo = new MemoryRepo();
  const ff = fakeFetch([{ match: (u) => u.includes('/introspect'), reply }]);
  const queue = new InlineQueue();
  const http = { fetchFn: ff.fn, sleep: async () => {} };
  const svc = buildServices(cfg, repo, silentLog(), queue, http);
  const app = await buildApp(cfg, repo, queue, silentLog(), svc.crypto, svc.wa, svc.cod, http);
  const store = await repo.upsertStore(DEMO);
  const login = (payload: object = { token: 'em_tok_1' }) =>
    app.inject({ method: 'POST', url: '/app-api/v1/session', payload });
  const get = (authorization?: string) =>
    app.inject({ method: 'GET', url: '/app-api/v1/dashboard', headers: authorization ? { authorization } : {} });
  return { app, repo, store, ff, login, get };
}

describe('Login', () => {
  it('checks the token with Salla and returns a session that opens the dashboard', async () => {
    const t = await setup();
    const res = await t.login();
    expect(res.statusCode).toBe(200);
    expect(t.ff.calls).toHaveLength(1);
    expect(t.ff.calls[0]).toMatchObject({ method: 'POST', body: { token: 'em_tok_1' }, headers: { 's-source': 'app-1' } });
    expect((await t.get(`Bearer ${res.json().session}`)).statusCode).toBe(200);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:987', action: 'dashboard.login' });
  });

  it.each([
    ['Salla refuses the token', () => json({ status: 401, success: false, error: { message: 'x', code: 0 } }, 401), 401],
    ['Salla answers 200 with success false', () => json({ status: 401, success: false, error: {} }), 401],
    ['the token has expired', () => accepted({ exp: '2020-01-01T00:00:00Z' }), 401],
    ['the expiry is unreadable', () => accepted({ exp: 'soon' }), 401],
    ['the token belongs to another store', () => accepted({ merchant_id: 999 }), 403],
    ['Salla is down', () => json({}, 503), 502],
  ])('refuses when %s', async (_name, reply, status) => {
    const res = await (await setup(reply)).login();
    expect(res.statusCode).toBe(status);
    expect(res.json()).not.toHaveProperty('session');
  });

  it('refuses a missing token, a missing app ID, and an uninstalled store', async () => {
    expect((await (await setup()).login({})).statusCode).toBe(400);
    const noApp = await setup(accepted, { SALLA_APP_ID: '' });
    expect((await noApp.login()).statusCode).toBe(503);
    expect(noApp.ff.calls).toHaveLength(0);
    const gone = await setup();
    await gone.repo.setStoreStatus(gone.store.id, 'uninstalled');
    expect((await gone.login()).statusCode).toBe(403);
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
