// Failure and retry behaviour: one failed call must never lose a webhook, a message or a tag.
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { buildApp, buildServices } from '../src/app.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { InlineQueue, type JobData, type JobName } from '../src/queue/queue.js';
import { DEMO, fakeFetch, json, metaSig, orderCreatedBody, PHONE, sallaSig, testConfig } from './helpers.js';

async function setup() {
  const cfg = testConfig();
  const repo = new MemoryRepo();
  const down = { wa: false, salla: false, queue: false };
  const lines: string[] = [];
  const log = pino({ level: 'info', base: undefined }, { write: (l: string) => { lines.push(l); } });
  const ff = fakeFetch([
    { match: (u) => u.includes('graph.meta.test'), reply: () => (down.wa ? json({ error: 1 }, 400) : json({ messages: [{ id: 'wamid.X' }] })) },
    { match: (u) => u.includes('/orders/'), reply: () => (down.salla ? json({ error: 1 }, 400) : json({ success: true })) },
  ]);
  const inline = new InlineQueue();
  const queue = {
    send: async (name: JobName, data: JobData): Promise<void> => {
      if (down.queue) throw new Error('queue down');
      // Like pg-boss: a failing job does not fail the webhook that queued it.
      await inline.send(name, data).catch(() => undefined);
    },
  };
  const svc = buildServices(cfg, repo, log, queue, { fetchFn: ff.fn, sleep: async () => {} });
  inline.setHandler(svc.handler);
  const app = await buildApp(cfg, repo, queue, log, svc.crypto, svc.wa, svc.cod);
  const post = (url: string, body: unknown, header: string, sign: (raw: string) => string) => {
    const raw = JSON.stringify(body);
    return app.inject({ method: 'POST', url, payload: raw, headers: { 'content-type': 'application/json', [header]: sign(raw) } });
  };
  const salla = (body: unknown) => post('/webhooks/salla', body, 'x-salla-signature', sallaSig);
  const meta = (message: object) =>
    post('/webhooks/meta', { entry: [{ changes: [{ value: { messages: [{ from: PHONE, ...message }] } }] }] }, 'x-hub-signature-256', metaSig);
  await salla({ event: 'app.store.authorize', merchant: Number(DEMO), created_at: 'a', data: { access_token: 'ACC', refresh_token: 'REF', expires: Math.floor(Date.now() / 1000) + 14 * 86400 } });
  const lastEventId = () => Math.max(...repo.events.keys());
  return {
    repo, down, lines, salla, meta,
    sends: () => ff.calls.filter((c) => c.url.includes('/messages')),
    tags: () => ff.calls.filter((c) => c.url.endsWith('/tags')),
    retry: (name: JobName) => svc.handler(name, { eventId: lastEventId() }),
    tap: (id: string, action: string, flowId: number) =>
      meta({ id, type: 'interactive', interactive: { button_reply: { id: `cod:${action}:${flowId}` } } }),
  };
}

describe('Webhook intake', () => {
  it('runs the job on the provider retry when the queue was down the first time', async () => {
    const t = await setup();
    t.down.queue = true;
    expect((await t.salla(orderCreatedBody())).statusCode).toBe(500);
    expect(t.sends()).toHaveLength(0);
    t.down.queue = false;
    expect((await t.salla(orderCreatedBody())).json()).toMatchObject({ ok: true, duplicate: true });
    expect(t.sends()).toHaveLength(1);
    await t.salla(orderCreatedBody()); // an ordinary duplicate afterwards does nothing
    expect(t.sends()).toHaveLength(1);
  });

  it('logs the merchant id on Salla webhook lines', async () => {
    const t = await setup();
    await t.salla(orderCreatedBody());
    await t.salla(orderCreatedBody());
    const lines = t.lines.map((l) => JSON.parse(l) as { msg: string; merchant?: string });
    for (const msg of ['salla webhook accepted', 'duplicate salla webhook', 'salla event']) {
      expect(lines.filter((l) => l.msg === msg).every((l) => l.merchant === DEMO)).toBe(true);
      expect(lines.some((l) => l.msg === msg)).toBe(true);
    }
  });
});

describe('COD side effects', () => {
  it('sends the confirmation on retry after WhatsApp failed, and only once', async () => {
    const t = await setup();
    t.down.wa = true;
    await t.salla(orderCreatedBody());
    const flow = [...t.repo.flows.values()][0]!;
    expect(flow.state).toBe('new');
    t.down.wa = false;
    const before = t.sends().length;
    await t.retry('salla.event');
    expect(flow.state).toBe('awaiting');
    await t.retry('salla.event');
    expect(t.sends()).toHaveLength(before + 1);
  });

  it('adds the Salla tag on retry after Salla failed, and only once', async () => {
    const t = await setup();
    await t.salla(orderCreatedBody());
    const flow = [...t.repo.flows.values()][0]!;
    t.down.salla = true;
    await t.tap('tap-1', 'confirm', flow.id);
    expect(flow).toMatchObject({ state: 'confirmed', sallaSynced: false });
    t.down.salla = false;
    const before = t.tags().length;
    await t.retry('meta.event');
    expect(flow.sallaSynced).toBe(true);
    expect(t.tags()).toHaveLength(before + 1);
    await t.tap('tap-2', 'confirm', flow.id);
    expect(t.tags()).toHaveLength(before + 1);
  });

  it('does not let the opposite button change an answer that is waiting for Salla', async () => {
    const t = await setup();
    await t.salla(orderCreatedBody());
    const flow = [...t.repo.flows.values()][0]!;
    t.down.salla = true;
    await t.tap('tap-1', 'confirm', flow.id);
    t.down.salla = false;
    await t.tap('tap-2', 'cancel', flow.id);
    expect(flow.state).toBe('confirmed');
    expect(t.tags().every((c) => c.body.tag_name === 'COD-confirmed')).toBe(true);
  });
});

describe('No invented data', () => {
  it('never messages a substitute number when a cart has no phone', async () => {
    const t = await setup();
    await t.salla({ event: 'abandoned.cart', merchant: Number(DEMO), created_at: 'c', data: { id: 5, customer: { first_name: 'S' } } });
    expect(t.sends()).toHaveLength(0);
  });

  it('answers ordinary text in Arabic and English', async () => {
    const t = await setup();
    await t.meta({ id: 'text-1', type: 'text', text: { body: 'hi' } });
    const body = String(t.sends()[0]!.body.text.body);
    expect(body).toContain('شكراً');
    expect(body).toContain('Thank you');
    expect(body).not.toMatch(/Aapka|Mock/);
  });
});
