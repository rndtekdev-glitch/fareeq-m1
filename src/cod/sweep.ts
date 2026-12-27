import type { OpenCodFlow, Repo } from '../db/types.js';
import type { FieldCrypto } from '../lib/crypto.js';
import type { Logger } from '../logger.js';
import { ActionNotRunError, type ActionContext, type AgentActions } from '../core/actions.js';
import { RecipientNotAllowedError, type CodButtonsMessage } from '../whatsapp/client.js';
import { codManifest } from './manifest.js';
import { nextState } from './stateMachine.js';

const PAGE_SIZE = 200;
const DAY_MS = 24 * 3600 * 1000;
/** No reminders from 22:00 to 09:00 in Riyadh (UTC+3 all year). */
const QUIET_FROM_HOUR = 22;
const QUIET_UNTIL_HOUR = 9;
const RIYADH_OFFSET_HOURS = 3;

export interface CodSweepDeps {
  repo: Repo;
  crypto: FieldCrypto;
  actions: AgentActions;
  log: Logger;
  reminderAfterMs: number;
  timeoutAfterMs: number;
  /** `true` without an approved template: WhatsApp then needs a customer message from the last 24h. */
  needsOpenWindow: boolean;
}

export function isQuietHour(now: Date): boolean {
  const hour = (now.getUTCHours() + RIYADH_OFFSET_HOURS) % 24;
  return hour >= QUIET_FROM_HOUR || hour < QUIET_UNTIL_HOUR;
}

/**
 * Runs every minute. Sends one reminder to shoppers who have not answered, then moves orders
 * that stay silent to `unconfirmed`, which puts them on the staff call list.
 */
export async function sweepCodFlows(d: CodSweepDeps, now: Date = new Date()): Promise<void> {
  const idleSince = new Date(now.getTime() - Math.min(d.reminderAfterMs, d.timeoutAfterMs));
  const agentEnabled = new Map<number, boolean>();
  let afterId = 0;
  for (;;) {
    const page = await d.repo.listOpenCodFlows(idleSince, afterId, PAGE_SIZE);
    for (const item of page) {
      afterId = item.flow.id;
      try {
        await sweepFlow(d, item, now, agentEnabled);
      } catch (err: unknown) {
        // One bad order must not block the others; the next run tries it again.
        d.log.error(
          { flowId: item.flow.id, errorName: err instanceof Error ? err.name : 'UnknownError' },
          'cod sweep failed for flow',
        );
      }
    }
    if (page.length < PAGE_SIZE) return;
  }
}

async function sweepFlow(
  d: CodSweepDeps,
  item: OpenCodFlow,
  now: Date,
  agentEnabled: Map<number, boolean>,
): Promise<void> {
  const { flow } = item;
  const idleMs = now.getTime() - item.updatedAt.getTime();
  const fullWaitMs = d.reminderAfterMs + d.timeoutAfterMs;

  if (flow.state === 'reminded') {
    if (idleMs >= d.timeoutAfterMs) await timeOut(d, item, 'no_answer');
    return;
  }
  if (flow.state === 'new') {
    // The first message never went out, even after the job retries. Staff should call.
    if (idleMs >= fullWaitMs) await timeOut(d, item, 'never_sent');
    return;
  }
  if (idleMs < d.reminderAfterMs) return;
  // For example after the worker was off for days: do not remind about an old order.
  if (idleMs >= DAY_MS) {
    await timeOut(d, item, 'too_old_to_remind');
    return;
  }
  if (isQuietHour(now)) return;

  let enabled = agentEnabled.get(flow.storeId);
  if (enabled === undefined) {
    const agents = await d.repo.getStoreAgents(flow.storeId);
    enabled = agents.some((agent) => agent.id === codManifest.id && agent.enabled);
    agentEnabled.set(flow.storeId, enabled);
  }
  const windowOpen =
    !d.needsOpenWindow ||
    (item.lastInboundAt !== null && now.getTime() - item.lastInboundAt.getTime() < DAY_MS);
  // While staff handle the conversation, the bot stays silent.
  if (!enabled || !windowOpen || item.handoffOpen || !flow.phoneEnc) {
    if (idleMs >= fullWaitMs) await timeOut(d, item, 'no_answer');
    return;
  }

  const ctx: ActionContext = {
    storeId: flow.storeId,
    agentId: codManifest.id,
    target: `flow:${flow.id}`,
    shopperHash: flow.phoneHash ?? undefined,
  };
  const message: CodButtonsMessage = {
    to: d.crypto.decrypt(flow.phoneEnc),
    flowId: flow.id,
    orderRef: flow.orderRef ?? flow.sallaOrderId,
    totalText: flow.totalAmount !== null ? `${flow.totalAmount} ${flow.currency ?? ''}`.trim() : '-',
    firstName: flow.firstNameEnc ? d.crypto.decrypt(flow.firstNameEnc) : null,
    reminder: true,
  };
  // Kill switch or limit: keep waiting, so that a short stop does not cost the reminder.
  if (!(await d.actions.canSendCodButtons(ctx, message))) {
    if (idleMs >= fullWaitMs) await timeOut(d, item, 'no_answer');
    return;
  }
  await remind(d, item, ctx, message);
}

async function remind(
  d: CodSweepDeps,
  { flow }: OpenCodFlow,
  ctx: ActionContext,
  message: CodButtonsMessage,
): Promise<void> {
  const reminded = nextState(flow.state, 'reminder_sent');
  // Saved before sending: a crash can skip a reminder but can never send it twice.
  if (!reminded || !(await d.repo.transitionCodFlow(flow.id, flow.state, reminded))) return;

  let result = 'ok';
  try {
    await d.actions.sendCodButtons(ctx, message);
  } catch (err: unknown) {
    // Not sent again. The timeout still brings the order to staff.
    result =
      err instanceof RecipientNotAllowedError
        ? 'blocked_by_allowlist'
        : err instanceof ActionNotRunError
          ? err.reason
          : 'send_failed';
  }
  await d.repo.audit({
    storeId: flow.storeId,
    actor: 'agent',
    action: 'cod.send_reminder',
    target: `flow:${flow.id}`,
    result,
  });
  d.log.info({ flowId: flow.id, storeId: flow.storeId, result }, 'cod reminder handled');
}

async function timeOut(d: CodSweepDeps, { flow }: OpenCodFlow, reason: string): Promise<void> {
  // An `awaiting` order can reach this point without a reminder.
  const next = nextState(flow.state, 'timeout');
  if (!next || !(await d.repo.transitionCodFlow(flow.id, flow.state, next))) return;
  await d.repo.audit({
    storeId: flow.storeId,
    actor: 'system',
    action: 'cod.timeout',
    target: `flow:${flow.id}`,
    result: reason,
  });
  d.log.info({ flowId: flow.id, storeId: flow.storeId, reason }, 'cod order moved to staff call list');
}
