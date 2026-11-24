// The COD agent for M1. Fixed code paths; no LLM in M1.
//  order.created (COD) -> create flow -> send WhatsApp buttons -> awaiting
//  button "confirm"    -> tag (and optional status) in Salla  -> confirmed
//  button "cancel"     -> tag "cancel requested" only (never cancels; approval queue comes in M2)
import type { Repo } from '../db/types.js';
import { normalizePhone, type FieldCrypto } from '../lib/crypto.js';
import type { Logger } from '../logger.js';
import type { SallaClient } from '../salla/client.js';
import { readCodOrder } from '../salla/payload.js';
import { parseButtonId, RecipientNotAllowedError, type WhatsAppClient } from '../whatsapp/client.js';
import { nextState } from './stateMachine.js';

export interface CodServiceDeps {
  repo: Repo; crypto: FieldCrypto; salla: SallaClient; wa: WhatsAppClient; log: Logger;
  confirmedTag: string; cancelRequestedTag: string; confirmedStatusSlug: string;
  retentionDays?: number;
}

const DAY = 24 * 3600 * 1000;

export class CodService {
  constructor(private readonly d: CodServiceDeps) {}

  async onOrderCreated(storeId: number, data: unknown): Promise<'started' | 'not_cod' | 'duplicate' | 'no_phone' | 'unreadable' | 'not_allowed'> {
    const o = readCodOrder(data);
    if (!o) return 'unreadable';
    if (!o.isCod) return 'not_cod';
    const phone = normalizePhone(o.phoneRaw, o.phoneCountryCode);
    if (!phone) {
      await this.d.repo.audit({ storeId, actor: 'agent', action: 'cod.start', target: `order:${o.orderId}`, result: 'no_phone' });
      return 'no_phone';
    }
    const flow = await this.d.repo.createCodFlow({
      storeId, sallaOrderId: o.orderId, orderRef: o.orderRef, totalAmount: o.totalAmount, currency: o.currency,
      state: 'new', phoneEnc: this.d.crypto.encrypt(phone), phoneHash: this.d.crypto.hashPhone(phone),
      firstNameEnc: o.firstName ? this.d.crypto.encrypt(String(o.firstName)) : null,
      deleteAfter: new Date(Date.now() + (this.d.retentionDays ?? 90) * DAY),
    });
    if (!flow) return 'duplicate';

    try {
      const waId = await this.d.wa.sendCodConfirmation({
        to: phone, flowId: flow.id, orderRef: o.orderRef ?? o.orderId,
        totalText: o.totalAmount !== null ? `${o.totalAmount} ${o.currency ?? ''}`.trim() : '-',
        firstName: o.firstName ? String(o.firstName) : null,
      });
      await this.d.repo.transitionCodFlow(flow.id, 'new', nextState('new', 'template_sent')!, { waMessageId: waId ?? undefined });
      await this.d.repo.audit({ storeId, actor: 'agent', action: 'cod.send_confirmation', target: `flow:${flow.id}`, result: 'ok' });
      this.d.log.info({ flowId: flow.id }, 'cod confirmation sent');
      return 'started';
    } catch (err) {
      const notAllowed = err instanceof RecipientNotAllowedError;
      await this.d.repo.transitionCodFlow(flow.id, 'new', 'skipped', { closed: true });
      await this.d.repo.audit({ storeId, actor: 'agent', action: 'cod.send_confirmation', target: `flow:${flow.id}`, result: notAllowed ? 'blocked_by_allowlist' : 'send_failed' });
      this.d.log.warn({ flowId: flow.id, reason: notAllowed ? 'allowlist' : 'send_failed' }, 'cod confirmation not sent');
      if (notAllowed) return 'not_allowed';
      throw err;
    }
  }

  async onButtonReply(r: { from: string; buttonId: string }): Promise<'confirmed' | 'cancel_requested' | 'ignored'> {
    const parsed = parseButtonId(r.buttonId);
    if (!parsed) return 'ignored';
    const flow = await this.d.repo.getCodFlow(parsed.flowId);
    // The button must come from the same phone the flow was sent to (prevents forged button ids).
    if (!flow || flow.phoneHash !== this.d.crypto.hashPhone(r.from)) return 'ignored';

    const event = parsed.action === 'confirm' ? 'shopper_confirm' : 'shopper_cancel';
    const to = nextState(flow.state, event);
    if (!to) return 'ignored'; // already handled, or not allowed in this state
    const won = await this.d.repo.transitionCodFlow(flow.id, flow.state, to, { closed: true });
    if (!won) return 'ignored'; // a duplicate delivery got there first

    if (to === 'confirmed') {
      await this.d.salla.addOrderTag(flow.storeId, flow.sallaOrderId, this.d.confirmedTag);
      if (this.d.confirmedStatusSlug) await this.d.salla.updateOrderStatus(flow.storeId, flow.sallaOrderId, this.d.confirmedStatusSlug);
      await this.safeReply(r.from, 'تم تأكيد طلبك، شكراً لك ✅');
    } else {
      await this.d.salla.addOrderTag(flow.storeId, flow.sallaOrderId, this.d.cancelRequestedTag);
      await this.safeReply(r.from, 'وصلنا طلب الإلغاء، وبيتواصل معك المتجر قريباً.');
    }
    await this.d.repo.audit({ storeId: flow.storeId, actor: 'agent', action: `cod.${to}`, target: `flow:${flow.id}`, result: 'ok' });
    this.d.log.info({ flowId: flow.id, state: to }, 'cod flow closed');
    return to === 'confirmed' ? 'confirmed' : 'cancel_requested';
  }

  private async safeReply(to: string, text: string) {
    try { await this.d.wa.sendText(to, text); } catch (err) { this.d.log.warn({ reason: (err as Error).name }, 'reply not sent'); }
  }
}
