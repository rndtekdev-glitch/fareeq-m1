// Live dashboard data and its buttons. No network, no DB.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUMAN_HANDOFF_AGENT_ID } from '../src/agents/handoff.js';
import { buildApp, buildServices } from '../src/app.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { InlineQueue } from '../src/queue/queue.js';
import { DEMO, fakeFetch, json, metaSig, orderCreatedBody, PHONE, silentLog, staffHeaders, testConfig } from './helpers.js';

afterEach(() => { vi.useRealTimers(); });

async function setup() {
  const cfg = testConfig({ COD_CONFIRMED_STATUS_SLUG: 'in_progress' });
  const repo = new MemoryRepo();
  const down = { salla: false };
  const ff = fakeFetch([
    { match: (u) => u.includes('graph.meta.test'), reply: () => json({ messages: [{ id: 'wamid.X' }] }) },
    { match: (u) => u.includes('/orders/'), reply: () => (down.salla ? json({}, 400) : json({ success: true })) },
  ]);
  const queue = new InlineQueue();
  const svc = buildServices(cfg, repo, silentLog(), queue, { fetchFn: ff.fn, sleep: async () => {} });
  queue.setHandler(svc.handler);
  const app = await buildApp(cfg, repo, queue, silentLog(), svc.crypto, svc.wa, svc.cod);
  const store = await repo.upsertStore(DEMO);
  await svc.tokens.saveFromAuthorize(store.id, { access_token: 'A', refresh_token: 'R', expires: Math.floor(Date.now() / 1000) + 14 * 86400 });
  const post = (path: string, payload: object = {}, user = '77') =>
    app.inject({ method: 'POST', url: `/app-api/v1${path}`, payload, headers: staffHeaders(user) });
  const dashboard = async () =>
    (await app.inject({ method: 'GET', url: '/app-api/v1/dashboard', headers: staffHeaders() })).json();
  return {
    app, repo, svc, store, down, post, dashboard,
    orders: () => ff.calls.filter((c) => c.url.includes('/orders/')).map((c) => c.body),
    whatsapps: () => ff.calls.filter((c) => c.url.includes('/messages')).length,
    /** A COD order that stayed silent and reached the call list. */
    silentOrder: async () => {
      await svc.cod.onOrderCreated(store.id, orderCreatedBody().data);
      await repo.transitionCodFlow(1, 'awaiting', 'unconfirmed');
    },
    request: (inputEnc: string) =>
      repo.createActionRequest({ storeId: store.id, agentId: 'r2', tool: 'coupon.create', risk: 'high', channel: 'whatsapp', requestedBy: 'agent', inputEnc }),
  };
}

describe('Live data', () => {
  it('returns readable open items in one call, with no encrypted values', async () => {
    const t = await setup();
    await t.silentOrder();
    await t.request(t.svc.crypto.encrypt(JSON.stringify({ code: 'SAVE10', percent: 10 })));
    await t.repo.toggleStoreAgent(t.store.id, HUMAN_HANDOFF_AGENT_ID, true);
    const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: 'm1', from: PHONE, type: 'text', text: { body: 'human' } }] } }] }] });
    await t.app.inject({ method: 'POST', url: '/webhooks/meta', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSig(raw) } });

    const data = await t.dashboard();
    expect(data.agents).toHaveLength(5);
    expect(data.approvals).toMatchObject([{ title: 'coupon.create', details: [{ label: 'code', value: 'SAVE10' }, { label: 'percent', value: '10' }] }]);
    expect(data.staffCallList).toMatchObject([{ id: '1', order_id: '987654', name: 'Sara', phone: PHONE, amount: '175.47', currency: 'SAR' }]);
    expect(data.handoffs).toMatchObject([{ status: 'pending', customerPhone: PHONE, claimedByMe: false }]);
    expect(JSON.stringify(data)).not.toMatch(/_enc|phoneHash/);

    const id = data.handoffs[0].id;
    expect((await t.post(`/handoffs/${id}/claim`)).statusCode).toBe(200);
    expect((await t.dashboard()).handoffs).toMatchObject([{ status: 'assigned', claimedByMe: true }]);
    expect((await t.post(`/handoffs/${id}/resolve`, {}, '88')).statusCode).toBe(409); // someone else's
    expect((await t.post(`/handoffs/${id}/resolve`)).statusCode).toBe(200);
    expect((await t.dashboard()).handoffs).toEqual([]);
  });

  it('does not show unreadable approval input from old versions', async () => {
    const t = await setup();
    await t.request('{"phone":"966500000001"}');
    expect((await t.dashboard()).approvals).toMatchObject([{ details: null }]);
  });
});

describe('Call list buttons', () => {
  it('saves "confirmed" once: Salla tag and status, audit, no WhatsApp message', async () => {
    const t = await setup();
    await t.silentOrder();
    const messages = t.whatsapps();
    const results = await Promise.all([1, 2].map(() => t.post('/staff-call-list/cod/1/resolve', { outcome: 'confirmed' })));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(t.orders()).toEqual([{ tag_name: 'COD-confirmed' }, { slug: 'in_progress' }]);
    expect(t.whatsapps()).toBe(messages);
    expect((await t.dashboard()).staffCallList).toEqual([]);
    expect(t.repo.audits.at(-1)).toMatchObject({ actor: 'salla:77', action: 'cod.staff_confirmed', result: 'ok' });
  });

  it('"wants to cancel" only tags the order', async () => {
    const t = await setup();
    await t.silentOrder();
    expect((await t.post('/staff-call-list/cod/1/resolve', { outcome: 'cancel_requested' })).statusCode).toBe(200);
    expect(t.orders()).toEqual([{ tag_name: 'COD-cancel-requested' }]);
  });

  it('keeps the order on the list when Salla fails, so staff can try again', async () => {
    const t = await setup();
    await t.silentOrder();
    t.down.salla = true;
    expect((await t.post('/staff-call-list/cod/1/resolve', { outcome: 'confirmed' })).statusCode).toBe(502);
    expect((await t.dashboard()).staffCallList).toHaveLength(1);
    t.down.salla = false;
    expect((await t.post('/staff-call-list/cod/1/resolve', { outcome: 'confirmed' })).statusCode).toBe(200);
    expect((await t.dashboard()).staffCallList).toEqual([]);
  });

  it('refuses other stores, orders not on the list, and bad input', async () => {
    const t = await setup();
    const other = await t.repo.upsertStore('999');
    await t.svc.cod.onOrderCreated(other.id, orderCreatedBody().data);
    await t.repo.transitionCodFlow(1, 'awaiting', 'unconfirmed');
    await t.svc.cod.onOrderCreated(t.store.id, orderCreatedBody().data); // still waiting for the shopper
    for (const id of [1, 2, 99]) {
      expect((await t.post(`/staff-call-list/cod/${id}/resolve`, { outcome: 'confirmed' })).statusCode).toBe(409);
    }
    expect((await t.post('/staff-call-list/cod/x/resolve', { outcome: 'confirmed' })).statusCode).toBe(400);
    expect((await t.post('/staff-call-list/cod/1/resolve', { outcome: 'refund' })).statusCode).toBe(400);
    expect(t.orders()).toEqual([]);
  });
});

describe('Approval buttons', () => {
  it('approves and rejects once, and refuses a malformed ID', async () => {
    const t = await setup();
    for (const decision of ['approved', 'rejected']) {
      await t.request(t.svc.crypto.encrypt('{}'));
      const [{ id }] = (await t.dashboard()).approvals;
      expect((await t.post(`/approvals/${id}/decide`, { decision })).statusCode).toBe(200);
      expect((await t.post(`/approvals/${id}/decide`, { decision })).statusCode).toBe(404);
      expect((await t.dashboard()).approvals).toEqual([]);
    }
    expect((await t.post('/approvals/1/decide', { decision: 'approved' })).statusCode).toBe(400);
  });

  it('moves an expired request to the call list, where it can only be dismissed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t = await setup();
    await t.request(t.svc.crypto.encrypt('{}'));
    const [{ id }] = (await t.dashboard()).approvals;
    expect((await t.post(`/staff-call-list/approval/${id}/dismiss`)).statusCode).toBe(409); // still open
    vi.setSystemTime(Date.now() + 25 * 3600 * 1000);
    expect(await t.dashboard()).toMatchObject({ approvals: [], staffCallList: [{ id, source: 'expired_approval' }] });
    expect((await t.post(`/approvals/${id}/decide`, { decision: 'approved' })).statusCode).toBe(404);
    expect((await t.post(`/staff-call-list/approval/${id}/dismiss`)).statusCode).toBe(200);
    expect((await t.dashboard()).staffCallList).toEqual([]);
  });
});
