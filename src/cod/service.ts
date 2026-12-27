import type { CodFlowRow, Repo } from '../db/types.js';
import { normalizePhone, type FieldCrypto } from '../lib/crypto.js';
import { ActionNotRunError, type AgentActions } from '../core/actions.js';
import type { Logger } from '../logger.js';
import { readCodOrder } from '../salla/payload.js';
import {
  parseButtonId,
  RecipientNotAllowedError,
} from '../whatsapp/client.js';
import { codManifest } from './manifest.js';
import { nextState } from './stateMachine.js';

const MS_PER_DAY = 24 * 3600 * 1000;
const DEFAULT_RETENTION_DAYS = 90;
const RESEND_AFTER_MS = 15 * 60 * 1000;

/** Outcome returned by {@link CodService.onOrderCreated}. */
export type CodOrderResult =
  | 'started'
  | 'not_cod'
  | 'duplicate'
  | 'no_phone'
  | 'unreadable'
  | 'not_allowed'
  /** Kill switch or limit. The order reaches the staff call list after the timeout. */
  | 'not_sent';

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
  actions: AgentActions;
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
      const waId = await this.d.actions.sendCodButtons({
        storeId,
        agentId: codManifest.id,
        target: `flow:${flow.id}`,
        shopperHash: this.d.crypto.hashPhone(phone),
      }, {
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
      const notRun = err instanceof ActionNotRunError;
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
          result: notAllowed ? 'blocked_by_allowlist' : notRun ? err.reason : 'send_failed',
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
          reason: notAllowed ? 'allowlist' : notRun ? err.reason : 'send_failed',
        },
        'cod confirmation not sent',
      );

      if (notAllowed) {
        return 'not_allowed';
      }
      // Trying again in a few seconds would not help.
      if (notRun) return 'not_sent';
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
      try {
        await this.sendAnswerToSalla(flow, answer);
      } catch (err: unknown) {
        if (!(err instanceof ActionNotRunError)) throw err;
        // The answer is saved. resendAnswers() tells Salla once actions are allowed again.
        this.d.log.warn({ flowId: flow.id, reason: err.reason }, 'cod answer saved but not sent to salla yet');
        return answer;
      }
      await this.safeReply(
        flow,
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
  ): Promise<'saved' | 'not_on_list' | 'salla_failed' | 'stopped'> {
    const flow = await this.d.repo.getCodFlow(flowId);
    if (!flow || flow.storeId !== storeId || flow.state !== 'unconfirmed') return 'not_on_list';
    if (!(await this.d.repo.transitionCodFlow(flow.id, 'unconfirmed', answer, { closed: true }))) {
      return 'not_on_list';
    }
    let result: 'saved' | 'salla_failed' | 'stopped' = 'saved';
    try {
      await this.sendAnswerToSalla(flow, answer, actor);
    } catch (err: unknown) {
      result = err instanceof ActionNotRunError ? 'stopped' : 'salla_failed';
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

  private async sendAnswerToSalla(flow: CodFlowRow, answer: CodAnswer, staff?: string): Promise<void> {
    const ctx = { storeId: flow.storeId, agentId: codManifest.id, target: `flow:${flow.id}`, staff };
    // One Rule safety invariant: never cancel a Salla order automatically; tag for review only.
    const tag = answer === 'confirmed' ? this.d.confirmedTag : this.d.cancelRequestedTag;
    await this.d.actions.addOrderTag(ctx, flow.sallaOrderId, tag);
    if (answer === 'confirmed' && this.d.confirmedStatusSlug) {
      await this.d.actions.markOrderConfirmed(ctx, flow.sallaOrderId, this.d.confirmedStatusSlug);
    }
    await this.d.repo.markCodFlowSynced(flow.id);
  }

  /**
   * Tells Salla about saved answers it does not know yet, for example after a kill switch or a
   * long Salla outage. Waits until the normal job retries are over, and gives up after 7 days.
   */
  async resendAnswers(now: Date = new Date()): Promise<void> {
    const flows = await this.d.repo.listUnsyncedCodFlows(
      new Date(now.getTime() - RESEND_AFTER_MS),
      new Date(now.getTime() - 7 * MS_PER_DAY),
    );
    for (const flow of flows) {
      try {
        // Asked first, so that a switched-off agent does not fill the audit log.
        if (!(await this.d.actions.isRunning(flow.storeId, codManifest.id))) continue;
        await this.sendAnswerToSalla(flow, flow.state === 'confirmed' ? 'confirmed' : 'cancel_requested');
        this.d.log.info({ flowId: flow.id, storeId: flow.storeId }, 'saved cod answer sent to salla');
      } catch (err: unknown) {
        this.d.log.warn(
          { flowId: flow.id, storeId: flow.storeId, errorName: err instanceof Error ? err.name : 'UnknownError' },
          'saved cod answer still not in salla',
        );
      }
    }
  }

  private async safeReply(flow: CodFlowRow, to: string, text: string): Promise<void> {
    try {
      await this.d.actions.sendText(
        { storeId: flow.storeId, agentId: codManifest.id, target: `flow:${flow.id}` },
        to,
        text,
      );
    } catch (err: unknown) {
      this.d.log.warn(
        { reason: err instanceof Error ? err.name : 'UnknownError' },
        'reply not sent',
      );
    }
  }
}
