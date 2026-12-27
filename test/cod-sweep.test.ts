// COD reminder and timeout with a fake clock. No network, no DB.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, buildServices } from '../src/app.js';
import { HUMAN_HANDOFF_AGENT_ID } from '../src/agents/handoff.js';
import { codManifest } from '../src/cod/manifest.js';
import { isQuietHour } from '../src/cod/sweep.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { InlineQueue } from '../src/queue/queue.js';
import { DEMO, fakeFetch, json, metaSig, orderCreatedBody, PHONE, silentLog, staffHeaders, testConfig } from './helpers.js';

const NOON = '2026-11-24T09:00:00Z'; // 12:00 in Riyadh
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOON) }); });
afterEach(() => { vi.useRealTimers(); });

async function setup(env: Record<string, string> = {}) {
  const cfg = testConfig(env);
  const repo = new MemoryRepo();
  const down = { wa: false };
  const ff = fakeFetch([
    { match: (u) => u.includes('graph.meta.test'), reply: () => (down.wa ? json({}, 400) : json({ messages: [{ id: 'wamid.X' }] })) },
    { match: (u) => u.includes('/orders/'), reply: () => json({ success: true }) },
  ]);
  const queue = new InlineQueue();
  const svc = buildServices(cfg, repo, silentLog(), queue, { fetchFn: ff.fn, sleep: async () => {} });
  queue.setHandler(svc.handler);
  const app = await buildApp(cfg, repo, queue, silentLog(), svc.crypto, svc.wa, svc.cod);
  const store = await repo.upsertStore(DEMO);
  await svc.tokens.saveFromAuthorize(store.id, { access_token: 'A', refresh_token: 'R', expires: Math.floor(Date.now() / 1000) + 14 * 86400 });
  let n = 0;
  const meta = async (message: object) => {
    const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: `in-${++n}`, from: PHONE, ...message }] } }] }] });
    expect((await app.inject({ method: 'POST', url: '/webhooks/meta', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSig(raw) } })).statusCode).toBe(200);
  };
  return {
    repo, svc, down, store,
    say: (body: string) => meta({ type: 'text', text: { body } }),
    tap: (action: string) => meta({ type: 'interactive', interactive: { button_reply: { id: `cod:${action}:1` } } }),
    order: () => svc.cod.onOrderCreated(store.id, orderCreatedBody().data),
    /** Moves the clock, then runs the job the way the worker does. */
    after: async (minutes: number) => {
      vi.setSystemTime(Date.now() + minutes * 60_000);
      await svc.handler('cod.sweep', {});
    },
    flow: () => repo.flows.get(1)!,
    reminders: () => ff.calls.filter((c) => String(c.body?.interactive?.body?.text).startsWith('تذكير')),
    buttons: () => ff.calls.filter((c) => c.body?.type === 'interactive' || c.body?.type === 'template'),
    audits: (action: string) => repo.audits.filter((a) => a.action === action).map((a) => a.result),
    callList: async () =>
      (await app.inject({ method: 'GET', url: '/app-api/v1/staff-call-list', headers: staffHeaders() })).json().items,
  };
}

describe('COD reminder and timeout', () => {
  it('reminds once, then puts the silent order on the staff call list', async () => {
    const t = await setup();
    await t.say('hi');
    await t.order();
    await t.after(119);
    expect(t.reminders()).toHaveLength(0);
    await t.after(1);
    await t.after(1);
    expect(t.reminders()).toHaveLength(1);
    expect(t.reminders()[0]!.body.interactive.action.buttons[0].reply.id).toBe('cod:confirm:1');
    expect(t.flow().state).toBe('reminded');
    await t.after(238);
    expect(await t.callList()).toEqual([]);
    await t.after(1);
    expect(t.flow().state).toBe('unconfirmed');
    expect(await t.callList()).toMatchObject([{ order_id: '987654', title: 'R-1001', source: 'cod_flow' }]);
    await t.after(600);
    expect(t.reminders()).toHaveLength(1);
    expect(t.audits('cod.timeout')).toEqual(['no_answer']);
  });

  it.each(['confirm', 'cancel'])('stops after "%s", and a late answer clears the call list', async (action) => {
    const answered = await setup();
    await answered.say('hi');
    await answered.order();
    await answered.tap(action);
    await answered.after(600);
    expect(answered.reminders()).toHaveLength(0);
    expect(await answered.callList()).toEqual([]);

    vi.setSystemTime(new Date(NOON));
    const late = await setup();
    await late.say('hi');
    await late.order();
    await late.after(120);
    await late.after(240);
    expect(await late.callList()).toHaveLength(1);
    await late.tap(action);
    expect(await late.callList()).toEqual([]);
  });

  it('keeps a tap that lands while the reminder job moves the order', async () => {
    const t = await setup();
    await t.order();
    const original = t.repo.transitionCodFlow.bind(t.repo);
    vi.spyOn(t.repo, 'transitionCodFlow').mockImplementationOnce(async (id, from) => {
      await original(id, from, 'reminded');
      return false;
    });
    await t.tap('confirm');
    expect(t.flow()).toMatchObject({ state: 'confirmed', sallaSynced: true });
  });

  it('waits for the morning during quiet hours', async () => {
    expect(['18:59', '19:00', '05:59', '06:00'].map((time) => isQuietHour(new Date(`2026-11-24T${time}:00Z`)))).toEqual([false, true, true, false]);
    vi.setSystemTime(new Date('2026-11-24T18:00:00Z')); // 21:00 in Riyadh
    const t = await setup();
    await t.say('hi');
    await t.order();
    await t.after(120); // 23:00
    await t.after(599); // 08:59
    expect(t.reminders()).toHaveLength(0);
    expect(t.flow().state).toBe('awaiting');
    await t.after(1); // 09:00
    expect(t.reminders()).toHaveLength(1);
  });

  it('without a template, sends nothing when the 24-hour window is closed, but still lists the order', async () => {
    const t = await setup();
    await t.order(); // the shopper never wrote to us
    const before = t.buttons().length;
    await t.after(120);
    expect(t.flow().state).toBe('awaiting');
    await t.after(240);
    expect(t.buttons()).toHaveLength(before);
    expect(await t.callList()).toHaveLength(1);
  });

  it('with an approved template, needs no open window', async () => {
    const t = await setup({ WA_COD_TEMPLATE_NAME: 'cod_confirm' });
    await t.order();
    await t.after(120);
    expect(t.buttons().map((c) => c.body.type)).toEqual(['template', 'template']);
    expect(t.flow().state).toBe('reminded');
  });

  it.each([
    ['the agent is paused', async (t: Awaited<ReturnType<typeof setup>>) => { await t.repo.toggleStoreAgent(t.store.id, codManifest.id, false); }],
    ['staff handle the conversation', async (t: Awaited<ReturnType<typeof setup>>) => {
      await t.repo.toggleStoreAgent(t.store.id, HUMAN_HANDOFF_AGENT_ID, true);
      await t.say('human');
    }],
  ])('sends no reminder when %s, but still times out', async (_name, arrange) => {
    const t = await setup();
    await t.say('hi');
    await t.order();
    await arrange(t);
    await t.after(120);
    await t.after(240);
    expect(t.reminders()).toHaveLength(0);
    expect(await t.callList()).toHaveLength(1);
  });

  it('does not repeat a failed reminder, and staff still get the order', async () => {
    const t = await setup();
    await t.say('hi');
    await t.order();
    t.down.wa = true;
    await t.after(120);
    t.down.wa = false;
    const sent = t.reminders().length;
    await t.after(240);
    expect(t.reminders()).toHaveLength(sent);
    expect(t.audits('cod.send_reminder')).toEqual(['send_failed']);
    expect(await t.callList()).toHaveLength(1);
  });

  it('lists an order whose first message never went out, and never reminds about old orders', async () => {
    const t = await setup();
    t.down.wa = true;
    await t.order().catch(() => undefined);
    expect(t.flow().state).toBe('new');
    t.down.wa = false;
    await t.after(360);
    expect(t.audits('cod.timeout')).toEqual(['never_sent']);

    const old = await setup({ WA_COD_TEMPLATE_NAME: 'cod_confirm' });
    await old.order();
    await old.after(24 * 60);
    expect(old.buttons()).toHaveLength(1);
    expect(old.audits('cod.timeout')).toEqual(['too_old_to_remind']);
  });

  it('leaves orders of an uninstalled store alone', async () => {
    const t = await setup();
    await t.order();
    await t.repo.setStoreStatus(t.store.id, 'uninstalled');
    await t.after(3000);
    expect(t.flow().state).toBe('awaiting');
  });
});
