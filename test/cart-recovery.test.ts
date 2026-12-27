// R2 cart recovery with v1 safeguards:
// per-store off-switch, global env kill switch, +30-minute delay with Riyadh quiet
// hours, PDPL marketing consent, one message per cart ever.
import { describe, expect, it } from 'vitest';
import { CartRecoveryService, nextAllowedSendTime } from '../src/cart/recovery.js';
import { CART_AGENT_ID } from '../src/agents/manifests.js';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { InlineQueue } from '../src/queue/queue.js';
import { buildServices } from '../src/app.js';
import { DEMO, PHONE, fakeFetch, json, silentLog, testConfig } from './helpers.js';

const CART_ID = 'cart-777';

async function setup(over: Record<string, string> = {}) {
  const cfg = testConfig(over);
  const repo = new MemoryRepo();
  let sendCount = 0;
  const ff = fakeFetch([
    {
      match: (u) => u.includes('/messages'),
      reply: () => json({ messages: [{ id: `wamid.cart-${++sendCount}` }] }),
    },
  ]);
  const queue = new InlineQueue();
  const svc = buildServices(cfg, repo, silentLog(), queue, { fetchFn: ff.fn, sleep: async () => {} });
  queue.setHandler(svc.handler);
  const store = await repo.upsertStore(DEMO);
  const phoneHash = svc.crypto.hashPhone(PHONE);
  return {
    cfg,
    repo,
    store,
    svc,
    phoneHash,
    sent: () => ff.calls.filter((c) => c.url.includes('/messages')).map((c) => ({ to: c.body?.to, text: c.body?.text?.body })),
  };
}

/** A weekday at 14:00 Riyadh (= 11:00 UTC) — well inside allowed send hours. */
const DAYTIME = new Date('2026-12-01T11:00:00Z');

describe('CartRecoveryService', () => {
  it('off by default: disabled store logs and sends nothing', async () => {
    const t = await setup();
    const outcome = await t.svc.cartRecovery.onAbandonedCart({
      storeId: t.store.id, cartId: CART_ID, phone: PHONE, customerName: 'Sara', now: DAYTIME,
    });
    expect(outcome).toBe('cancelled_disabled');
    expect(t.sent()).toEqual([]);
    expect(t.repo.cartRecoveryAttempts.size).toBe(0);
  });

  it('global env kill switch blocks every cart message', async () => {
    const t = await setup({ CART_RECOVERY_KILL_SWITCH: 'true' });
    await t.repo.setCartRecoverySettings(t.store.id, { enabled: true });
    await t.repo.setMarketingConsent(t.store.id, t.phoneHash, true);
    const outcome = await t.svc.cartRecovery.onAbandonedCart({
      storeId: t.store.id, cartId: CART_ID, phone: PHONE, customerName: 'Sara', now: DAYTIME,
    });
    expect(outcome).toBe('cancelled_kill_switch');
    expect(t.sent()).toEqual([]);
  });

  it('defers a send that falls inside Riyadh quiet hours (22:00–09:00)', async () => {
    const t = await setup();
    await t.repo.setCartRecoverySettings(t.store.id, { enabled: true, delayMinutes: 30 });
    await t.repo.setMarketingConsent(t.store.id, t.phoneHash, true);

    // 20:50 Riyadh = 17:50 UTC. +30 min -> 21:20 Riyadh? Actually we schedule from now + 30,
    // but quiet-hours defer applies at deliver time. Use a scheduled time of 23:00 Riyadh.
    const schedAt = new Date(Date.UTC(2026, 11, 1, 20, 0, 0)); // 23:00 Riyadh
    const scheduleResult = await t.svc.cartRecovery.onAbandonedCart({
      storeId: t.store.id, cartId: CART_ID, phone: PHONE, customerName: 'Sara',
      now: new Date(schedAt.getTime() - 30 * 60_000),
    });
    expect(scheduleResult).toBe('scheduled');

    const deliverOutcome = await t.svc.cartRecovery.deliver({ storeId: t.store.id, cartId: CART_ID, now: schedAt });
    expect(deliverOutcome).toBe('deferred_quiet_hours');
    expect(t.sent()).toEqual([]);
    const attempt = await t.repo.getCartRecoveryAttempt(t.store.id, CART_ID);
    expect(attempt?.status).toBe('scheduled');
    // Deferred to 09:00 Riyadh = 06:00 UTC next day
    expect(attempt?.scheduledFor.toISOString()).toBe('2026-12-02T06:00:00.000Z');

    // Now simulate the deferred time: send should go.
    const nextDay = new Date('2026-12-02T06:00:00.000Z');
    const second = await t.svc.cartRecovery.deliver({ storeId: t.store.id, cartId: CART_ID, now: nextDay });
    expect(second).toBe('sent');
    expect(t.sent()).toHaveLength(1);
  });

  it('cart → order before the delay cancels the recovery', async () => {
    const t = await setup();
    await t.repo.setCartRecoverySettings(t.store.id, { enabled: true, delayMinutes: 30 });
    await t.repo.setMarketingConsent(t.store.id, t.phoneHash, true);

    await t.svc.cartRecovery.onAbandonedCart({
      storeId: t.store.id, cartId: CART_ID, phone: PHONE, customerName: 'Sara', now: DAYTIME,
    });
    // Order placed before the +30 minute delay elapses.
    await t.svc.cartRecovery.onOrderCreated(t.store.id, CART_ID, new Date(DAYTIME.getTime() + 10 * 60_000));

    const deliverAt = new Date(DAYTIME.getTime() + 30 * 60_000);
    const outcome = await t.svc.cartRecovery.deliver({ storeId: t.store.id, cartId: CART_ID, now: deliverAt });
    expect(outcome).toBe('cancelled_order_placed');
    expect(t.sent()).toEqual([]);
  });

  it('no marketing consent: logs "no consent" and does not send', async () => {
    const t = await setup();
    await t.repo.setCartRecoverySettings(t.store.id, { enabled: true, delayMinutes: 30 });
    // deliberately no setMarketingConsent

    await t.svc.cartRecovery.onAbandonedCart({
      storeId: t.store.id, cartId: CART_ID, phone: PHONE, customerName: 'Sara', now: DAYTIME,
    });
    const outcome = await t.svc.cartRecovery.deliver({
      storeId: t.store.id, cartId: CART_ID, now: new Date(DAYTIME.getTime() + 30 * 60_000),
    });
    expect(outcome).toBe('cancelled_no_consent');
    expect(t.sent()).toEqual([]);
    const attempt = await t.repo.getCartRecoveryAttempt(t.store.id, CART_ID);
    expect(attempt?.status).toBe('cancelled');
    expect(attempt?.cancelReason).toBe('no_consent');
  });

  it('happy path: exactly one message and cart_recovery_sent_at is written', async () => {
    const t = await setup();
    await t.repo.setCartRecoverySettings(t.store.id, { enabled: true, delayMinutes: 30 });
    await t.repo.setMarketingConsent(t.store.id, t.phoneHash, true);

    const sched = await t.svc.cartRecovery.onAbandonedCart({
      storeId: t.store.id, cartId: CART_ID, phone: PHONE, customerName: 'Sara', now: DAYTIME,
    });
    expect(sched).toBe('scheduled');

    const outcome = await t.svc.cartRecovery.deliver({
      storeId: t.store.id, cartId: CART_ID, now: new Date(DAYTIME.getTime() + 30 * 60_000),
    });
    expect(outcome).toBe('sent');
    const attempt = await t.repo.getCartRecoveryAttempt(t.store.id, CART_ID);
    expect(attempt?.status).toBe('sent');
    expect(attempt?.sentAt).not.toBeNull();
    expect(t.sent()).toEqual([
      { to: PHONE, text: 'مرحباً Sara، لقد تركت بعض المنتجات في سلة التسوق الخاصة بك. هل تريد إكمال طلبك؟' },
    ]);

    // A second deliver attempt at the same time is a no-op: never resend.
    const again = await t.svc.cartRecovery.deliver({
      storeId: t.store.id, cartId: CART_ID, now: new Date(DAYTIME.getTime() + 30 * 60_000),
    });
    expect(again).toBe('cancelled_already_sent');
    expect(t.sent()).toHaveLength(1);
  });

  it('duplicate abandoned.cart deliveries still result in one message', async () => {
    const t = await setup();
    await t.repo.setCartRecoverySettings(t.store.id, { enabled: true, delayMinutes: 30 });
    await t.repo.setMarketingConsent(t.store.id, t.phoneHash, true);

    const first = await t.svc.cartRecovery.onAbandonedCart({
      storeId: t.store.id, cartId: CART_ID, phone: PHONE, customerName: 'Sara', now: DAYTIME,
    });
    const second = await t.svc.cartRecovery.onAbandonedCart({
      storeId: t.store.id, cartId: CART_ID, phone: PHONE, customerName: 'Sara', now: new Date(DAYTIME.getTime() + 60_000),
    });
    expect(first).toBe('scheduled');
    expect(second).toBe('skipped_duplicate');

    const outcome = await t.svc.cartRecovery.deliver({
      storeId: t.store.id, cartId: CART_ID, now: new Date(DAYTIME.getTime() + 30 * 60_000),
    });
    expect(outcome).toBe('sent');
    expect(t.sent()).toHaveLength(1);
  });

});

describe('nextAllowedSendTime (Riyadh quiet hours)', () => {
  it('returns the same time at 14:00 Riyadh', () => {
    const t = new Date('2026-12-01T11:00:00Z'); // 14:00 Riyadh
    expect(nextAllowedSendTime(t).toISOString()).toBe(t.toISOString());
  });
  it('defers 23:00 Riyadh to 09:00 next day Riyadh', () => {
    const t = new Date('2026-12-01T20:00:00Z'); // 23:00 Riyadh
    expect(nextAllowedSendTime(t).toISOString()).toBe('2026-12-02T06:00:00.000Z');
  });
  it('defers 03:00 Riyadh to 09:00 the same day Riyadh', () => {
    const t = new Date('2026-12-02T00:00:00Z'); // 03:00 Riyadh Dec 2
    expect(nextAllowedSendTime(t).toISOString()).toBe('2026-12-02T06:00:00.000Z');
  });
});

// Keep the agent id import exported for clarity in log message assertions.
void CART_AGENT_ID;
