// Per-agent behaviour not covered by the M1 flow: documented Salla payloads, voice handoff,
// send-failure handling, agent-ID consistency and the destructive-test guard. No network, no DB.
import { readdirSync, readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HUMAN_HANDOFF_AGENT_ID, HUMAN_HANDOFF_AGENT_VERSION } from '../src/agents/handoff.js';
import { THANK_YOU_AGENT_ID, THANK_YOU_AGENT_VERSION, THANK_YOU_MESSAGE } from '../src/agents/templates.js';
import { buildApp, buildServices } from '../src/app.js';
import { codManifest } from '../src/cod/manifest.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { parseIntent } from '../src/lib/intent.js';
import { transcribeAudio } from '../src/lib/stt.js';
import { InlineQueue } from '../src/queue/queue.js';
import { assertDisposableTestDatabase } from './dbGuard.js';
import { DEMO, fakeFetch, json, metaSig, PHONE, sallaSig, silentLog, testConfig } from './helpers.js';

vi.mock('../src/lib/stt.js', () => ({ transcribeAudio: vi.fn() }));
vi.mock('../src/lib/intent.js', () => ({ parseIntent: vi.fn() }));

beforeEach(() => {
  vi.mocked(transcribeAudio).mockReset();
  vi.mocked(parseIntent).mockReset().mockResolvedValue({ intent: 'unknown', confidence: 0 });
});

const headers = { authorization: 'Bearer demo-token' };

async function setup() {
  const cfg = testConfig();
  const repo = new MemoryRepo();
  let sendStatus = 200;
  let n = 0;
  const ff = fakeFetch([
    { match: (u) => u.includes('/messages'), reply: () => json({ messages: [{ id: `wamid.out-${++n}` }] }, sendStatus) },
    { match: (u) => u.includes('graph.meta.test'), reply: () => json({ url: 'https://media.test/voice' }) },
    { match: (u) => u.includes('media.test'), reply: () => new Response('ogg') },
  ]);
  const queue = new InlineQueue();
  const svc = buildServices(cfg, repo, silentLog(), queue, { fetchFn: ff.fn, sleep: async () => {} });
  queue.setHandler(svc.handler);
  const app = await buildApp(cfg, repo, queue, silentLog(), svc.crypto, svc.wa);
  const store = await repo.upsertStore(DEMO);
  const postMeta = (message: object) => {
    const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: PHONE, ...message }] } }] }] });
    return app.inject({ method: 'POST', url: '/webhooks/meta', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSig(raw) } });
  };
  return {
    app, repo, store, svc,
    sent: () => ff.calls.filter((c) => c.url.includes('/messages')).map((c) => ({ to: c.body.to, text: c.body.text?.body })),
    setSendStatus: (status: number) => { sendStatus = status; },
    enableHandoff: () => repo.toggleStoreAgent(store.id, HUMAN_HANDOFF_AGENT_ID, true),
    api: (method: 'GET' | 'POST', path: string, payload?: object) =>
      app.inject({ method, url: `/app-api/v1${path}`, headers, ...(payload ? { payload } : {}) }),
    text: (id: string, body: string) => postMeta({ id, type: 'text', text: { body } }),
    voice: (id: string) => postMeta({ id, type: 'audio', audio: { id: 'media-1' } }),
    postSalla: (body: object) => {
      const raw = JSON.stringify(body);
      return app.inject({ method: 'POST', url: '/webhooks/salla', payload: raw, headers: { 'content-type': 'application/json', 'x-salla-signature': sallaSig(raw) } });
    },
  };
}

/** Shape documented at https://docs.salla.dev/webhook-events/orders */
function statusUpdated(historyId: number, slug: string, name: string, customer: object | null = { mobile: 500000001, mobile_code: '+966' }) {
  return {
    event: 'order.status.updated', merchant: Number(DEMO), created_at: `2026-11-24 12:00:${historyId}`,
    data: { id: historyId, status: name, customized: null, order: { id: 629263027, status: { id: 1, name, slug }, customer } },
  };
}

describe('Thank-you with the documented Salla payload', () => {
  it('reads slug, order ID and phone from data.order, only on delivery and once per order', async () => {
    const t = await setup();
    await t.postSalla(statusUpdated(11, 'in_progress', 'قيد التنفيذ'));
    expect(t.sent()).toHaveLength(0);
    await t.postSalla(statusUpdated(12, 'completed', 'تم التنفيذ'));
    expect(t.sent()).toHaveLength(0); // completed is not delivered
    await t.postSalla(statusUpdated(13, 'delivered', 'تم التوصيل'));
    await t.postSalla(statusUpdated(15, 'delivered', 'تم التوصيل')); // different history ID, same order
    expect(t.sent()).toEqual([{ to: PHONE, text: THANK_YOU_MESSAGE }]);
    expect([...t.repo.thankYouDeliveries.keys()]).toEqual([`${t.store.id}:${THANK_YOU_AGENT_ID}:629263027`]);
  });

  it('never messages a substitute number when the order has no phone', async () => {
    const t = await setup();
    await t.postSalla(statusUpdated(14, 'delivered', 'تم التوصيل', null));
    expect(t.sent()).toHaveLength(0);
    expect(t.repo.thankYouDeliveries.size).toBe(0);
  });
});

describe('Voice handoff', () => {
  it('opens one handoff from the transcript, even without the intent LLM', async () => {
    const t = await setup();
    await t.enableHandoff();
    vi.mocked(transcribeAudio).mockResolvedValue('أريد التحدث مع إنسان');
    await t.voice('wamid.v1');
    await t.voice('wamid.v1');
    expect(t.repo.handoffs.size).toBe(1);
    expect(t.sent()).toHaveLength(1);
    const { handoffs } = (await t.api('GET', '/handoffs')).json();
    const detail = (await t.api('GET', `/handoffs/${handoffs[0].id}`)).json();
    expect(detail.messages[0]).toMatchObject({ sender: 'customer', type: 'voice', text: 'أريد التحدث مع إنسان' });
  });

  it('opens a handoff when the LLM classifies talk_to_human', async () => {
    const t = await setup();
    await t.enableHandoff();
    vi.mocked(transcribeAudio).mockResolvedValue('someone help me please');
    vi.mocked(parseIntent).mockResolvedValue({ intent: 'talk_to_human', confidence: 0.9 });
    await t.voice('wamid.v2');
    expect(t.repo.handoffs.size).toBe(1);
  });

  it('shows staff the transcript of later voice notes while the bot stays silent', async () => {
    const t = await setup();
    await t.enableHandoff();
    await t.text('wamid.t1', 'I need a human');
    vi.mocked(transcribeAudio).mockResolvedValueOnce('my order is late').mockRejectedValueOnce(new Error('stt down'));
    await t.voice('wamid.v3');
    await t.voice('wamid.v4');
    expect(t.sent()).toHaveLength(1); // the handoff acknowledgement only
    const { messages } = (await t.api('GET', '/handoffs/1')).json();
    const voice = messages.filter((m: { type: string }) => m.type === 'voice').map((m: { text: string }) => m.text);
    expect(voice).toEqual(['my order is late', '[Voice message]']);
  });
});

describe('Staff reply failures', () => {
  const claimed = async () => {
    const t = await setup();
    await t.enableHandoff();
    await t.text('wamid.t1', 'I need a human');
    await t.api('POST', '/handoffs/1/claim', {});
    return t;
  };

  it('reports a failed send and lets staff send again as a new message', async () => {
    const t = await claimed();
    t.setSendStatus(400);
    const first = { clientMessageId: 'client-id-0001', text: 'hello' };
    expect((await t.api('POST', '/handoffs/1/replies', first)).statusCode).toBe(502);
    t.setSendStatus(200);
    expect((await t.api('POST', '/handoffs/1/replies', first)).statusCode).toBe(409);
    expect((await t.api('POST', '/handoffs/1/replies', { ...first, clientMessageId: 'client-id-0002' })).statusCode).toBe(200);
  });

  it('does not mark a delivered reply as failed, or resend it, when the status write fails', async () => {
    const t = await claimed();
    const before = t.sent().length;
    vi.spyOn(t.repo, 'finishConversationMessage').mockRejectedValueOnce(new Error('db down'));
    const reply = { clientMessageId: 'client-id-0003', text: 'hello' };
    expect((await t.api('POST', '/handoffs/1/replies', reply)).statusCode).toBe(500);
    expect((await t.api('POST', '/handoffs/1/replies', reply)).statusCode).toBe(409);
    expect(t.sent()).toHaveLength(before + 1);
    expect([...t.repo.conversationMessages.values()].at(-1)!.status).toBe('reserved');
  });
});

it('uses the same agent IDs in code, migrations, UI and the compiled dashboard', () => {
  const read = (dir: string, ext: string) =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith(ext)).map((f) => readFileSync(`${dir}/${f}`, 'utf8')).join('\n');
  const sql = read('migrations', '.sql');
  const ui = read('src/ui', '.ts');
  const dashboard = read('public', '.js');
  for (const [id, version] of [
    [codManifest.id, codManifest.version],
    [THANK_YOU_AGENT_ID, THANK_YOU_AGENT_VERSION],
    [HUMAN_HANDOFF_AGENT_ID, HUMAN_HANDOFF_AGENT_VERSION],
  ] as const) {
    expect(sql).toMatch(new RegExp(`VALUES \\(\\s*'${id}',\\s*'${version.replaceAll('.', '\\.')}'`));
    expect(ui).toContain(`'${id}'`);
    expect(dashboard).toContain(`"${id}"`);
  }
});

describe('Destructive test guard', () => {
  it('accepts only a local database named as a test database', () => {
    expect(() => assertDisposableTestDatabase('postgres://u:p@127.0.0.1:5433/fareeq_test')).not.toThrow();
    for (const url of [
      undefined,
      'not a url',
      'postgres://u:hunter2@db.example.com/fareeq_test',
      'postgres://u:hunter2@localhost/fareeq_test?host=db.example.com',
      'postgres://u:hunter2@localhost/fareeq',
      'postgres://u:hunter2@localhost/latest',
    ]) {
      let message = '';
      try { assertDisposableTestDatabase(url); } catch (err) { message = (err as Error).message; }
      expect(message, String(url)).toContain('Refusing');
      expect(message).not.toContain('hunter2');
    }
  });
});
