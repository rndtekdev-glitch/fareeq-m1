import { z } from 'zod';
import type { ActionState, Repo } from '../db/types.js';
import type { FieldCrypto } from '../lib/crypto.js';
import type { Logger } from '../logger.js';
import type { SallaClient } from '../salla/client.js';
import type { CodButtonsMessage, WhatsAppClient } from '../whatsapp/client.js';
import { addTagTool } from '../agent-tools/salla.order.add_tag.js';
import { sendButtonsTool } from '../agent-tools/whatsapp.send_buttons.js';
import { sendTextTool } from '../agent-tools/whatsapp.send_text.js';
import { isKilled } from './killswitch.js';
import type { Manifest } from './manifest.js';
import { decide, type DecisionReason, type DecisionResult, type ToolPolicy } from './policy.js';

/** Who is acting, for whom, and on what. */
export interface ActionContext {
  storeId: number;
  agentId: string;
  /** For the audit log, e.g. `flow:12`. Never personal data. */
  target?: string;
  /**
   * Set only when we start the conversation (not when we answer the customer).
   * It counts toward the daily message limit for this shopper.
   */
  shopperHash?: string;
  /** Set when a signed-in person pressed the button, e.g. `salla:77`. */
  staff?: string;
  /** Set when staff approved this action request. */
  approvedRequestId?: string;
}

/** Statuses Fareeq must never set by itself. Also checked when the settings are loaded. */
export const FORBIDDEN_STATUS = /cancel|refund|restor|delet/i;

/** The action was not run. `needs_approval` means it now waits in the approval queue. */
export class ActionNotRunError extends Error {
  constructor(readonly reason: DecisionReason | 'needs_approval') {
    super(`action not run: ${reason}`);
    this.name = 'ActionNotRunError';
  }
}

/**
 * Sets the order status after the shopper confirms. Not in the tool registry, so an AI cannot
 * suggest it. It can never cancel or refund an order, whatever the settings say.
 */
export const markConfirmedTool: ToolPolicy = {
  name: 'salla.order.mark_confirmed',
  risk: 'low',
  inputSchema: z.object({
    order_id: z.string().min(1),
    slug: z.string().min(1).refine((slug) => !FORBIDDEN_STATUS.test(slug)),
  }),
  reversible: true,
  moneyRelated: false,
};

/** Sends a customer's voice note to the speech and intent services. */
export const transcribeTool: ToolPolicy = {
  name: 'voice.transcribe',
  risk: 'low',
  inputSchema: z.object({ message_id: z.string().min(1) }),
  reversible: true,
  moneyRelated: false,
};

/**
 * The only way for agents to act on the outside world. Every call checks the kill switches, the
 * policy and the limits, and writes one audit row. If the database is down, nothing is sent.
 */
export class AgentActions {
  private readonly manifests: Map<string, Manifest>;

  constructor(
    private readonly d: {
      repo: Repo;
      crypto: FieldCrypto;
      wa: WhatsAppClient;
      salla: SallaClient;
      log: Logger;
      manifests: Manifest[];
    },
  ) {
    this.manifests = new Map(d.manifests.map((manifest) => [manifest.id, manifest]));
  }

  sendText(ctx: ActionContext, to: string, text: string): Promise<string | null> {
    return this.run(ctx, sendTextTool, { to, text }, () => this.d.wa.sendText(to, text));
  }

  sendCodButtons(ctx: ActionContext, message: CodButtonsMessage): Promise<string | null> {
    return this.run(ctx, sendButtonsTool, codButtonsInput(message), () =>
      this.d.wa.sendCodConfirmation(message),
    );
  }

  /** Asks without acting and without an audit row. The real call checks again. */
  async canSendCodButtons(ctx: ActionContext, message: CodButtonsMessage): Promise<boolean> {
    const state = await this.d.repo.getActionState(ctx.storeId, ctx.agentId, ctx.shopperHash ?? null);
    return this.evaluate(ctx, sendButtonsTool, codButtonsInput(message), state).decision === 'run';
  }

  /** `true` while no kill switch covers this store and agent, and the store is active. */
  async isRunning(storeId: number, agentId: string): Promise<boolean> {
    const state = await this.d.repo.getActionState(storeId, agentId, null);
    return !isKilled(state.killed).killed && state.storeStatus === 'active';
  }

  async addOrderTag(ctx: ActionContext, orderId: string, tag: string): Promise<void> {
    await this.run(ctx, addTagTool, { order_id: orderId, tag_name: tag }, () =>
      this.d.salla.addOrderTag(ctx.storeId, orderId, tag),
    );
  }

  async markOrderConfirmed(ctx: ActionContext, orderId: string, slug: string): Promise<void> {
    await this.run(ctx, markConfirmedTool, { order_id: orderId, slug }, () =>
      this.d.salla.updateOrderStatus(ctx.storeId, orderId, slug),
    );
  }

  transcribe(ctx: ActionContext, messageId: string, work: () => Promise<string>): Promise<string> {
    return this.run(ctx, transcribeTool, { message_id: messageId }, work);
  }

  /** Runs one action through the gate. Prefer the named methods above. */
  async run<T>(ctx: ActionContext, tool: ToolPolicy, input: unknown, execute: () => Promise<T>): Promise<T> {
    const { auditId, decision } = await this.d.repo.beginAction(
      {
        storeId: ctx.storeId,
        agentId: ctx.agentId,
        actor: ctx.staff ?? `agent:${ctx.agentId}`,
        tool: tool.name,
        target: ctx.target ?? null,
        shopperHash: ctx.shopperHash ?? null,
        actionRequestId: ctx.approvedRequestId ?? null,
      },
      (state) => this.evaluate(ctx, tool, input, state),
    );
    const where = { storeId: ctx.storeId, agentId: ctx.agentId, tool: tool.name };

    if (decision.decision === 'refuse') {
      this.d.log.warn({ ...where, reason: decision.reason }, 'agent action refused');
      throw new ActionNotRunError(decision.reason);
    }
    if (decision.decision === 'approve') {
      await this.d.repo.createActionRequest({
        storeId: ctx.storeId,
        agentId: ctx.agentId,
        tool: tool.name,
        risk: tool.risk,
        inputEnc: this.d.crypto.encrypt(JSON.stringify(input)),
        channel: 'dashboard',
        requestedBy: 'agent',
      });
      this.d.log.info({ ...where, reason: decision.reason }, 'agent action waits for approval');
      throw new ActionNotRunError('needs_approval');
    }

    let output: T;
    try {
      output = await execute();
    } catch (err: unknown) {
      await this.finish(auditId, 'failed');
      throw err;
    }
    await this.finish(auditId, 'ok');
    return output;
  }

  /**
   * The action has already happened (or failed), so a failed write here must not change the
   * outcome: a thrown error would make the caller send again. The row then stays `started`.
   */
  private async finish(auditId: number, result: 'ok' | 'failed'): Promise<void> {
    try {
      await this.d.repo.finishAction(auditId, result);
    } catch (err: unknown) {
      this.d.log.error(
        { auditId, result, errorName: err instanceof Error ? err.name : 'UnknownError' },
        'could not save the result of an agent action',
      );
    }
  }

  private evaluate(ctx: ActionContext, tool: ToolPolicy, input: unknown, state: ActionState): DecisionResult {
    if (ctx.staff) {
      // A person decided this, so agent rules and limits do not apply. The big switches still do.
      if (state.killed.global || state.killed.store) return { decision: 'refuse', reason: 'killed' };
      if (state.storeStatus !== 'active') return { decision: 'refuse', reason: 'store_inactive' };
      return tool.inputSchema.safeParse(input).success
        ? { decision: 'run', reason: 'allowed' }
        : { decision: 'refuse', reason: 'invalid_input' };
    }
    const manifest = this.manifests.get(ctx.agentId);
    if (!manifest) return { decision: 'refuse', reason: 'tool_not_allowed' };
    return decide(
      manifest,
      tool,
      input,
      { isKilled: isKilled(state.killed).killed, status: state.storeStatus, grantedScopes: null },
      { runsLastHour: state.runsLastHour, messagesToShopper: state.messagesToShopper, shopperOptedOut: false },
      ctx.approvedRequestId ? 'approved' : 'workflow',
    );
  }
}

function codButtonsInput(message: CodButtonsMessage): { to: string; template: string; variables: string[] } {
  return { to: message.to, template: 'cod_confirm', variables: [message.orderRef, message.totalText] };
}
