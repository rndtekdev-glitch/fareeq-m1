// Integration tests against a real Postgres. Run with TEST_DATABASE_URL set (see README "Run tests").
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { PgRepo } from '../src/db/pgRepo.js';
import { FieldCrypto } from '../src/lib/crypto.js';
import { TokenManager } from '../src/salla/tokens.js';
import { PgBossQueue } from '../src/queue/queue.js';
import { fakeFetch, json, KEY_A, KEY_B } from './helpers.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Postgres integration', () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    await pool.query('DROP SCHEMA IF EXISTS pgboss CASCADE;');
    expect(await migrate(pool)).toEqual(['001_init.sql', '002_plugin_core.sql']);
    expect(await migrate(pool)).toEqual([]); // second run applies nothing
  });
  afterAll(async () => { await pool.end(); });

  it('records each webhook event once (idempotency key is unique)', async () => {
    const repo = new PgRepo(pool);
    const e = { source: 'salla' as const, key: 'salla:order.created:1:9:t', event: 'order.created', merchantId: '1', payloadEnc: 'x' };
    const results = await Promise.all([repo.recordEvent(e), repo.recordEvent(e), repo.recordEvent(e)]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it('refreshes the Salla token once across two "processes" (advisory lock)', async () => {
    const crypto = new FieldCrypto(KEY_A, KEY_B);
    let n = 0;
    const ff = fakeFetch([{ match: () => true, reply: async () => { n++; await new Promise((r) => setTimeout(r, 50)); return json({ access_token: 'A2', refresh_token: 'R2', expires_in: 1209600 }); } }]);
    const mk = () => new TokenManager({ repo: new PgRepo(pool), crypto, clientId: 'c', clientSecret: 's', tokenUrl: 'https://accounts.salla.test/oauth2/token', http: { fetchFn: ff.fn } });
    const repoA = new PgRepo(pool);
    const store = await repoA.upsertStore('77');
    await mk().saveFromAuthorize(store.id, { access_token: 'A1', refresh_token: 'R1', expires: Math.floor(Date.now() / 1000) + 60 });
    const [a, b] = [mk(), mk()]; // separate instances = separate in-process mutexes, like two workers
    const out = await Promise.all([a.getAccessToken(store.id), b.getAccessToken(store.id), a.getAccessToken(store.id), b.getAccessToken(store.id)]);
    expect(out).toEqual(['A2', 'A2', 'A2', 'A2']);
    expect(n).toBe(1);
    const t = await repoA.getTokens(store.id);
    expect(crypto.decrypt(t!.refreshTokenEnc)).toBe('R2');
  });

  it('allows only one winner for a COD state change (compare-and-set)', async () => {
    const repo = new PgRepo(pool);
    const store = await repo.upsertStore('88');
    const flow = await repo.createCodFlow({ storeId: store.id, sallaOrderId: '1', orderRef: 'R', totalAmount: 10, currency: 'SAR', state: 'awaiting', phoneEnc: null, phoneHash: null, firstNameEnc: null, deleteAfter: null });
    expect(await repo.createCodFlow({ storeId: store.id, sallaOrderId: '1', orderRef: 'R', totalAmount: 10, currency: 'SAR', state: 'new', phoneEnc: null, phoneHash: null, firstNameEnc: null, deleteAfter: null })).toBeNull();
    const wins = await Promise.all([repo.transitionCodFlow(flow!.id, 'awaiting', 'confirmed', { closed: true }), repo.transitionCodFlow(flow!.id, 'awaiting', 'cancel_requested', { closed: true })]);
    expect(wins.filter(Boolean)).toHaveLength(1);
  });

  it('delivers a job through pg-boss to the worker handler', async () => {
    const q = await PgBossQueue.start(url!);
    const got: number[] = [];
    await q.work(async (_n, d) => { got.push(d.eventId); });
    await q.send('salla.event', { eventId: 4242 });
    for (let i = 0; i < 50 && got.length === 0; i++) await new Promise((r) => setTimeout(r, 200));
    await q.stop();
    expect(got).toEqual([4242]);
  }, 20000);
});
