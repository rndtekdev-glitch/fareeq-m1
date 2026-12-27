// Approved actions run once, after the rules are checked again. No network, no DB.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, buildServices } from '../src/app.js';
import { codManifest } from '../src/cod/manifest.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { InlineQueue, type JobData, type JobName } from '../src/queue/queue.js';
import { DEMO, fakeFetch, json, PHONE, silentLog, staffHeaders, testConfig } from './helpers.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-24T09:01:00Z') }); });
afterEach(() => { vi.useRealTimers(); });

async function setup() {
  const cfg = testConfig();
  const repo = new MemoryRepo();
  const outside = { reply: (): Response | Promise<Response> => json({ messages: [{ id: 'wamid.X' }] }) };
  const ff = fakeFetch([{ match: () => true, reply: () => outside.reply() }]);
  const queue = new InlineQueue();
  const svc = buildServices(cfg, repo, silentLog(), queue, { fetchFn: ff.fn, sleep: async () => {} });
  queue.setHandler(svc.handler);
  const app = await buildApp(cfg, repo, queue, silentLog(), svc);
  const store = await repo.upsertStore(DEMO);
  await svc.tokens.saveFromAuthorize(store.id, { access_token: 'A', refresh_token: 'R', expires: Math.floor(Date.now() / 1000) + 14 * 86400 });
  const post = (path: string, payload: object = {}) =>
    app.inject({ method: 'POST', url: `/app-api/v1${path}`, payload, headers: staffHeaders() });
  return {
    repo, svc, store, queue, outside, post,
    calls: () => ff.calls,
    ask: async (over: { tool?: string; input?: unknown; agentId?: string } = {}) => {
      await repo.createActionRequest({
        storeId: store.id, agentId: over.agentId ?? codManifest.id, tool: over.tool ?? 'whatsapp.send_text', risk: 'low', channel: 'dashboard', requestedBy: 'agent',
        inputEnc: svc.crypto.encrypt(JSON.stringify(over.input ?? { to: PHONE, text: 'hi' })),
      });
      return [...repo.approvals.keys()].at(-1)!;
    },
    approve: (id: string) => post(`/approvals/${id}/decide`, { decision: 'approved' }),
    status: (id: string) => repo.approvals.get(id)!.status,
    list: async () => (await app.inject({ method: 'GET', url: '/app-api/v1/staff-call-list', headers: staffHeaders() })).json().items,
    sweep: () => svc.handler('cod.sweep', {}),
  };
}

describe('Approved actions', () => {
  it('runs once when staff approve twice and the job is delivered again', async () => {
    const t = await setup();
    const id = await t.ask();
    const answers = await Promise.all([t.approve(id), t.approve(id)]);
    expect(answers.map((r) => r.statusCode).sort()).toEqual([200, 404]);
    await Promise.all([1, 2, 3].map(() => t.svc.handler('action.run', { storeId: t.store.id, actionRequestId: id })));
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await t.sweep();
    expect(t.calls()).toHaveLength(1);
    expect(t.calls()[0]!.body).toMatchObject({ to: PHONE, text: { body: 'hi' } });
    expect(t.status(id)).toBe('executed');
    expect(t.repo.actions).toMatchObject([{ actionRequestId: id, reason: 'approved', result: 'ok' }]);
    expect(await t.list()).toEqual([]);
  });

  it('never runs a request that is open, rejected, or from another store', async () => {
    const t = await setup();
    const open = await t.ask();
    const rejected = await t.ask();
    await t.post(`/approvals/${rejected}/decide`, { decision: 'rejected' });
    await t.svc.approved.run(t.store.id, open);
    await t.svc.approved.run(t.store.id, rejected);
    const other = await t.ask();
    await t.repo.decideApproval(t.store.id, other, 'approved', 'x');
    await t.svc.approved.run(t.store.id + 1, other);
    expect(t.calls()).toEqual([]);
  });

  it('runs a Salla action with the exact approved input', async () => {
    const t = await setup();
    const id = await t.ask({ tool: 'salla.order.add_tag', input: { order_id: '55', tag_name: 'COD-confirmed' } });
    await t.approve(id);
    expect(t.calls()).toMatchObject([{ url: expect.stringContaining('/orders/55/tags'), body: { tag_name: 'COD-confirmed' } }]);
  });
});

describe('Rules are checked again', () => {
  it('keeps the request open when staff approve during a stop', async () => {
    const t = await setup();
    const id = await t.ask();
    await t.repo.setKillSwitch('agent', codManifest.id, true, 'test', null);
    expect((await t.approve(id)).statusCode).toBe(409);
    expect(t.status(id)).toBe('pending');
    expect((await t.post(`/approvals/${id}/decide`, { decision: 'rejected' })).statusCode).toBe(200);
  });

  it('does not run when the kill switch turns on after the approval', async () => {
    const t = await setup();
    const id = await t.ask();
    await t.repo.decideApproval(t.store.id, id, 'approved', 'salla:77');
    await t.repo.setKillSwitch('global', null, true, 'test', null);
    await t.svc.approved.run(t.store.id, id);
    await t.repo.setKillSwitch('global', null, false, 'test', null);
    await t.svc.approved.run(t.store.id, id);
    expect(t.calls()).toEqual([]);
    expect(await t.list()).toMatchObject([{ id, source: 'failed_action', state: 'not_done', details: [{ label: 'to' }, { label: 'text', value: 'hi' }] }]);
    expect((await t.post(`/staff-call-list/approval/${id}/dismiss`)).statusCode).toBe(200);
    expect(await t.list()).toEqual([]);
  });

  it.each([
    ['a tool that does not exist', { tool: 'coupon.create' }, 'approval.run'],
    ['a tool this agent may not use', { tool: 'salla.order.set_status', input: { order_id: '1', status_id: '2' } }, 'gate'],
    ['a value this agent may not use', { tool: 'salla.order.add_tag', input: { order_id: '1', tag_name: 'refunded' } }, 'gate'],
    ['input that does not fit the tool', { input: { to: PHONE } }, 'approval.run'],
    ['an unknown agent', { agentId: 'nobody' }, 'gate'],
  ])('refuses %s, with an audit row', async (_name, over, where) => {
    const t = await setup();
    const id = await t.ask(over);
    expect((await t.approve(id)).statusCode).toBe(200);
    expect(t.calls()).toEqual([]);
    expect(t.status(id)).toBe('not_done');
    if (where === 'gate') expect(t.repo.actions).toMatchObject([{ decision: 'refuse', actionRequestId: id }]);
    else expect(t.repo.audits.filter((a) => a.action === 'approval.run')).toHaveLength(1);
  });

  it('counts toward the daily message limit of the shopper', async () => {
    const t = await setup();
    for (let i = 0; i < 4; i++) await t.approve(await t.ask());
    expect(t.calls()).toHaveLength(3);
    expect(t.repo.actions.at(-1)).toMatchObject({ reason: 'limit_reached' });
  });
});

describe('When something breaks', () => {
  it.each([
    ['Meta answers 500', () => json({}, 500), 'unclear'],
    ['the connection drops', () => Promise.reject(new TypeError('fetch failed')), 'unclear'],
    ['Meta says no', () => json({}, 400), 'not_done'],
  ])('%s: tries once and tells staff', async (_name, reply, state) => {
    const t = await setup();
    t.outside.reply = reply;
    const id = await t.ask();
    await t.approve(id);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await t.sweep();
    expect(t.calls()).toHaveLength(1);
    expect(await t.list()).toMatchObject([{ id, source: 'failed_action', state }]);
  });

  it('a crash in the middle is never repeated; after 10 minutes staff see it', async () => {
    const t = await setup();
    const id = await t.ask();
    t.repo.finishApprovedAction = async () => { throw new Error('db down'); };
    expect((await t.approve(id)).statusCode).toBe(200);
    expect(await t.list()).toEqual([]);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await t.sweep();
    expect(t.calls()).toHaveLength(1);
    expect(await t.list()).toMatchObject([{ id, state: 'unclear' }]);
  });

  it('a queue failure only delays the action', async () => {
    const t = await setup();
    const id = await t.ask();
    const send = t.queue.send.bind(t.queue);
    t.queue.send = async () => { throw new Error('queue down'); };
    expect((await t.approve(id)).statusCode).toBe(200);
    expect(t.calls()).toHaveLength(0);
    t.queue.send = (name: JobName, data: JobData) => send(name, data);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await t.sweep();
    expect(t.calls()).toHaveLength(1);
    expect(t.status(id)).toBe('executed');
  });

  it('does not run an approval that waited more than an hour', async () => {
    const t = await setup();
    const id = await t.ask();
    await t.repo.decideApproval(t.store.id, id, 'approved', 'salla:77');
    vi.setSystemTime(Date.now() + 61 * 60_000);
    await t.sweep();
    expect(t.calls()).toEqual([]);
    expect(t.status(id)).toBe('not_done');
    expect(t.repo.audits.at(-1)).toMatchObject({ action: 'approval.run', result: 'too_late' });
  });
});
