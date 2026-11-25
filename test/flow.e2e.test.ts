// End-to-end M1 flow with fakes: webhook in -> WhatsApp buttons -> tap -> Salla tag. No network, no DB.
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { buildApp, buildServices } from '../src/app.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { InlineQueue } from '../src/queue/queue.js';
import { DEMO, fakeFetch, json, metaSig, orderCreatedBody, PHONE, sallaSig, silentLog, testConfig } from './helpers.js';

async function setup(cfgOver: Record<string, string> = {}, logOverride?: ReturnType<typeof silentLog>) {
  const cfg = testConfig(cfgOver);
  const repo = new MemoryRepo();
  const ff = fakeFetch([
    { match: (u) => u.includes('graph.meta.test'), reply: () => json({ messages: [{ id: 'wamid.X' }] }) },
    { match: (u) => u.includes('/orders/') , reply: () => json({ status: 200, success: true }) },
  ]);
  const log = logOverride ?? silentLog();
  const svc = buildServices(cfg, repo, log, { fetchFn: ff.fn, sleep: async () => {} });
  const queue = new InlineQueue(svc.handler);
  const app = await buildApp(cfg, repo, queue, log, svc.crypto);
  const postSalla = (body: unknown, sig?: string) => {
    const raw = JSON.stringify(body);
    return app.inject({ method: 'POST', url: '/webhooks/salla', payload: raw, headers: { 'content-type': 'application/json', 'x-salla-signature': sig ?? sallaSig(raw), 'x-salla-security-strategy': 'Signature' } });
  };
  const postMeta = (body: unknown) => {
    const raw = JSON.stringify(body);
    return app.inject({ method: 'POST', url: '/webhooks/meta', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSig(raw) } });
  };
  const authorize = () => postSalla({ event: 'app.store.authorize', merchant: Number(DEMO), created_at: '2026-11-24 11:00:00', data: { access_token: 'ACC', refresh_token: 'REF', expires: Math.floor(Date.now() / 1000) + 14 * 86400 } });
  const tap = (buttonId: string, msgId = 'wamid.in1', from = PHONE) => postMeta({ entry: [{ changes: [{ value: { messages: [{ id: msgId, from, type: 'interactive', interactive: { button_reply: { id: buttonId } } }] } }] }] });
  return { app, repo, ff, postSalla, postMeta, authorize, tap };
}

describe('M1 demo flow', () => {
  it('COD order -> WhatsApp buttons -> Confirm -> Salla tag; duplicates are ignored', async () => {
    const t = await setup();
    expect((await t.authorize()).statusCode).toBe(200);
    const order = orderCreatedBody();
    expect((await t.postSalla(order)).statusCode).toBe(200);
    expect((await t.postSalla(order)).json()).toMatchObject({ duplicate: true }); // Salla retry

    const sends = t.ff.calls.filter((c) => c.url.includes('/messages'));
    expect(sends).toHaveLength(1);
    expect(sends[0]!.body.to).toBe(PHONE);
    const flowId = Number(sends[0]!.body.interactive.action.buttons[0].reply.id.split(':')[2]);
    expect(t.repo.flows.get(flowId)!.state).toBe('awaiting');

    expect((await t.tap(`cod:confirm:${flowId}`)).statusCode).toBe(200);
    expect((await t.tap(`cod:confirm:${flowId}`, 'wamid.in2')).statusCode).toBe(200); // double tap
    const tagCalls = t.ff.calls.filter((c) => c.url.endsWith(`/orders/987654/tags`));
    expect(tagCalls).toHaveLength(1);
    expect(tagCalls[0]!.body).toEqual({ tag_name: 'COD-confirmed' });
    expect(tagCalls[0]!.headers.authorization).toBe('Bearer ACC');
    expect(t.repo.flows.get(flowId)!.state).toBe('confirmed');
    expect(t.ff.calls.filter((c) => c.url.includes('/status'))).toHaveLength(0); // no status slug configured
  });

  it('Cancel never cancels the order: it only tags "cancel requested"', async () => {
    const t = await setup();
    await t.authorize();
    await t.postSalla(orderCreatedBody());
    const flowId = [...t.repo.flows.keys()][0]!;
    await t.tap(`cod:cancel:${flowId}`);
    const orderCalls = t.ff.calls.filter((c) => c.url.includes('/orders/'));
    expect(orderCalls).toHaveLength(1);
    expect(orderCalls[0]!.body).toEqual({ tag_name: 'COD-cancel-requested' });
    expect(t.repo.flows.get(flowId)!.state).toBe('cancel_requested');
  });

  it('moves the order status too when COD_CONFIRMED_STATUS_SLUG is set', async () => {
    const t = await setup({ COD_CONFIRMED_STATUS_SLUG: 'in_progress' });
    await t.authorize();
    await t.postSalla(orderCreatedBody());
    const flowId = [...t.repo.flows.keys()][0]!;
    await t.tap(`cod:confirm:${flowId}`);
    const status = t.ff.calls.find((c) => c.url.endsWith('/orders/987654/status'));
    expect(status?.body).toEqual({ slug: 'in_progress' });
  });

  it('rejects bad signatures with 401 and stores nothing', async () => {
    const t = await setup();
    const res = await t.postSalla(orderCreatedBody(), 'deadbeef');
    expect(res.statusCode).toBe(401);
    expect(t.repo.events.size).toBe(0);
  });

  it('ignores any store that is not DEMO_STORE_ID (200, nothing stored, nothing sent)', async () => {
    const t = await setup();
    const res = await t.postSalla({ ...orderCreatedBody(), merchant: 999 });
    expect(res.json()).toMatchObject({ ignored: true });
    expect(t.repo.events.size).toBe(0);
    expect(t.ff.calls).toHaveLength(0);
  });

  it('skips non-COD orders and phones not on the allowlist', async () => {
    const t = await setup();
    await t.authorize();
    await t.postSalla(orderCreatedBody({ payment_method: 'mada' }));
    expect(t.repo.flows.size).toBe(0);
    await t.postSalla(orderCreatedBody({ id: 111, customer: { mobile: '599999999', mobile_code: '+966' } }));
    const f = [...t.repo.flows.values()][0]!;
    expect(f.state).toBe('skipped');
    expect(t.ff.calls.filter((c) => c.url.includes('/messages'))).toHaveLength(0);
    expect(t.repo.audits.some((a) => a.result === 'blocked_by_allowlist')).toBe(true);
  });

  it('ignores a button tap from a different phone (forged id)', async () => {
    const t = await setup({ WA_TEST_RECIPIENT_ALLOWLIST: `${PHONE},966511111111` });
    await t.authorize();
    await t.postSalla(orderCreatedBody());
    const flowId = [...t.repo.flows.keys()][0]!;
    await t.tap(`cod:confirm:${flowId}`, 'wamid.zz', '966511111111');
    expect(t.repo.flows.get(flowId)!.state).toBe('awaiting');
    expect(t.ff.calls.filter((c) => c.url.includes('/orders/'))).toHaveLength(0);
  });

  it('answers the Meta verification handshake only with the right token', async () => {
    const t = await setup();
    const ok = await t.app.inject({ method: 'GET', url: '/webhooks/meta?hub.mode=subscribe&hub.verify_token=verifyme&hub.challenge=42' });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('42');
    const bad = await t.app.inject({ method: 'GET', url: '/webhooks/meta?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42' });
    expect(bad.statusCode).toBe(403);
  });

  it('stores webhook payloads encrypted (no phone in clear text)', async () => {
    const t = await setup();
    await t.authorize();
    await t.postSalla(orderCreatedBody());
    for (const e of t.repo.events.values()) expect(e.payloadEnc).not.toContain('500000001');
    for (const f of t.repo.flows.values()) expect(f.phoneEnc).not.toContain('500000001');
  });
});

describe('M1 live check: tokens saved', () => {
  it('logs "tokens saved" with event + merchant only (no token values) after app.store.authorize', async () => {
    const lines: string[] = [];
    const log = pino({ level: 'info', base: undefined }, { write: (l: string) => { lines.push(l); } });
    const t = await setup({}, log);
    expect((await t.authorize()).statusCode).toBe(200);
    const saved = lines.map((l) => JSON.parse(l)).find((o) => o.msg === 'tokens saved');
    expect(saved).toMatchObject({ event: 'app.store.authorize', merchant: DEMO });
    expect(lines.join('')).not.toContain('ACC');
    expect(lines.join('')).not.toContain('REF');
  });
});
