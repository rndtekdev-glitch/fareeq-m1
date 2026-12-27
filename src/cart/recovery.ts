import type { AgentActions } from '../core/actions.js';
import { ActionNotRunError } from '../core/actions.js';
import type { FieldCrypto } from '../lib/crypto.js';
import type { Logger } from '../logger.js';
import type { CartRecoveryAttempt, Repo } from '../db/types.js';
import { CART_AGENT_ID } from '../agents/manifests.js';

/** Dependencies for the cart recovery service. */
export interface CartRecoveryDeps {
  repo: Repo;
  crypto: FieldCrypto;
  actions: AgentActions;
  log: Logger;
  /** Global env kill switch: when true, no cart recovery message ever goes out. */
  killSwitch: boolean;
}

/** Why a scheduled cart recovery attempt was not sent. */
export type CartRecoveryOutcome =
  | 'scheduled'
  | 'deferred_quiet_hours'
  | 'sent'
  | 'cancelled_disabled'
  | 'cancelled_kill_switch'
  | 'cancelled_no_consent'
  | 'cancelled_order_placed'
  | 'cancelled_already_sent'
  | 'skipped_duplicate'
  | 'skipped_no_phone';

/**
 * Riyadh is UTC+3 all year (no DST). Quiet hours are 22:00–09:00 local.
 * If `now` falls inside that window, returns the next 09:00 Riyadh time in UTC.
 * Otherwise returns `now`.
 */
export function nextAllowedSendTime(now: Date): Date {
  const RIYADH_OFFSET_MS = 3 * 3600 * 1000;
  const riyadh = new Date(now.getTime() + RIYADH_OFFSET_MS);
  const hour = riyadh.getUTCHours();
  if (hour >= 9 && hour < 22) return now;
  const year = riyadh.getUTCFullYear();
  const month = riyadh.getUTCMonth();
  const day = riyadh.getUTCDate();
  const addDay = hour >= 22 ? 1 : 0;
  const nineRiyadhUtc = Date.UTC(year, month, day + addDay, 9, 0, 0);
  return new Date(nineRiyadhUtc - RIYADH_OFFSET_MS);
}

/**
 * R2 cart recovery with v1 safeguards:
 *   - per-store on/off (default off),
 *   - global env kill switch,
 *   - +N minute delay with Riyadh quiet-hours defer,
 *   - PDPL marketing consent check (cart recovery only; COD is transactional),
 *   - one message per cart ever.
 */
export class CartRecoveryService {
  constructor(private readonly d: CartRecoveryDeps) {}

  /** Called when an abandoned.cart webhook arrives. Schedules a delivery attempt, or skips. */
  async onAbandonedCart(input: {
    storeId: number;
    cartId: string;
    phone: string | null;
    customerName: string;
    now: Date;
  }): Promise<CartRecoveryOutcome> {
    const { storeId, cartId, phone, customerName, now } = input;
    if (this.d.killSwitch) {
      this.d.log.info({ storeId, cartId }, 'cart recovery blocked by global kill switch');
      return 'cancelled_kill_switch';
    }
    const settings = await this.d.repo.getCartRecoverySettings(storeId);
    if (!settings.enabled) {
      this.d.log.info({ storeId }, `cart recovery disabled for store ${storeId}`);
      return 'cancelled_disabled';
    }
    if (!phone) {
      this.d.log.warn({ storeId, cartId }, 'abandoned cart has no usable phone; skipping');
      return 'skipped_no_phone';
    }
    const scheduledFor = new Date(now.getTime() + settings.delayMinutes * 60_000);
    const created = await this.d.repo.createCartRecoveryAttempt({
      storeId,
      cartId,
      phoneEnc: this.d.crypto.encrypt(phone),
      phoneHash: this.d.crypto.hashPhone(phone),
      customerNameEnc: this.d.crypto.encrypt(customerName),
      scheduledFor,
    });
    if (!created) {
      this.d.log.info({ storeId, cartId }, 'cart recovery already scheduled; ignoring duplicate');
      return 'skipped_duplicate';
    }
    return 'scheduled';
  }

  /** Called on order.created: cancels any pending recovery for the same cart. */
  async onOrderCreated(storeId: number, cartId: string | null, now: Date): Promise<void> {
    if (!cartId) return;
    await this.d.repo.markCartRecoveryOrderPlaced(storeId, cartId, now);
  }

  /**
   * Delivers one scheduled attempt. Re-checks every safeguard. Either sends and
   * records `cart_recovery_sent_at`, cancels with a reason, or defers for quiet hours.
   */
  async deliver(input: { storeId: number; cartId: string; now: Date }): Promise<CartRecoveryOutcome> {
    const { storeId, cartId, now } = input;
    const attempt = await this.d.repo.getCartRecoveryAttempt(storeId, cartId);
    if (!attempt) return 'skipped_duplicate';
    if (attempt.status === 'sent' || attempt.sentAt) return 'cancelled_already_sent';
    if (attempt.status === 'cancelled') return 'cancelled_already_sent';

    if (this.d.killSwitch) {
      await this.d.repo.markCartRecoveryCancelled(storeId, cartId, 'kill_switch');
      this.d.log.info({ storeId, cartId }, 'cart recovery blocked by global kill switch');
      return 'cancelled_kill_switch';
    }
    const settings = await this.d.repo.getCartRecoverySettings(storeId);
    if (!settings.enabled) {
      await this.d.repo.markCartRecoveryCancelled(storeId, cartId, 'disabled');
      this.d.log.info({ storeId }, `cart recovery disabled for store ${storeId}`);
      return 'cancelled_disabled';
    }
    if (attempt.orderPlacedAt) {
      await this.d.repo.markCartRecoveryCancelled(storeId, cartId, 'order_placed');
      this.d.log.info({ storeId, cartId }, 'cart recovered via order before delay; cancelled');
      return 'cancelled_order_placed';
    }
    if (!attempt.phoneHash || !attempt.phoneEnc) {
      await this.d.repo.markCartRecoveryCancelled(storeId, cartId, 'no_phone');
      return 'skipped_no_phone';
    }
    const hasConsent = await this.d.repo.hasMarketingConsent(storeId, attempt.phoneHash);
    if (!hasConsent) {
      await this.d.repo.markCartRecoveryCancelled(storeId, cartId, 'no_consent');
      this.d.log.info({ storeId, cartId }, 'no consent');
      return 'cancelled_no_consent';
    }
    const allowedAt = nextAllowedSendTime(now);
    if (allowedAt.getTime() > now.getTime()) {
      await this.d.repo.deferCartRecovery(storeId, cartId, allowedAt);
      this.d.log.info(
        { storeId, cartId, allowedAt: allowedAt.toISOString() },
        'cart recovery send falls in Riyadh quiet hours; deferred to 09:00',
      );
      return 'deferred_quiet_hours';
    }

    const phone = this.d.crypto.decrypt(attempt.phoneEnc);
    const customerName = attempt.customerNameEnc
      ? this.d.crypto.decrypt(attempt.customerNameEnc)
      : 'Customer';
    const msg = `مرحباً ${customerName}، لقد تركت بعض المنتجات في سلة التسوق الخاصة بك. هل تريد إكمال طلبك؟`;
    try {
      await this.d.actions.sendText(
        {
          storeId,
          agentId: CART_AGENT_ID,
          target: `cart:${cartId}`,
          shopperHash: attempt.phoneHash,
        },
        phone,
        msg,
      );
    } catch (err: unknown) {
      if (err instanceof ActionNotRunError) {
        await this.d.repo.markCartRecoveryCancelled(storeId, cartId, `refused:${err.reason}`);
        this.d.log.warn({ storeId, cartId, reason: err.reason }, 'cart recovery refused by action gate');
        return 'cancelled_already_sent';
      }
      throw err;
    }
    await this.d.repo.markCartRecoverySent(storeId, cartId, now);
    await this.d.repo.audit({
      storeId,
      actor: `agent:${CART_AGENT_ID}`,
      action: 'cart.recovery.sent',
      result: 'success',
    });
    return 'sent';
  }

  /** Processes every attempt whose `scheduledFor <= now` and status is `scheduled`. */
  async deliverDue(now: Date): Promise<CartRecoveryOutcome[]> {
    const due = await this.d.repo.listDueCartRecoveryAttempts(now);
    const results: CartRecoveryOutcome[] = [];
    for (const attempt of due) {
      results.push(await this.deliver({ storeId: attempt.storeId, cartId: attempt.cartId, now }));
    }
    return results;
  }
}

/** Shape stored in the attempt row. Phone/name encrypted; hash is keyed. */
export type { CartRecoveryAttempt };
