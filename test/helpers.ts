import { createHmac, randomBytes } from 'node:crypto';
import { SessionSigner } from '../src/api/session.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';

export const KEY_A = randomBytes(32).toString('base64');
export const KEY_B = randomBytes(32).toString('base64');
export const DEMO = '1234567';
export const PHONE = '966500000001';

export function testEnv(over: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    APP_MODE: 'test', DEMO_STORE_ID: DEMO, WA_TEST_RECIPIENT_ALLOWLIST: PHONE,
    DATABASE_URL: 'postgres://unused', FIELD_ENCRYPTION_KEY: KEY_A, PHONE_HASH_KEY: KEY_B,
    SALLA_CLIENT_ID: 'cid', SALLA_CLIENT_SECRET: 'csecret', SALLA_WEBHOOK_SECRET: 'whsecret', SALLA_APP_ID: 'app-1', SALLA_INTROSPECT_URL: 'https://accounts.salla.test/oauth2/token/info',
    SALLA_API_BASE: 'https://api.salla.test/admin/v2', SALLA_OAUTH_TOKEN_URL: 'https://accounts.salla.test/oauth2/token',
    META_GRAPH_BASE: 'https://graph.meta.test/v23.0', META_APP_SECRET: 'appsecret', META_WEBHOOK_VERIFY_TOKEN: 'verifyme',
    WA_PHONE_NUMBER_ID: '111', WA_ACCESS_TOKEN: 'watoken', ...over,
  };
}
export const testConfig = (over: Record<string, string> = {}) => loadConfig(testEnv(over));
/** A signed-in staff member of the demo store. */
export const staffHeaders = (userId = '77') => ({
  authorization: `Bearer ${new SessionSigner(KEY_A).issue(DEMO, userId)}`,
});
export const silentLog = () => createLogger('silent');

export const sallaSig = (raw: string, secret = 'whsecret') => createHmac('sha256', secret).update(raw).digest('hex');
export const metaSig = (raw: string, secret = 'appsecret') => 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');

/** Fake fetch: records calls and answers from a list of route handlers. */
export function fakeFetch(routes: Array<{ match: (url: string, init: RequestInit) => boolean; reply: (url: string, init: RequestInit) => Response | Promise<Response> }>) {
  const calls: Array<{ url: string; method: string; body: any; headers: any }> = [];
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = String(input);
    let body: any = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* keep string */ } }
    if (body instanceof URLSearchParams) body = Object.fromEntries(body);
    calls.push({ url, method: init.method ?? 'GET', body, headers: init.headers });
    const r = routes.find((x) => x.match(url, init));
    if (!r) return new Response(JSON.stringify({ error: 'no route' }), { status: 404 });
    return r.reply(url, init);
  }) as typeof fetch;
  return { fn, calls };
}
export const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

export function orderCreatedBody(over: Record<string, any> = {}) {
  return {
    event: 'order.created', merchant: Number(DEMO), created_at: '2026-11-24 12:00:00',
    data: {
      id: 987654, reference_id: 'R-1001', payment_method: 'cod',
      amounts: { total: { amount: 175.47, currency: 'SAR' } },
      customer: { first_name: 'Sara', mobile: '500000001', mobile_code: '+966' },
      ...over,
    },
  };
}
