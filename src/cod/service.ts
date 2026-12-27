import type { CodFlowRow, Repo } from '../db/types.js';
import { normalizePhone, type FieldCrypto } from '../lib/crypto.js';
import type { Logger } from '../logger.js';
import type { SallaClient } from '../salla/client.js';
import { readCodOrder } from '../salla/payload.js';
import {
  parseButtonId,
  RecipientNotAllowedError,
  type WhatsAppClient,
} from '../whatsapp/client.js';
import { nextState } from './stateMachine.js';

const MS_PER_DAY = 24 * 3600 * 1000;
const DEFAULT_RETENTION_DAYS = 90;

/** Outcome returned by {@link CodService.onOrderCreated}. */
export type CodOrderResult =
  | 'started'
  | 'not_cod'
  | 'duplicate'
  | 'no_phone'
  | 'unreadable'
  | 'not_allowed';

/** Outcome returned by {@link CodService.onButtonReply}. */
export type CodButtonReplyResult = 'confirmed' | 'cancel_requested' | 'ignored';

/** What the customer decided about a COD order. */
export type CodAnswer = 'confirmed' | 'cancel_requested';

/** Inbound WhatsApp interactive button reply payload handled by {@link CodService}. */
export interface CodButtonReplyInput {
  from: string;
  buttonId: string;
}

/**
 * Dependencies injected into {@link CodService}.
 */
export interface CodServiceDeps {
  repo: Repo;
  crypto: FieldCrypto;
  salla: SallaClient;
  wa: WhatsAppClient;
  log: Logger;
  confirmedTag: string;
  cancelRequestedTag: string;
  confirmedStatusSlug: string;
  retentionDays?: number;
}

/**
 * Deterministic orchestrator for the R1 Cash-on-Delivery (COD) confirmation workflow:
 * - `order.created` (COD) -> persist encrypted flow -> send WhatsApp buttons -> `awaiting`
 * - Shopper `confirm` tap -> add Salla tag (and optional status) -> `confirmed`
 * - Shopper `cancel` tap -> add `cancel_requested` tag only (never cancels order directly)
 */
export class CodService {
  constructor(private readonly d: CodServiceDeps) {}

  /**
   * Starts a COD confirmation flow when a Salla `order.created` webhook arrives.
   * Encrypts customer PII at rest and enforces WhatsApp allowlist guards during dispatch.
   *
   * @param storeId - Internal store ID owning the order.
   * @param data - Unparsed `body.data` payload from the Salla webhook.
   * @returns Outcome status describing whether the flow started or why it was skipped.
   */
  async onOrderCreated(storeId: number, data: unknown): Promise<CodOrderResult> {
    const order = readCodOrder(data);
    if (!order) {
      return 'unreadable';
    }
    if (!order.isCod) {
      return 'not_cod';
    }

    const phone = normalizePhone(order.phoneRaw, order.phoneCountryCode);
    if (!phone) {
      try {
        await this.d.repo.audit({
          storeId,
          actor: 'agent',
          action: 'cod.start',
          target: `order:${order.orderId}`,
          result: 'no_phone',
        });
      } catch (err: unknown) {
        this.d.log.error(
          {
            storeId,
            errorName: err instanceof Error ? err.name : 'UnknownError',
          },
          'failed to audit missing phone for cod order',
        );
        throw err;
      }
      return 'no_phone';
    }

    let flow: Awaited<ReturnType<Repo['createCodFlow']>>;
    try {
      const retentionDays = this.d.retentionDays ?? DEFAULT_RETENTION_DAYS;
      flow = await this.d.repo.createCodFlow({
        storeId,
        sallaOrderId: order.orderId,
        orderRef: order.orderRef,
        totalAmount: order.totalAmount,
        currency: order.currency,
        state: 'new',
        phoneEnc: this.d.crypto.encrypt(phone),
        phoneHash: this.d.crypto.hashPhone(phone),
        firstNameEnc: order.firstName ? this.d.crypto.encrypt(String(order.firstName)) : null,
        deleteAfter: new Date(Date.now() + retentionDays * MS_PER_DAY),
      });
    } catch (err: unknown) {
      this.d.log.error(
        {
          storeId,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'failed to create cod flow',
      );
      throw err;
    }

    if (!flow) {
      // A flow still in `new` means an earlier attempt failed to send: this is the retry.
      const existing = await this.d.repo.getCodFlowByOrder(storeId, order.orderId);
      if (existing?.state !== 'new') {
        return 'duplicate';
      }
      flow = existing;
    }

    try {
      const waId = await this.d.wa.sendCodConfirmation({
        to: phone,
        flowId: flow.id,
        orderRef: order.orderRef ?? order.orderId,
        totalText:
          order.totalAmount !== null
            ? `${order.totalAmount} ${order.currency ?? ''}`.trim()
            : '-',
        firstName: order.firstName ? String(order.firstName) : null,
      });

      const awaitingState = nextState('new', 'template_sent');
      if (!awaitingState) {
        throw new Error('Invalid COD state transition from new on template_sent');
      }

      await this.d.repo.transitionCodFlow(flow.id, 'new', awaitingState, {
        waMessageId: waId ?? undefined,
      });
      await this.d.repo.audit({
        storeId,
        actor: 'agent',
        action: 'cod.send_confirmation',
        target: `flow:${flow.id}`,
        result: 'ok',
      });
      this.d.log.info({ flowId: flow.id }, 'cod confirmation sent');
      return 'started';
    } catch (err: unknown) {
      const notAllowed = err instanceof RecipientNotAllowedError;
      try {
        // Only a blocked number is final. Other failures stay `new` so the job retry sends again.
        if (notAllowed) {
          await this.d.repo.transitionCodFlow(flow.id, 'new', 'skipped', { closed: true });
        }
        await this.d.repo.audit({
          storeId,
          actor: 'agent',
          action: 'cod.send_confirmation',
          target: `flow:${flow.id}`,
          result: notAllowed ? 'blocked_by_allowlist' : 'send_failed',
        });
      } catch (auditErr: unknown) {
        this.d.log.error(
          {
            flowId: flow.id,
            errorName: auditErr instanceof Error ? auditErr.name : 'UnknownError',
          },
          'failed to record unsent cod confirmation',
        );
      }

      this.d.log.warn(
        {
          flowId: flow.id,
          reason: notAllowed ? 'allowlist' : 'send_failed',
        },
        'cod confirmation not sent',
      );

      if (notAllowed) {
        return 'not_allowed';
      }
      throw err;
    }
  }

  /**
   * Handles an inbound WhatsApp quick-reply or interactive button tap from a shopper.
   * Verifies sender phone ownership via HMAC hash before applying a compare-and-set
   * state transition and updating the order in Salla.
   *
   * @param reply - Inbound sender digits and button identifier (`cod:<action>:<flowId>`).
   * @returns Outcome describing whether the order was confirmed, marked cancel-requested, or ignored.
   */
  async onButtonReply(reply: CodButtonReplyInput): Promise<CodButtonReplyResult> {
    const parsed = parseButtonId(reply.buttonId);
    if (!parsed) {
      return 'ignored';
    }

    try {
      const flow = await this.d.repo.getCodFlow(parsed.flowId);
      // Security: sender phone hash must match the flow's recipient hash to prevent forged button IDs.
      if (!flow || flow.phoneHash !== this.d.crypto.hashPhone(reply.from)) {
        return 'ignored';
      }

      const seenState = flow.state;
      const event = parsed.action === 'confirm' ? 'shopper_confirm' : 'shopper_cancel';
      const answeredState = parsed.action === 'confirm' ? 'confirmed' : 'cancel_requested';
      // The answer is saved before Salla is called. If Salla failed, the retry resumes here.
      const resumesSync = flow.state === answeredState && !flow.sallaSynced;
      const targetState = resumesSync ? answeredState : nextState(flow.state, event);
      if (!targetState) {
        return 'ignored';
      }

      if (!resumesSync) {
        const wonTransition = await this.d.repo.transitionCodFlow(
          flow.id,
          flow.state,
          targetState,
          { closed: true },
        );
        if (!wonTransition) {
          // The reminder job may have moved the order just now. Its new state still takes an answer.
          const fresh = await this.d.repo.getCodFlow(flow.id);
          const moved = fresh && fresh.state !== seenState && nextState(fresh.state, event);
          return moved ? await this.onButtonReply(reply) : 'ignored';
        }
      }

      const answer = targetState === 'confirmed' ? 'confirmed' : 'cancel_requested';
      await this.sendAnswerToSalla(flow, answer);
      await this.safeReply(
        reply.from,
        answer === 'confirmed'
          ? 'تم تأكيد طلبك، شكراً لك ✅'
          : 'وصلنا طلب الإلغاء، وبيتواصل معك المتجر قريباً.',
      );

      await this.d.repo.audit({
        storeId: flow.storeId,
        actor: 'agent',
        action: `cod.${targetState}`,
        target: `flow:${flow.id}`,
        result: 'ok',
      });
      this.d.log.info({ flowId: flow.id, state: targetState }, 'cod flow closed');
      return targetState === 'confirmed' ? 'confirmed' : 'cancel_requested';
    } catch (err: unknown) {
      this.d.log.error(
        {
          flowId: parsed.flowId,
          action: parsed.action,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'failed to process cod button reply',
      );
      throw err;
    }
  }

  /**
   * Saves what staff heard on the phone for an order on the staff call list.
   * If Salla fails, the order goes back on the list so that staff can try again.
   */
  async resolveByStaff(
    storeId: number,
    flowId: number,
    answer: CodAnswer,
    actor: string,
  ): Promise<'saved' | 'not_on_list' | 'salla_failed'> {
    const flow = await this.d.repo.getCodFlow(flowId);
    if (!flow || flow.storeId !== storeId || flow.state !== 'unconfirmed') return 'not_on_list';
    if (!(await this.d.repo.transitionCodFlow(flow.id, 'unconfirmed', answer, { closed: true }))) {
      return 'not_on_list';
    }
    let result: 'saved' | 'salla_failed' = 'saved';
    try {
      await this.sendAnswerToSalla(flow, answer);
    } catch (err: unknown) {
      result = 'salla_failed';
      await this.d.repo.transitionCodFlow(flow.id, answer, 'unconfirmed');
      this.d.log.warn(
        { flowId, storeId, errorName: err instanceof Error ? err.name : 'UnknownError' },
        'staff answer not saved in Salla; order is back on the call list',
      );
    }
    await this.d.repo.audit({
      storeId,
      actor,
      action: `cod.staff_${answer}`,
      target: `flow:${flow.id}`,
      result: result === 'saved' ? 'ok' : result,
    });
    return result;
  }

  private async sendAnswerToSalla(flow: CodFlowRow, answer: CodAnswer): Promise<void> {
    // One Rule safety invariant: never cancel a Salla order automatically; tag for review only.
    const tag = answer === 'confirmed' ? this.d.confirmedTag : this.d.cancelRequestedTag;
    await this.d.salla.addOrderTag(flow.storeId, flow.sallaOrderId, tag);
    if (answer === 'confirmed' && this.d.confirmedStatusSlug) {
      await this.d.salla.updateOrderStatus(flow.storeId, flow.sallaOrderId, this.d.confirmedStatusSlug);
    }
    await this.d.repo.markCodFlowSynced(flow.id);
  }

  private async safeReply(to: string, text: string): Promise<void> {
    try {
      await this.d.wa.sendText(to, text);
    } catch (err: unknown) {
      this.d.log.warn(
        { reason: err instanceof Error ? err.name : 'UnknownError' },
        'reply not sent',
      );
    }
  }
}
