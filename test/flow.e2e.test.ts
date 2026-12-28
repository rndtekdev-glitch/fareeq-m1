// End-to-end M1 flow with fakes: webhook in -> WhatsApp buttons -> tap -> Salla tag. No network, no DB.
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { buildApp, buildServices } from '../src/app.js';
import { THANK_YOU_MESSAGE } from '../src/agents/templates.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { InlineQueue } from '../src/queue/queue.js';
import { DEMO, fakeFetch, json, metaSig, orderCreatedBody, PHONE, sallaSig, silentLog, testConfig, staffHeaders } from './helpers.js';

async function setup(cfgOver: Record<string, string> = {}, logOverride?: ReturnType<typeof silentLog>) {
  const cfg = testConfig(cfgOver);
  const repo = new MemoryRepo();
  const ff = fakeFetch([
    { match: (u) => u.includes('graph.meta.test'), reply: () => json({ messages: [{ id: 'wamid.X' }] }) },
    { match: (u) => u.includes('/orders/') , reply: () => json({ status: 200, success: true }) },
  ]);
  const log = logOverride ?? silentLog();
  const queue = new InlineQueue();
  const svc = buildServices(cfg, repo, log, queue, { fetchFn: ff.fn, sleep: async () => {} });
  queue.setHandler(svc.handler);
  const app = await buildApp(cfg, repo, queue, log, svc);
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
  return { app, repo, ff, svc, queue, postSalla, postMeta, authorize, tap };
}

function orderDeliveredBody(
  orderId: number,
  status = 'delivered',
  createdAt = '2026-11-24 12:00:00',
) {
  return {
    event: 'order.status.updated',
    merchant: Number(DEMO),
    created_at: createdAt,
    data: {
      id: orderId,
      status: { name: status },
      customer: { mobile: PHONE },
    },
  };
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

  it('persists the COD toggle and skips new orders while paused', async () => {
    const t = await setup();
    await t.authorize();

    const paused = await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/r1-cod-confirmation',
      headers: staffHeaders(),
      payload: { enabled: false },
    });
    expect(paused.statusCode).toBe(200);
    expect(paused.json()).toMatchObject({ success: true, enabled: false });

    const agents = await t.app.inject({
      method: 'GET',
      url: '/app-api/v1/agents',
      headers: staffHeaders(),
    });
    expect(agents.json().agents).toContainEqual(
      expect.objectContaining({ id: 'r1-cod-confirmation', status: 'paused' }),
    );

    expect((await t.postSalla(orderCreatedBody())).statusCode).toBe(200);
    expect(t.repo.flows.size).toBe(0);
    expect(t.ff.calls.filter((call) => call.url.includes('/messages'))).toHaveLength(0);

    const resumed = await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/r1-cod-confirmation',
      headers: staffHeaders(),
      payload: { enabled: true },
    });
    expect(resumed.statusCode).toBe(200);
    expect((await t.postSalla(orderCreatedBody({ id: 987655 }))).statusCode).toBe(200);
    expect(t.repo.flows.size).toBe(1);
    expect(t.ff.calls.filter((call) => call.url.includes('/messages'))).toHaveLength(1);
  });

  it('allows enabling the implemented human handoff agent', async () => {
    const t = await setup();
    await t.authorize();

    const response = await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/r5-human-handoff',
      headers: staffHeaders(),
      payload: { enabled: true },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ success: true, enabled: true });
  });

  it('does not create a handoff while the agent is paused and tells the customer clearly', async () => {
    const t = await setup();
    await t.authorize();
    const response = await t.postMeta({
      entry: [{
        changes: [{
          value: {
            messages: [{
              id: 'wamid.handoff-disabled',
              from: PHONE,
              type: 'text',
              text: { body: 'Please connect me to a human agent' },
            }],
          },
        }],
      }],
    });

    expect(response.statusCode).toBe(200);
    expect(t.repo.handoffs.size).toBe(0);
    const sent = t.ff.calls.find((call) => call.url.includes('/messages'))?.body.text.body;
    expect(sent).toContain('Human handoff is paused');
    expect(sent).toContain('has not been forwarded');
  });

  it('sends an honest fallback if the persisted handoff cannot be queued', async () => {
    const t = await setup();
    await t.authorize();
    await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/r5-human-handoff',
      headers: staffHeaders(),
      payload: { enabled: true },
    });
    const originalSend = t.queue.send.bind(t.queue);
    t.queue.send = async (name, data) => {
      if (name === 'handoff.notify') throw new Error('simulated notification enqueue failure');
      await originalSend(name, data);
    };

    expect((await t.postMeta({
      entry: [{
        changes: [{
          value: {
            messages: [{
              id: 'wamid.handoff-enqueue-fail',
              from: PHONE,
              type: 'text',
              text: { body: 'I need a human' },
            }],
          },
        }],
      }],
    })).statusCode).toBe(200);

    expect(t.repo.handoffs.size).toBe(1);
    const customerMessage = t.ff.calls.find((call) => call.url.includes('/messages'))?.body.text.body;
    expect(customerMessage).toContain('could not confirm routing');
    expect(customerMessage).not.toContain('Your request is in the store inbox');
  });

  it('scopes handoff reads to the store resolved by the API Bearer gate', async () => {
    const t = await setup();
    await t.authorize();
    const otherStore = await t.repo.upsertStore('other-handoff-store');
    const otherConversation = await t.repo.getOrCreateConversation(
      otherStore.id,
      t.svc.crypto.encrypt('966500000088'),
      t.svc.crypto.hashPhone('966500000088'),
    );
    const { handoff } = await t.repo.createHandoff({
      storeId: otherStore.id,
      conversationId: otherConversation.id,
      sourceMessageId: 'wamid.other-store',
      reasonEnc: t.svc.crypto.encrypt('other store handoff'),
    });

    const headers = staffHeaders();
    const list = await t.app.inject({ method: 'GET', url: '/app-api/v1/handoffs', headers });
    expect(list.json().handoffs).toHaveLength(0);
    const detail = await t.app.inject({
      method: 'GET',
      url: `/app-api/v1/handoffs/${handoff.id}`,
      headers,
    });
    expect(detail.statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: '/app-api/v1/handoffs' })).statusCode).toBe(401);
  });

  it('routes a handoff through the inbox, staff reply, pause, and explicit automation resume', async () => {
    const staffPhone = '966500000002';
    const t = await setup({ WA_TEST_RECIPIENT_ALLOWLIST: `${PHONE},${staffPhone}` });
    await t.authorize();
    const headers = staffHeaders();

    expect((await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/r5-human-handoff',
      headers,
      payload: { enabled: true },
    })).statusCode).toBe(200);
    const savedSettings = await t.app.inject({
      method: 'PUT',
      url: '/app-api/v1/agents/r5-human-handoff/settings',
      headers,
      payload: { staffPhone: `+${staffPhone}` },
    });
    expect(savedSettings.statusCode).toBe(200);
    expect(await t.repo.getHandoffStaffPhoneEnc(1)).not.toContain(staffPhone);

    const handoffMessage = {
      entry: [{
        changes: [{
          value: {
            messages: [{
              id: 'wamid.handoff-full-path',
              from: PHONE,
              type: 'text',
              text: { body: 'Please connect me to a human agent' },
            }],
          },
        }],
      }],
    };
    expect((await t.postMeta(handoffMessage)).statusCode).toBe(200);
    expect(t.repo.handoffs.size).toBe(1);
    expect(t.repo.conversations.size).toBe(1);
    expect(t.repo.conversationMessages.size).toBe(2);
    const messagesAfterHandoff = t.ff.calls.filter((call) => call.url.includes('/messages'));
    expect(messagesAfterHandoff).toHaveLength(2);
    expect(messagesAfterHandoff[0]!.body.to).toBe(staffPhone);
    expect(messagesAfterHandoff[1]!.body.to).toBe(PHONE);
    expect(messagesAfterHandoff[1]!.body.text.body).toContain('store inbox');

    const list = await t.app.inject({
      method: 'GET',
      url: '/app-api/v1/handoffs',
      headers,
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().handoffs).toHaveLength(1);
    expect(list.json().handoffs[0]).toMatchObject({
      status: 'pending',
      customerPhone: PHONE,
      reason: 'Please connect me to a human agent',
      notificationStatus: 'sent',
    });

    const handoffId = list.json().handoffs[0].id as number;
    const detail = await t.app.inject({
      method: 'GET',
      url: `/app-api/v1/handoffs/${handoffId}`,
      headers,
    });
    expect(detail.json().messages).toHaveLength(2);

    const claimed = await t.app.inject({
      method: 'POST',
      url: `/app-api/v1/handoffs/${handoffId}/claim`,
      headers,
    });
    expect(claimed.statusCode).toBe(200);

    await t.postMeta({
      entry: [{
        changes: [{
          value: {
            messages: [{
              id: 'wamid.handoff-paused-message',
              from: PHONE,
              type: 'text',
              text: { body: 'Is anyone there?' },
            }],
          },
        }],
      }],
    });
    expect(t.ff.calls.filter((call) => call.url.includes('/messages'))).toHaveLength(2);
    expect(t.repo.conversationMessages.size).toBe(3);

    const staffReply = await t.app.inject({
      method: 'POST',
      url: `/app-api/v1/handoffs/${handoffId}/replies`,
      headers,
      payload: { clientMessageId: 'reply-client-id-0001', text: 'Hello, how can we help?' },
    });
    expect(staffReply.statusCode).toBe(200);
    const sentReply = t.ff.calls.filter((call) => call.url.includes('/messages'))[2]!;
    expect(sentReply.body.to).toBe(PHONE);
    expect(sentReply.body.text.body).toBe('Hello, how can we help?');
    const duplicateReply = await t.app.inject({
      method: 'POST',
      url: `/app-api/v1/handoffs/${handoffId}/replies`,
      headers,
      payload: { clientMessageId: 'reply-client-id-0001', text: 'Hello, how can we help?' },
    });
    expect(duplicateReply.json()).toMatchObject({ success: true, duplicate: true });
    expect(t.ff.calls.filter((call) => call.url.includes('/messages'))).toHaveLength(3);

    const resolved = await t.app.inject({
      method: 'POST',
      url: `/app-api/v1/handoffs/${handoffId}/resolve`,
      headers,
    });
    expect(resolved.statusCode).toBe(200);
    await t.postMeta({
      entry: [{
        changes: [{
          value: {
            messages: [{
              id: 'wamid.handoff-resumed-message',
              from: PHONE,
              type: 'text',
              text: { body: 'Hello again' },
            }],
          },
        }],
      }],
    });
    expect(t.ff.calls.filter((call) => call.url.includes('/messages'))).toHaveLength(4);
    expect(t.repo.handoffs.get(handoffId)?.status).toBe('resolved');

    const inbox = await t.app.inject({ method: 'GET', url: '/inbox' });
    expect(inbox.statusCode).toBe(200);
    expect(inbox.body).toContain('/ui/handoff-inbox.js');
  });

  it('manages staff via the dashboard CRUD endpoints', async () => {
    const t = await setup();
    await t.authorize();
    const headers = staffHeaders();

    const empty = await t.app.inject({
      method: 'GET',
      url: '/app-api/v1/agents/r5-human-handoff/staff',
      headers,
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json().staff).toEqual([]);

    const created = await t.app.inject({
      method: 'POST',
      url: '/app-api/v1/agents/r5-human-handoff/staff',
      headers,
      payload: { name: 'Lina', waNumber: '+966500000010', role: 'lead' },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      success: true,
      staff: { name: 'Lina', waNumber: '966500000010', role: 'lead', isActive: true },
    });
    const id = created.json().staff.id as string;

    const listed = await t.app.inject({
      method: 'GET',
      url: '/app-api/v1/agents/r5-human-handoff/staff',
      headers,
    });
    expect(listed.json().staff).toHaveLength(1);
    expect(listed.json().staff[0]).toMatchObject({ id, name: 'Lina', waNumber: '966500000010' });

    const patched = await t.app.inject({
      method: 'PATCH',
      url: `/app-api/v1/agents/r5-human-handoff/staff/${id}`,
      headers,
      payload: { name: 'Lina Q', waNumber: '+966500000011' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().staff).toMatchObject({ name: 'Lina Q', waNumber: '966500000011' });

    const deleted = await t.app.inject({
      method: 'DELETE',
      url: `/app-api/v1/agents/r5-human-handoff/staff/${id}`,
      headers,
    });
    expect(deleted.statusCode).toBe(200);
    const afterDelete = await t.app.inject({
      method: 'GET',
      url: '/app-api/v1/agents/r5-human-handoff/staff',
      headers,
    });
    expect(afterDelete.json().staff).toEqual([]);

    expect(t.repo.audits.some((a) => a.action === 'handoff.staff.create')).toBe(true);
    expect(t.repo.audits.some((a) => a.action === 'handoff.staff.update')).toBe(true);
    expect(t.repo.audits.some((a) => a.action === 'handoff.staff.deactivate')).toBe(true);
  });

  it('notifies every active staff member when a handoff is created', async () => {
    const extraPhone = '966500000020';
    const extraPhone2 = '966500000021';
    const t = await setup({ WA_TEST_RECIPIENT_ALLOWLIST: `${PHONE},${extraPhone},${extraPhone2}` });
    await t.authorize();
    const headers = staffHeaders();

    await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/r5-human-handoff',
      headers,
      payload: { enabled: true },
    });

    await t.app.inject({
      method: 'POST',
      url: '/app-api/v1/agents/r5-human-handoff/staff',
      headers,
      payload: { name: 'Alpha', waNumber: `+${extraPhone}` },
    });
    await t.app.inject({
      method: 'POST',
      url: '/app-api/v1/agents/r5-human-handoff/staff',
      headers,
      payload: { name: 'Beta', waNumber: `+${extraPhone2}` },
    });

    await t.postMeta({
      entry: [{
        changes: [{
          value: {
            messages: [{
              id: 'wamid.handoff-many',
              from: PHONE,
              type: 'text',
              text: { body: 'I need a human agent please' },
            }],
          },
        }],
      }],
    });

    const sends = t.ff.calls.filter((c) => c.url.includes('/messages'));
    const destinations = sends.map((s) => s.body.to);
    expect(destinations).toContain(extraPhone);
    expect(destinations).toContain(extraPhone2);
    expect(destinations).toContain(PHONE); // the customer ack
  });

  it('falls back to the legacy staff phone when no active staff are configured', async () => {
    const fallbackPhone = '966500000030';
    const t = await setup({ WA_TEST_RECIPIENT_ALLOWLIST: `${PHONE},${fallbackPhone}` });
    await t.authorize();
    const headers = staffHeaders();
    await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/r5-human-handoff',
      headers,
      payload: { enabled: true },
    });
    await t.app.inject({
      method: 'PUT',
      url: '/app-api/v1/agents/r5-human-handoff/settings',
      headers,
      payload: { staffPhone: `+${fallbackPhone}` },
    });

    await t.postMeta({
      entry: [{
        changes: [{
          value: {
            messages: [{
              id: 'wamid.handoff-fallback',
              from: PHONE,
              type: 'text',
              text: { body: 'please connect to human' },
            }],
          },
        }],
      }],
    });
    const sends = t.ff.calls.filter((c) => c.url.includes('/messages'));
    expect(sends.map((s) => s.body.to)).toContain(fallbackPhone);
  });

  it('keeps an open handoff working when the handoff agent is toggled off mid-conversation', async () => {
    const t = await setup();
    await t.authorize();
    const headers = staffHeaders();

    await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/r5-human-handoff',
      headers,
      payload: { enabled: true },
    });
    await t.postMeta({
      entry: [{
        changes: [{
          value: {
            messages: [{
              id: 'wamid.open-handoff',
              from: PHONE,
              type: 'text',
              text: { body: 'I need a human' },
            }],
          },
        }],
      }],
    });
    expect(t.repo.handoffs.size).toBe(1);

    await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/r5-human-handoff',
      headers,
      payload: { enabled: false },
    });

    await t.postMeta({
      entry: [{
        changes: [{
          value: {
            messages: [{
              id: 'wamid.open-handoff-followup',
              from: PHONE,
              type: 'text',
              text: { body: 'another follow up' },
            }],
          },
        }],
      }],
    });
    // Still one handoff, no new one; inbound message recorded on the existing conversation.
    expect(t.repo.handoffs.size).toBe(1);
    expect(
      [...t.repo.conversationMessages.values()].some(
        (m) => m.direction === 'inbound' && m.providerMessageId === 'wamid.open-handoff-followup',
      ),
    ).toBe(true);
  });

  it('does not duplicate handoffs or customer/staff messages on webhook delivery and worker retry', async () => {
    const t = await setup();
    await t.authorize();
    await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/r5-human-handoff',
      headers: staffHeaders(),
      payload: { enabled: true },
    });

    const originalMarkEvent = t.repo.markEvent.bind(t.repo);
    let failAfterSideEffects = true;
    t.repo.markEvent = async (eventId, status) => {
      if (t.repo.events.get(eventId)?.source === 'meta' && failAfterSideEffects) {
        failAfterSideEffects = false;
        throw new Error('simulated worker retry after message sends');
      }
      await originalMarkEvent(eventId, status);
    };
    const body = {
      entry: [{
        changes: [{
          value: {
            messages: [{
              id: 'wamid.handoff-retry',
              from: PHONE,
              type: 'text',
              text: { body: 'I need a human' },
            }],
          },
        }],
      }],
    };

    expect((await t.postMeta(body)).statusCode).toBe(500);
    const eventId = [...t.repo.events.values()].find((event) => event.source === 'meta')!.id;
    await t.svc.handler('meta.event', { eventId });
    expect((await t.postMeta(body)).statusCode).toBe(200);
    expect(t.repo.handoffs.size).toBe(1);
    expect(t.repo.conversationMessages.size).toBe(2);
    expect(t.ff.calls.filter((call) => call.url.includes('/messages'))).toHaveLength(1);
  });

  it('pauses and resumes the post-delivery thank-you agent', async () => {
    const t = await setup();
    await t.authorize();

    const paused = await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/l1-thank-you',
      headers: staffHeaders(),
      payload: { enabled: false },
    });
    expect(paused.statusCode).toBe(200);
    await t.postSalla(orderDeliveredBody(1001));
    expect(t.ff.calls.filter((call) => call.url.includes('/messages'))).toHaveLength(0);
    expect(t.repo.thankYouDeliveries.size).toBe(0);

    const resumed = await t.app.inject({
      method: 'PATCH',
      url: '/app-api/v1/agents/l1-thank-you',
      headers: staffHeaders(),
      payload: { enabled: true },
    });
    expect(resumed.statusCode).toBe(200);
    await t.postSalla(orderDeliveredBody(1002));
    const sends = t.ff.calls.filter((call) => call.url.includes('/messages'));
    expect(sends).toHaveLength(1);
    expect(sends[0]!.body.text.body).toBe(THANK_YOU_MESSAGE);
  });

  it('sends a review request only with a valid per-store review link', async () => {
    const t = await setup();
    await t.authorize();
    const headers = staffHeaders();
    const reviewLink = 'https://shop.example/reviews';

    const saved = await t.app.inject({
      method: 'PUT',
      url: '/app-api/v1/agents/l1-thank-you/settings',
      headers,
      payload: { reviewLink },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ success: true, reviewLink });
    const loaded = await t.app.inject({
      method: 'GET',
      url: '/app-api/v1/agents/l1-thank-you/settings',
      headers,
    });
    expect(loaded.json()).toEqual({ reviewLink });

    await t.postSalla(orderDeliveredBody(1003));
    const sentText = t.ff.calls.find((call) => call.url.includes('/messages'))?.body.text.body;
    expect(sentText).toContain(THANK_YOU_MESSAGE);
    expect(sentText).toContain(reviewLink);

    const cleared = await t.app.inject({
      method: 'PUT',
      url: '/app-api/v1/agents/l1-thank-you/settings',
      headers,
      payload: { reviewLink: '' },
    });
    expect(cleared.json()).toMatchObject({ success: true, reviewLink: null });
    await t.postSalla(orderDeliveredBody(1004));
    const sends = t.ff.calls.filter((call) => call.url.includes('/messages'));
    expect(sends).toHaveLength(2);
    expect(sends[1]!.body.text.body).toBe(THANK_YOU_MESSAGE);
    expect(sends[1]!.body.text.body).not.toContain('https://');
  });

  it('rejects non-HTTPS review links', async () => {
    const t = await setup();
    await t.authorize();
    const response = await t.app.inject({
      method: 'PUT',
      url: '/app-api/v1/agents/l1-thank-you/settings',
      headers: staffHeaders(),
      payload: { reviewLink: 'http://shop.example/reviews' },
    });
    expect(response.statusCode).toBe(400);
    expect(await t.repo.getThankYouReviewLink(1)).toBeNull();
  });

  it('does not resend the post-delivery message for the same order across webhook retries', async () => {
    const t = await setup();
    await t.authorize();

    await t.postSalla(orderDeliveredBody(1005, 'delivered', '2026-11-24 12:00:00'));
    await t.postSalla(orderDeliveredBody(1005, 'delivered', '2026-11-24 12:01:00'));

    expect(t.ff.calls.filter((call) => call.url.includes('/messages'))).toHaveLength(1);
    expect(t.repo.thankYouDeliveries.get('1:l1-thank-you:1005')).toBe('sent');
  });

  it('does not resend if a worker retries after WhatsApp accepted the message', async () => {
    const t = await setup();
    await t.authorize();
    const finish = t.repo.finishThankYouDelivery.bind(t.repo);
    let failOnce = true;
    t.repo.finishThankYouDelivery = async (storeId, orderId, status) => {
      if (status === 'sent' && failOnce) {
        failOnce = false;
        throw new Error('simulated delivery status write failure');
      }
      await finish(storeId, orderId, status);
    };

    const failedAttempt = await t.postSalla(orderDeliveredBody(1006));
    expect(failedAttempt.statusCode).toBe(500);
    const eventId = [...t.repo.events.values()].find((event) => event.event === 'order.status.updated')!.id;
    await t.svc.handler('salla.event', { eventId });

    expect(t.ff.calls.filter((call) => call.url.includes('/messages'))).toHaveLength(1);
  });

  it('serves the dashboard with the maintained agent-toggle module', async () => {
    const t = await setup();
    const response = await t.app.inject({ method: 'GET', url: '/' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('<script type="module" src="/ui/agent-toggles.js"></script>');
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
