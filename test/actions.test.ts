// Every agent action must pass one gate: kill switch, rules, limits, audit. No network, no DB.
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { HUMAN_HANDOFF_AGENT_ID } from '../src/agents/handoff.js';
import { buildManifests, CART_AGENT_ID } from '../src/agents/manifests.js';
import { THANK_YOU_AGENT_ID } from '../src/agents/templates.js';
import { sendTextTool } from '../src/agent-tools/whatsapp.send_text.js';
import { buildApp, buildServices } from '../src/app.js';
import { codManifest } from '../src/cod/manifest.js';
import { decide } from '../src/core/policy.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { InlineQueue } from '../src/queue/queue.js';
import { DEMO, fakeFetch, json, metaSig, orderCreatedBody, PHONE, sallaSig, silentLog, staffHeaders, testConfig } from './helpers.js';

vi.mock('../src/lib/stt.js', () => ({ transcribeAudio: vi.fn(async () => 'hello') }));
vi.mock('../src/lib/intent.js', () => ({ parseIntent: vi.fn(async () => ({ intent: 'unknown', confidence: 0 })) }));

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-24T09:00:00Z') }); });
afterEach(() => { vi.useRealTimers(); });

const customer = { first_name: 'Sara', mobile: '500000001', mobile_code: '+966' };

async function setup(env: Record<string, string> = {}) {
  const cfg = testConfig({ COD_CONFIRMED_STATUS_SLUG: 'in_progress', ...env });
  const repo = new MemoryRepo();
  const down = { wa: false, salla: false };
  const ff = fakeFetch([
    { match: (u) => u.includes('/messages'), reply: () => (down.wa ? json({}, 400) : json({ messages: [{ id: 'wamid.X' }] })) },
    { match: (u) => u.includes('graph.meta.test'), reply: () => json({ url: 'https://media.test/voice' }) },
    { match: (u) => u.includes('media.test'), reply: () => new Response('ogg') },
    { match: (u) => u.includes('/orders/'), reply: () => (down.salla ? json({}, 400) : json({ success: true })) },
  ]);
  const queue = new InlineQueue();
  const svc = buildServices(cfg, repo, silentLog(), queue, { fetchFn: ff.fn, sleep: async () => {} });
  queue.setHandler(svc.handler);
  const app = await buildApp(cfg, repo, queue, silentLog(), svc);
  const store = await repo.upsertStore(DEMO);
  await svc.tokens.saveFromAuthorize(store.id, { access_token: 'A', refresh_token: 'R', expires: Math.floor(Date.now() / 1000) + 14 * 86400 });
  await repo.toggleStoreAgent(store.id, HUMAN_HANDOFF_AGENT_ID, true);
  await repo.setHandoffStaffPhoneEnc(store.id, svc.crypto.encrypt(PHONE));
  let n = 0;
  const meta = async (message: object) => {
    const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: `in-${++n}`, from: PHONE, ...message }] } }] }] });
    expect((await app.inject({ method: 'POST', url: '/webhooks/meta', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSig(raw) } })).statusCode).toBe(200);
  };
  const salla = async (event: string, data: object) => {
    const raw = JSON.stringify({ event, merchant: Number(DEMO), created_at: `t-${++n}`, data });
    expect((await app.inject({ method: 'POST', url: '/webhooks/salla', payload: raw, headers: { 'content-type': 'application/json', 'x-salla-signature': sallaSig(raw) } })).statusCode).toBe(200);
  };
  return {
    repo, svc, store, down, meta, salla,
    kill: (scope: 'global' | 'store' | 'agent', on = true, target: string | null = scope === 'store' ? String(store.id) : null) =>
      repo.setKillSwitch(scope, target, on, 'test', null),
    order: (id = 987654) => salla('order.created', { ...orderCreatedBody().data, id }),
    tap: (action: string, flowId = 1) => meta({ type: 'interactive', interactive: { button_reply: { id: `cod:${action}:${flowId}` } } }),
    post: (path: string, payload: object = {}) => app.inject({ method: 'POST', url: `/app-api/v1${path}`, headers: staffHeaders(), payload }),
    calls: () => ff.calls,
    outside: () => ff.calls.filter((c) => /\/messages|\/orders\//.test(c.url)),
  };
}

/** Makes every agent try everything it can do. */
async function everything(t: Awaited<ReturnType<typeof setup>>) {
  await t.order();
  await t.tap('confirm');
  await t.salla('order.status.updated', { id: 1, status: 'x', order: { id: 5, status: { slug: 'delivered' }, customer } });
  await t.salla('abandoned.cart', { id: 6, customer });
  await t.meta({ type: 'text', text: { body: 'hello' } });
  await t.meta({ type: 'audio', audio: { id: 'media-1' } });
  await t.meta({ type: 'text', text: { body: 'I want to talk to a human' } });
}

describe('Kill switch', () => {
  it.each(['global', 'store'] as const)('%s: nothing leaves the app, and every refusal is audited', async (scope) => {
    const t = await setup();
    await t.kill(scope);
    await everything(t);
    expect(t.calls()).toEqual([]);
    expect(t.repo.actions.length).toBeGreaterThanOrEqual(5);
    expect(t.repo.actions.every((a) => a.decision === 'refuse' && a.reason === 'killed')).toBe(true);
    // Cart recovery (r2-cart) is off by default now: abandoned.cart schedules an attempt
    // without hitting the gate. The kill switch is still rechecked at deliver time.
    expect(new Set(t.repo.actions.map((a) => a.agentId))).toEqual(
      new Set([codManifest.id, THANK_YOU_AGENT_ID, HUMAN_HANDOFF_AGENT_ID]),
    );
    expect(t.repo.handoffs.size).toBe(1); // staff still see that the customer asked for help
  });

  it('agent: stops only that agent', async () => {
    const t = await setup();
    await t.kill('agent', true, codManifest.id);
    await everything(t);
    const ran = new Set(t.repo.actions.filter((a) => a.decision === 'run').map((a) => a.agentId));
    // r2-cart no longer sends eagerly — abandoned.cart is scheduled, so no run-decision audit.
    expect(ran).toEqual(new Set([THANK_YOU_AGENT_ID, HUMAN_HANDOFF_AGENT_ID]));
  });

  it('stops staff messages with a clear answer, and leaves the call list order in place', async () => {
    const t = await setup();
    await t.order();
    await t.repo.transitionCodFlow(1, 'awaiting', 'unconfirmed');
    await t.kill('global');
    const before = t.outside().length;
    const res = await t.post('/staff-call-list/cod/1/resolve', { outcome: 'confirmed' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('stopped');
    expect(t.repo.flows.get(1)!.state).toBe('unconfirmed');
    expect(t.outside()).toHaveLength(before);
  });

  it('keeps an answer given during a stop, and tells Salla afterwards, once', async () => {
    const t = await setup();
    await t.order();
    await t.kill('global');
    await t.tap('confirm');
    expect(t.repo.flows.get(1)).toMatchObject({ state: 'confirmed' });
    const orders = () => t.outside().filter((c) => c.url.includes('/orders/'));
    vi.setSystemTime(new Date('2026-11-24T09:30:00Z'));
    const rows = t.repo.actions.length;
    await t.svc.handler('cod.sweep', {});
    expect(t.repo.actions).toHaveLength(rows); // waiting does not fill the audit log
    await t.kill('global', false);
    await t.svc.handler('cod.sweep', {});
    await t.svc.handler('cod.sweep', {});
    expect(orders().map((c) => c.body)).toEqual([{ tag_name: 'COD-confirmed' }, { slug: 'in_progress' }]);
  });

  it('a short stop does not cost the reminder; an unsent first message reaches staff', async () => {
    const t = await setup({ WA_COD_TEMPLATE_NAME: 'cod' });
    await t.order(1);
    await t.kill('global');
    await t.order(2);
    vi.setSystemTime(new Date('2026-11-24T11:01:00Z'));
    await t.svc.handler('cod.sweep', {});
    expect(t.repo.flows.get(1)!.state).toBe('awaiting');
    await t.kill('global', false);
    await t.svc.handler('cod.sweep', {});
    expect(t.repo.flows.get(1)!.state).toBe('reminded');
    expect(t.repo.flows.get(2)!.state).toBe('new');
    vi.setSystemTime(new Date('2026-11-24T15:01:00Z'));
    await t.svc.handler('cod.sweep', {});
    expect(t.repo.flows.get(2)!.state).toBe('unconfirmed');
  });
});

describe('Audit', () => {
  it('writes one row for every call that leaves the app', async () => {
    const t = await setup();
    await everything(t);
    const ok = t.repo.actions.filter((a) => a.result === 'ok');
    expect(t.repo.actions).toHaveLength(ok.length);
    expect(ok.filter((a) => a.tool !== 'voice.transcribe')).toHaveLength(t.outside().length);
    expect(ok.filter((a) => a.tool === 'voice.transcribe')).toHaveLength(1);
    expect(JSON.stringify(t.repo.actions)).not.toContain(PHONE);
  });

  it('marks failures, and records the person for staff actions', async () => {
    const t = await setup();
    t.down.wa = true;
    // A text inbound triggers the auto-reply through the action gate; r2-cart no longer
    // sends eagerly on abandoned.cart, so use this path to force a send failure.
    await t.meta({ type: 'text', text: { body: 'hello' } });
    expect(t.repo.actions).toMatchObject([{ decision: 'run', result: 'failed' }]);
    t.down.wa = false;
    await t.order();
    await t.repo.transitionCodFlow(1, 'awaiting', 'unconfirmed');
    await t.post('/staff-call-list/cod/1/resolve', { outcome: 'cancel_requested' });
    expect(t.repo.actions.at(-1)).toMatchObject({ actor: 'salla:77', tool: 'salla.order.add_tag', result: 'ok' });
  });

  it('sends nothing when the audit row cannot be written', async () => {
    const t = await setup();
    t.repo.beginAction = async () => { throw new Error('db down'); };
    await t.salla('abandoned.cart', { id: 6, customer });
    expect(t.outside()).toEqual([]);
  });

  it('does not send again when only the result could not be saved', async () => {
    const t = await setup();
    t.repo.finishAction = async () => { throw new Error('db down'); };
    await t.order();
    expect(t.outside()).toHaveLength(1);
    expect(t.repo.flows.get(1)!.state).toBe('awaiting');
  });

  it('has no way around the gate in the source code', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
    const direct = files.filter((f) =>
      /\b(wa|whatsapp|salla)\.(send\w+|addOrderTag|updateOrderStatus|forTools|forStore)\(/.test(readFileSync(`src/${f}`, 'utf8')));
    expect(direct.map((f) => f.replaceAll('\\', '/'))).toEqual([
      'core/actions.ts',
      'core/approvals.ts', // hands the clients to a tool inside actions.run()
    ]);
  });
});

describe('Limits and rules', () => {
  it('limits the messages we start per shopper, not the answers', async () => {
    const t = await setup({ COD_MESSAGES_PER_SHOPPER_PER_DAY: '2' });
    for (const id of [1, 2, 3]) await t.order(id);
    expect([1, 2, 3].map((id) => t.repo.flows.get(id)!.state)).toEqual(['awaiting', 'awaiting', 'new']);
    expect(t.repo.actions.at(-1)).toMatchObject({ decision: 'refuse', reason: 'limit_reached' });
    await t.tap('confirm', 1);
    expect(t.repo.actions.at(-1)).toMatchObject({ tool: 'whatsapp.send_text', result: 'ok' });
    vi.setSystemTime(new Date('2026-11-25T09:01:00Z'));
    await t.order(4);
    expect(t.repo.flows.get(4)!.state).toBe('awaiting');
  });

  it('stops an agent at its hourly limit', async () => {
    const t = await setup();
    const ctx = { storeId: t.store.id, agentId: CART_AGENT_ID };
    for (let i = 0; i < 200; i++) await t.svc.actions.sendText(ctx, PHONE, 'x');
    await expect(t.svc.actions.sendText(ctx, PHONE, 'x')).rejects.toMatchObject({ reason: 'limit_reached' });
  });

  it('refuses tags, tools and agents outside the rules', async () => {
    const t = await setup();
    const cod = { storeId: t.store.id, agentId: codManifest.id };
    await expect(t.svc.actions.addOrderTag(cod, '1', 'refunded')).rejects.toMatchObject({ reason: 'invalid_input' });
    await expect(t.svc.actions.markOrderConfirmed(cod, '1', 'canceled')).rejects.toMatchObject({ reason: 'invalid_input' });
    await expect(t.svc.actions.addOrderTag({ ...cod, agentId: CART_AGENT_ID }, '1', 'x')).rejects.toMatchObject({ reason: 'tool_not_allowed' });
    await expect(t.svc.actions.sendText({ ...cod, agentId: 'unknown' }, PHONE, 'x')).rejects.toMatchObject({ reason: 'tool_not_allowed' });
    expect(t.outside()).toEqual([]);
    expect(() => testConfig({ COD_CONFIRMED_STATUS_SLUG: 'canceled' })).toThrow();
  });

  it('uses the tag names from the settings', async () => {
    const t = await setup({ COD_CONFIRMED_TAG: 'my-tag' });
    await t.order();
    await t.tap('confirm');
    expect(t.outside().find((c) => c.url.includes('/tags'))!.body).toEqual({ tag_name: 'my-tag' });
  });

  it('puts a money action in the approval queue, encrypted, and does not run it', async () => {
    const t = await setup();
    const execute = vi.fn();
    const tool = { name: 'whatsapp.send_text', risk: 'low' as const, inputSchema: z.object({ amount: z.number() }), reversible: true, moneyRelated: true };
    await expect(t.svc.actions.run({ storeId: t.store.id, agentId: codManifest.id }, tool, { amount: 5 }, execute)).rejects.toMatchObject({ reason: 'needs_approval' });
    expect(execute).not.toHaveBeenCalled();
    const [request] = await t.repo.getPendingApprovals(t.store.id);
    expect(request).toMatchObject({ tool: 'whatsapp.send_text' });
    expect(JSON.stringify(request)).not.toContain('amount');
    expect(t.repo.actions.at(-1)).toMatchObject({ decision: 'approve', result: 'waiting_for_approval' });
  });

  it('a message suggested by an AI needs approval; the same message in our fixed flow does not', () => {
    const [manifest] = buildManifests({ confirmedTag: 'a', cancelRequestedTag: 'b', codMessagesPerShopperPerDay: 3 });
    const args = [manifest!, sendTextTool, { to: PHONE, text: 'x' }, { isKilled: false, status: 'active', grantedScopes: null }, { runsLastHour: 0, messagesToShopper: 0, shopperOptedOut: false }] as const;
    expect(decide(...args).decision).toBe('approve');
    expect(decide(...args, 'workflow').decision).toBe('run');
  });
});
