// Integration tests against a real Postgres. Run with TEST_DATABASE_URL set (see README "Run tests").
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { PgRepo } from '../src/db/pgRepo.js';
import { FieldCrypto } from '../src/lib/crypto.js';
import { TokenManager } from '../src/salla/tokens.js';
import { PgBossQueue } from '../src/queue/queue.js';
import { buildApp, buildServices } from '../src/app.js';
import { InlineQueue } from '../src/queue/queue.js';
import { assertDisposableTestDatabase } from './dbGuard.js';
import { DEMO, fakeFetch, json, KEY_A, KEY_B, metaSig, PHONE, silentLog, testConfig, staffHeaders } from './helpers.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Postgres integration', () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    assertDisposableTestDatabase(url); // must stay ahead of the DROP SCHEMA below
    pool = new pg.Pool({ connectionString: url });
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    await pool.query('DROP SCHEMA IF EXISTS pgboss CASCADE;');
    expect(await migrate(pool)).toEqual([
      '001_init.sql',
      '002_plugin_core.sql',
      '003_staff_call_list_view.sql',
      '004_seed_cod_agent.sql',
      '005_seed_thank_you_agent.sql',
      '006_human_handoff.sql',
      '007_reliability_and_approvals.sql',
      '008_release_demo_handoffs.sql',
      '009_cod_open_flows_index.sql',
      '010_agent_action_audit.sql',
      '011_run_approved_actions.sql',
      '012_cart_recovery.sql',
      '013_voice_llm_usage.sql',
      '014_handoff_staff.sql',
    ]);
    expect(await migrate(pool)).toEqual([]); // second run applies nothing
  });
  afterAll(async () => { await pool?.end(); });

  it('records each webhook event once (idempotency key is unique)', async () => {
    const repo = new PgRepo(pool);
    const e = { source: 'salla' as const, key: 'salla:order.created:1:9:t', event: 'order.created', merchantId: '1', payloadEnc: 'x' };
    const results = await Promise.all([repo.recordEvent(e), repo.recordEvent(e), repo.recordEvent(e)]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it('seeds the COD agent version required by store-agent settings', async () => {
    const repo = new PgRepo(pool);
    const store = await repo.upsertStore('cod-agent-seed-test');

    expect(await repo.toggleStoreAgent(store.id, 'r1-cod-confirmation', false)).toBe(true);
    await expect(
      pool.query(
        "SELECT manifest->>'id' AS id FROM agents WHERE id = 'r1-cod-confirmation' AND version = '1.0.0'",
      ),
    ).resolves.toMatchObject({ rows: [{ id: 'r1-cod-confirmation' }] });
    await expect(repo.getStoreAgents(store.id)).resolves.toContainEqual(
      expect.objectContaining({ id: 'r1-cod-confirmation', enabled: false }),
    );
  });

  it('seeds the thank-you agent, persists its store review link, and claims each order once', async () => {
    const repo = new PgRepo(pool);
    const store = await repo.upsertStore('thank-you-agent-seed-test');
    const agents = await repo.getStoreAgents(store.id);

    expect(agents).toContainEqual(
      expect.objectContaining({ id: 'l1-thank-you', enabled: true }),
    );
    expect(await repo.getThankYouReviewLink(store.id)).toBeNull();

    await repo.setThankYouReviewLink(store.id, 'https://shop.example/reviews');
    expect(await repo.getThankYouReviewLink(store.id)).toBe('https://shop.example/reviews');
    const otherStore = await repo.upsertStore('thank-you-agent-other-store');
    expect(await repo.getThankYouReviewLink(otherStore.id)).toBeNull();
    await repo.setThankYouReviewLink(store.id, null);
    expect(await repo.getThankYouReviewLink(store.id)).toBeNull();

    const claims = await Promise.all([
      repo.claimThankYouDelivery(store.id, 'order-1'),
      repo.claimThankYouDelivery(store.id, 'order-1'),
      repo.claimThankYouDelivery(store.id, 'order-1'),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await repo.finishThankYouDelivery(store.id, 'order-1', 'sent');
    expect(await repo.claimThankYouDelivery(store.id, 'order-1')).toBe(false);
    await expect(
      pool.query(
        "SELECT status FROM agent_delivery_attempts WHERE store_id = $1 AND agent_id = 'l1-thank-you' AND order_id = 'order-1'",
        [store.id],
      ),
    ).resolves.toMatchObject({ rows: [{ status: 'sent' }] });
  });

  it('persists and transitions an idempotent store-scoped human handoff', async () => {
    const repo = new PgRepo(pool);
    const crypto = new FieldCrypto(KEY_A, KEY_B);
    const store = await repo.upsertStore('human-handoff-seed-test');
    expect(await repo.toggleStoreAgent(store.id, 'r5-human-handoff', false)).toBe(true);
    await expect(
      pool.query(
        "SELECT manifest->>'id' AS id FROM agents WHERE id = 'r5-human-handoff' AND version = '1.0.0'",
      ),
    ).resolves.toMatchObject({ rows: [{ id: 'r5-human-handoff' }] });
    expect(await repo.getStoreAgents(store.id)).toContainEqual(
      expect.objectContaining({ id: 'r5-human-handoff', enabled: false }),
    );
    expect(await repo.toggleStoreAgent(store.id, 'r5-human-handoff', true)).toBe(true);

    const customerPhone = '966500000099';
    const conversation = await repo.getOrCreateConversation(
      store.id,
      crypto.encrypt(customerPhone),
      crypto.hashPhone(customerPhone),
    );
    expect(await repo.getOrCreateConversation(
      store.id,
      crypto.encrypt(customerPhone),
      crypto.hashPhone(customerPhone),
    )).toMatchObject({ id: conversation.id });
    const sourceMessageId = `wamid-${Date.now()}-handoff`;
    const messageInput = {
      storeId: store.id,
      conversationId: conversation.id,
      providerMessageId: sourceMessageId,
      idempotencyKey: `meta:${sourceMessageId}`,
      direction: 'inbound' as const,
      sender: 'customer' as const,
      type: 'text' as const,
      bodyEnc: crypto.encrypt('Please connect me to a human'),
      status: 'received' as const,
    };
    const messageId = await repo.recordConversationMessage(messageInput);
    expect(messageId).not.toBeNull();
    expect(await repo.recordConversationMessage(messageInput)).toBeNull();

    const handoffInput = {
      storeId: store.id,
      conversationId: conversation.id,
      sourceMessageId,
      reasonEnc: crypto.encrypt('Please connect me to a human'),
    };
    const [created, repeated] = await Promise.all([
      repo.createHandoff(handoffInput),
      repo.createHandoff(handoffInput),
    ]);
    expect([created.created, repeated.created].filter(Boolean)).toHaveLength(1);
    const handoffId = created.handoff.id;
    expect(await repo.getOpenHandoff(store.id, conversation.id)).toMatchObject({
      id: handoffId,
      status: 'pending',
    });

    const staffPhoneEnc = crypto.encrypt('966500000002');
    await repo.setHandoffStaffPhoneEnc(store.id, staffPhoneEnc);
    expect(await repo.getHandoffStaffPhoneEnc(store.id)).toBe(staffPhoneEnc);
    expect((await Promise.all([
      repo.claimHandoffNotification(handoffId),
      repo.claimHandoffNotification(handoffId),
    ])).filter(Boolean)).toHaveLength(1);
    await repo.finishHandoffNotification(handoffId, 'skipped');

    expect(await repo.claimHandoff(store.id, handoffId, 'salla:77')).toBe(true);
    expect(await repo.claimHandoff(store.id, handoffId, 'other@demo.com')).toBe(false);
    const detail = await repo.getHandoff(store.id, handoffId);
    expect(detail?.messages).toHaveLength(1);
    expect(crypto.decrypt(detail!.messages[0]!.bodyEnc)).toBe('Please connect me to a human');
    expect(await repo.resolveHandoff(store.id, handoffId, 'salla:77')).toBe(true);
    expect(await repo.getOpenHandoff(store.id, conversation.id)).toBeNull();
  });

  it('runs the handoff path from webhook to resolve against Postgres', async () => {
    const cfg = testConfig();
    const repo = new PgRepo(pool, silentLog());
    let n = 0;
    const ff = fakeFetch([{ match: (u) => u.includes('/messages'), reply: () => json({ messages: [{ id: `wamid.pg-out-${++n}` }] }) }]);
    const queue = new InlineQueue();
    const svc = buildServices(cfg, repo, silentLog(), queue, { fetchFn: ff.fn, sleep: async () => {} });
    queue.setHandler(svc.handler);
    const app = await buildApp(cfg, repo, queue, silentLog(), svc);
    const store = await repo.upsertStore(DEMO);
    const headers = staffHeaders();
    const post = (path: string, payload: object = {}) =>
      app.inject({ method: 'POST', url: `/app-api/v1/handoffs${path}`, headers, payload });
    const inbound = (id: string, text: string) => {
      const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id, from: PHONE, type: 'text', text: { body: text } }] } }] }] });
      return app.inject({ method: 'POST', url: '/webhooks/meta', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSig(raw) } });
    };
    expect(await repo.toggleStoreAgent(store.id, 'r5-human-handoff', true)).toBe(true);

    await inbound('wamid.pg-1', 'I need a human');
    await inbound('wamid.pg-1', 'I need a human'); // re-delivery
    expect(n).toBe(1); // acknowledgement only
    const [handoff, ...rest] = await repo.listHandoffs(store.id);
    expect(rest).toHaveLength(0);
    const id = handoff!.id;

    await inbound('wamid.pg-2', 'anyone there?');
    expect(n).toBe(1); // bot stays silent
    expect((await post(`/${id}/claim`)).statusCode).toBe(200);
    const reply = { clientMessageId: 'pg-reply-0001', text: 'Hello from staff' };
    expect((await post(`/${id}/replies`, reply)).statusCode).toBe(200);
    expect((await post(`/${id}/replies`, reply)).json()).toMatchObject({ duplicate: true });
    expect(n).toBe(2);
    expect((await repo.getHandoff(store.id, id))!.messages.map((m) => m.sender)).toEqual(['customer', 'system', 'customer', 'staff']);
    expect((await post(`/${id}/resolve`)).statusCode).toBe(200);
    await inbound('wamid.pg-3', 'hello again');
    expect(n).toBe(3); // automation resumed
    await app.close();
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

  it('approves and rejects requests, keeps the input encrypted, and audits the decision', async () => {
    const repo = new PgRepo(pool);
    const crypto = new FieldCrypto(KEY_A, KEY_B);
    const store = await repo.upsertStore('approval-test');
    const request = (tool: string) => repo.createActionRequest({
      storeId: store.id, agentId: 'a', tool, risk: 'high', channel: 'whatsapp', requestedBy: 'agent',
      inputEnc: crypto.encrypt(JSON.stringify({ phone: PHONE })),
    });
    for (const tool of ['t.approve', 't.reject', 't.expire']) await request(tool);
    const ids = new Map((await repo.getPendingApprovals(store.id)).map((a) => [a.tool, a.id]));
    expect(ids.size).toBe(3);
    expect(await repo.decideApproval(store.id, ids.get('t.expire')!, 'expired', 'owner')).toBe(false); // still open
    expect(JSON.parse(crypto.decrypt((await repo.getPendingApprovals(store.id))[0]!.input_enc))).toEqual({ phone: PHONE });

    const stored = await pool.query("SELECT convert_from(input_enc, 'UTF8') AS v FROM action_requests WHERE store_id=$1", [store.id]);
    for (const row of stored.rows) {
      expect(row.v).not.toContain(PHONE);
      expect(JSON.parse(crypto.decrypt(row.v))).toEqual({ phone: PHONE });
    }

    const other = await repo.upsertStore('approval-other');
    expect(await repo.decideApproval(other.id, ids.get('t.approve')!, 'approved', 'x')).toBe(false);
    expect(await repo.decideApproval(store.id, ids.get('t.approve')!, 'approved', 'owner')).toBe(true);
    expect(await repo.decideApproval(store.id, ids.get('t.approve')!, 'rejected', 'owner')).toBe(false);
    expect(await repo.decideApproval(store.id, ids.get('t.reject')!, 'rejected', 'owner')).toBe(true);
    const audit = await pool.query("SELECT decision FROM audit_log WHERE store_id=$1 AND action='approval.decide' ORDER BY id", [store.id]);
    expect(audit.rows.map((r) => r.decision)).toEqual(['approved', 'rejected']);

    // Once expired it leaves the queue, can no longer be approved, and reaches the staff list.
    await pool.query("UPDATE action_requests SET expires_at = now() - interval '1 minute' WHERE id=$1", [ids.get('t.expire')]);
    expect(await repo.getPendingApprovals(store.id)).toEqual([]);
    expect(await repo.decideApproval(store.id, ids.get('t.expire')!, 'approved', 'owner')).toBe(false);
    expect(await repo.getStaffCallList(store.id)).toMatchObject([{ source: 'expired_approval', title: 't.expire', state: 'expired' }]);
    expect(await repo.decideApproval(other.id, ids.get('t.expire')!, 'expired', 'owner')).toBe(false);
    expect(await repo.decideApproval(store.id, ids.get('t.expire')!, 'expired', 'owner')).toBe(true);
    expect(await repo.getStaffCallList(store.id)).toEqual([]);
  });

  it('finds events that never reached the queue, and tracks the Salla sync of a flow', async () => {
    const repo = new PgRepo(pool);
    const id = (await repo.recordEvent({ source: 'salla', key: 'lost-1', event: 'order.created', merchantId: '1', payloadEnc: 'x' }))!;
    expect(await repo.findUnqueuedEvent('lost-1')).toBe(id);
    await repo.markEventQueued(id);
    expect(await repo.findUnqueuedEvent('lost-1')).toBeNull();

    const store = await repo.upsertStore('sync-test');
    const flow = (await repo.createCodFlow({ storeId: store.id, sallaOrderId: 'o1', orderRef: null, totalAmount: null, currency: null, state: 'new', phoneEnc: null, phoneHash: null, firstNameEnc: null, deleteAfter: null }))!;
    expect(await repo.getCodFlowByOrder(store.id, 'o1')).toMatchObject({ id: flow.id, sallaSynced: false });
    await repo.markCodFlowSynced(flow.id);
    expect((await repo.getCodFlow(flow.id))!.sallaSynced).toBe(true);
  });

  it('lists only open COD flows of active stores, with the shopper context', async () => {
    const repo = new PgRepo(pool);
    const store = await repo.upsertStore('sweep-test');
    const add = async (order: string, phoneHash: string, state: 'awaiting' | 'confirmed' = 'awaiting') =>
      (await repo.createCodFlow({ storeId: store.id, sallaOrderId: order, orderRef: order, totalAmount: 10, currency: 'SAR', state, phoneEnc: 'x', phoneHash, firstNameEnc: null, deleteAfter: null }))!.id;
    const talking = await add('s1', 'hash-talking');
    const silent = await add('s2', 'hash-silent');
    await add('s3', 'hash-silent', 'confirmed');
    const conversation = await repo.getOrCreateConversation(store.id, 'enc', 'hash-talking');
    await repo.recordConversationMessage({ storeId: store.id, conversationId: conversation.id, providerMessageId: 'sw-1', idempotencyKey: 'sw-1', direction: 'inbound', sender: 'customer', type: 'text', bodyEnc: 'x', status: 'received' });
    await pool.query(`INSERT INTO handoffs (store_id, conversation_id, source_message_id, reason_enc) VALUES ($1,$2,'sw-1','x')`, [store.id, conversation.id]);

    const mine = async (idleSince: Date, afterId = 0) =>
      (await repo.listOpenCodFlows(idleSince, afterId, 1000)).filter((item) => item.flow.storeId === store.id);
    const soon = new Date(Date.now() + 60_000);
    expect(await mine(soon)).toMatchObject([
      { flow: { id: talking, totalAmount: 10 }, handoffOpen: true, lastInboundAt: expect.any(Date), updatedAt: expect.any(Date) },
      { flow: { id: silent }, handoffOpen: false, lastInboundAt: null },
    ]);
    expect(await mine(soon, talking)).toHaveLength(1);
    expect(await mine(new Date(Date.now() - 60_000))).toHaveLength(0);

    expect(await repo.transitionCodFlow(silent, 'awaiting', 'unconfirmed')).toBe(true);
    expect(await repo.getStaffCallList(store.id)).toMatchObject([{ source: 'cod_flow', salla_order_id: 's2' }]);
    await repo.setStoreStatus(store.id, 'uninstalled');
    expect(await mine(soon)).toHaveLength(0);
  });

  it('stops at each kill switch, counts usage and audits every action', async () => {
    const repo = new PgRepo(pool);
    const calls: string[] = [];
    const http = { fetchFn: (async (u: any) => { calls.push(String(u)); return json({ messages: [{ id: 'w' }] }); }) as typeof fetch, sleep: async () => {} };
    const svc = buildServices(testConfig(), repo, silentLog(), new InlineQueue(), http);
    const store = await repo.upsertStore('gate-test');
    const ctx = { storeId: store.id, agentId: 'l1-thank-you', target: 'order:1', shopperHash: 'h1' };
    const send = (over = {}) => svc.actions.sendText({ ...ctx, ...over }, PHONE, 'hi');

    for (const [scope, target] of [['global', null], ['store', String(store.id)], ['agent', 'l1-thank-you']] as const) {
      await repo.setKillSwitch(scope, target, true, 'test', 'drill');
      await repo.setKillSwitch(scope, target, true, 'test', 'drill twice');
      expect(await repo.listKillSwitches()).toEqual([{ scope, targetId: target, setBy: 'test', reason: 'drill twice' }]);
      await expect(send()).rejects.toMatchObject({ reason: 'killed' });
      await repo.setKillSwitch(scope, target, false, 'test', null);
    }
    expect(calls).toHaveLength(0);

    // Five at the same time, limit three: the lock keeps the count right.
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => send()));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(calls).toHaveLength(3);
    await send({ shopperHash: 'h2' });

    const rows = (await pool.query(`SELECT decision, reason, result, count(*)::int AS n FROM audit_log WHERE store_id = $1 AND action = 'agent.action' AND tool = 'whatsapp.send_text' GROUP BY 1,2,3 ORDER BY 1,2`, [store.id])).rows;
    expect(rows).toEqual([
      { decision: 'refuse', reason: 'killed', result: 'refused', n: 3 },
      { decision: 'refuse', reason: 'limit_reached', result: 'refused', n: 2 },
      { decision: 'run', reason: 'allowed', result: 'ok', n: 4 },
    ]);
    expect((await pool.query('SELECT agent_id, actions, messages FROM agent_usage WHERE store_id = $1', [store.id])).rows)
      .toEqual([{ agent_id: 'l1-thank-you', actions: 4, messages: 4 }]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'kill_switch.set'`)).rows).toEqual([{ n: 9 }]);
  });

  it('lists saved answers that Salla does not have yet', async () => {
    const repo = new PgRepo(pool);
    const store = await repo.upsertStore('resend-test');
    const add = async (order: string, state: 'awaiting' | 'confirmed') =>
      (await repo.createCodFlow({ storeId: store.id, sallaOrderId: order, orderRef: order, totalAmount: 10, currency: 'SAR', state, phoneEnc: 'x', phoneHash: 'h', firstNameEnc: null, deleteAfter: null }))!.id;
    const answered = await add('u1', 'confirmed');
    await add('u2', 'awaiting');
    const list = async (idle: number, since: number) =>
      (await repo.listUnsyncedCodFlows(new Date(Date.now() + idle), new Date(Date.now() - since))).filter((f) => f.storeId === store.id).map((f) => f.id);
    expect(await list(60_000, 60_000)).toEqual([answered]);
    expect(await list(-60_000, 600_000)).toEqual([]);
    await repo.markCodFlowSynced(answered);
    expect(await list(60_000, 60_000)).toEqual([]);
  });

  it('runs an approved action once, even with many jobs at the same time', async () => {
    const repo = new PgRepo(pool);
    const calls: string[] = [];
    let status = 200;
    const http = { fetchFn: (async (u: any) => { calls.push(String(u)); return json({ messages: [{ id: 'w' }] }, status); }) as typeof fetch, sleep: async () => {} };
    const q = await PgBossQueue.start(url!);
    const svc = buildServices(testConfig(), repo, silentLog(), q, http);
    await q.work(svc.handler);
    const store = await repo.upsertStore('run-once-test');
    const request = async () => {
      await repo.createActionRequest({ storeId: store.id, agentId: 'r1-cod-confirmation', tool: 'whatsapp.send_text', risk: 'low', channel: 'dashboard', requestedBy: 'agent', inputEnc: svc.crypto.encrypt(JSON.stringify({ to: PHONE, text: 'hi' })) });
      return (await repo.getPendingApprovals(store.id))[0]!.id;
    };
    const state = async (id: string) => (await pool.query('SELECT status, executed_at FROM action_requests WHERE id = $1', [id])).rows[0];
    const first = await request();
    await svc.approved.run(store.id, first); // not approved yet
    expect(calls).toHaveLength(0);
    expect(await repo.decideApproval(store.id, first, 'approved', 'salla:77')).toBe(true);
    await svc.approved.start(store.id, first); // through the real queue
    await Promise.all([1, 2, 3, 4, 5].map(() => svc.approved.run(store.id, first)));
    for (let i = 0; i < 50 && (await state(first)).status !== 'executed'; i++) await new Promise((r) => setTimeout(r, 200));
    await q.stop();
    expect(calls).toHaveLength(1);
    expect(await state(first)).toMatchObject({ status: 'executed', executed_at: expect.any(Date) });
    expect((await pool.query("SELECT reason, result FROM audit_log WHERE action_request_id = $1 AND action = 'agent.action'", [first])).rows).toEqual([{ reason: 'approved', result: 'ok' }]);

    // An unclear answer reaches the staff list and is never repeated.
    status = 500;
    const second = await request();
    await repo.decideApproval(store.id, second, 'approved', 'salla:77');
    await svc.approved.run(store.id, second);
    await svc.approved.run(store.id, second);
    expect(calls).toHaveLength(2);
    expect(await repo.getStaffCallList(store.id)).toMatchObject([{ id: second, source: 'failed_action', state: 'unclear', input_enc: expect.any(String) }]);
    expect(await repo.closeFailedAction(store.id + 1, second, 'x')).toBe(false);
    expect(await repo.closeFailedAction(store.id, second, 'salla:77')).toBe(true);
    expect(await repo.closeFailedAction(store.id, second, 'salla:77')).toBe(false);

    // The app stopped after taking the request.
    const third = await request();
    await repo.decideApproval(store.id, third, 'approved', 'salla:77');
    const waiting = async () => (await repo.listWaitingApprovedActions()).filter((r) => r.storeId === store.id);
    expect(await waiting()).toEqual([]);
    await pool.query("UPDATE approvals SET decided_at = now() - interval '2 minutes' WHERE action_request_id = $1", [third]);
    expect(await waiting()).toEqual([{ storeId: store.id, id: third }]);
    expect(await repo.claimApprovedAction(store.id, third)).toMatchObject({ tool: 'whatsapp.send_text', approvedAt: expect.any(Date) });
    expect(await waiting()).toEqual([]);
    expect(await repo.getStaffCallList(store.id)).toEqual([]);
    await pool.query("UPDATE action_requests SET started_at = now() - interval '11 minutes' WHERE id = $1", [third]);
    expect(await repo.getStaffCallList(store.id)).toMatchObject([{ id: third, state: 'unclear' }]);

    // Requests approved before this version were done by hand, so the migration closes them.
    const old = await request();
    await repo.decideApproval(store.id, old, 'approved', 'salla:77');
    await pool.query(readFileSync('migrations/011_run_approved_actions.sql', 'utf8'));
    await svc.approved.run(store.id, old);
    expect(calls).toHaveLength(2);
    expect((await state(old)).status).toBe('closed');
  }, 20000);

  it('puts handoffs of the old demo account back in the queue', async () => {
    const repo = new PgRepo(pool);
    const store = await repo.upsertStore('demo-handoff-test');
    const conversation = await repo.getOrCreateConversation(store.id, 'enc', 'hash-demo');
    await pool.query(`INSERT INTO handoffs (store_id, conversation_id, source_message_id, reason_enc, status, claimed_by, claimed_at) VALUES ($1,$2,'d-1','x','assigned','merchant@demo.com',now())`, [store.id, conversation.id]);
    await pool.query(readFileSync('migrations/008_release_demo_handoffs.sql', 'utf8'));
    expect(await repo.listHandoffs(store.id)).toMatchObject([{ status: 'pending', claimedBy: null }]);
  });

  it('delivers a job through pg-boss to the worker handler', async () => {
    const q = await PgBossQueue.start(url!);
    const got: number[] = [];
    await q.work(async (_n, d) => {
      if ('eventId' in d) got.push(d.eventId);
    });
    await q.send('salla.event', { eventId: 4242 });
    for (let i = 0; i < 50 && got.length === 0; i++) await new Promise((r) => setTimeout(r, 200));
    await q.stop();
    expect(got).toEqual([4242]);
  }, 20000);
});
