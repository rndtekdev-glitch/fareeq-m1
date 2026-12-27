import type { ApprovedAction, Repo } from '../db/types.js';
import type { FieldCrypto } from '../lib/crypto.js';
import { HttpError } from '../lib/http.js';
import type { Logger } from '../logger.js';
import type { Queue } from '../queue/queue.js';
import type { SallaClient } from '../salla/client.js';
import { RecipientNotAllowedError, type WhatsAppClient } from '../whatsapp/client.js';
import { ActionNotRunError, type AgentActions } from './actions.js';
import type { ToolRegistry } from './registry.js';

/** An approval is for now. After this time the world may have changed, so staff decide again. */
const MAX_WAIT_MS = 60 * 60 * 1000;

/**
 * Runs approved actions in the worker, at most once each.
 *
 * The request is marked `executing` before anything happens, and only one job can do that. If the
 * app stops in the middle, the action is never repeated: it goes to the staff list as `unclear`.
 */
export class ApprovedActions {
  constructor(
    private readonly d: {
      repo: Repo;
      crypto: FieldCrypto;
      queue: Queue;
      actions: AgentActions;
      registry: ToolRegistry;
      /** Both clients must be built with `retryServerErrors: false`. */
      salla: SallaClient;
      wa: WhatsAppClient;
      log: Logger;
    },
  ) {}

  /** Called after "approve". Never throws: `requeue` finds the request if this fails. */
  async start(storeId: number, actionRequestId: string): Promise<void> {
    try {
      await this.d.queue.send('action.run', { storeId, actionRequestId });
    } catch (err: unknown) {
      this.d.log.error(
        { storeId, actionRequestId, errorName: errorName(err) },
        'approved action not queued yet; the next sweep tries again',
      );
    }
  }

  /** Every minute: queues approved requests that no job has picked up. Doing it twice is safe. */
  async requeue(): Promise<void> {
    try {
      for (const { storeId, id } of await this.d.repo.listWaitingApprovedActions()) {
        await this.start(storeId, id);
      }
    } catch (err: unknown) {
      this.d.log.error({ errorName: errorName(err) }, 'could not look for waiting approved actions');
    }
  }

  async run(storeId: number, actionRequestId: string): Promise<void> {
    const request = await this.d.repo.claimApprovedAction(storeId, actionRequestId);
    if (!request) return; // Already started by another job.

    let status: 'executed' | 'not_done' | 'unclear' = 'executed';
    try {
      await this.execute(storeId, actionRequestId, request);
    } catch (err: unknown) {
      status = surelyNotDone(err) ? 'not_done' : 'unclear';
      this.d.log.warn(
        {
          storeId,
          actionRequestId,
          tool: request.tool,
          status,
          errorName: errorName(err),
          reason: err instanceof ActionNotRunError ? err.reason : undefined,
        },
        'approved action did not finish; it is on the staff list',
      );
    }
    // If this fails, the request stays `executing` and reaches the staff list after 10 minutes.
    await this.d.repo.finishApprovedAction(actionRequestId, status);
  }

  private async execute(storeId: number, id: string, request: ApprovedAction): Promise<void> {
    const tool = this.d.registry.get(request.tool);
    const input = readInput(this.d.crypto, request.inputEnc);
    const parsed = tool?.inputSchema.safeParse(input);
    const tooLate = Date.now() - request.approvedAt.getTime() > MAX_WAIT_MS;
    if (!tool || !parsed?.success || tooLate) {
      const reason = !tool ? 'tool_not_allowed' : !parsed?.success ? 'invalid_input' : 'too_late';
      await this.d.repo.audit({
        storeId,
        actor: `agent:${request.agentId}`,
        action: 'approval.run',
        target: `action_request:${id}`,
        result: reason,
      });
      throw new ActionNotRunError(reason);
    }

    const to = tool.category === 'whatsapp' ? (parsed.data as { to?: unknown }).to : null;
    await this.d.actions.run(
      {
        storeId,
        agentId: request.agentId,
        target: `action_request:${id}`,
        shopperHash: typeof to === 'string' ? this.d.crypto.hashPhone(to) : undefined,
        approvedRequestId: id,
      },
      tool,
      parsed.data,
      () =>
        tool.execute(
          {
            storeId: BigInt(storeId),
            idempotencyKey: `approval:${id}`,
            audit: (action) =>
              this.d.repo.audit({ storeId, actor: `agent:${request.agentId}`, action, target: `action_request:${id}`, result: 'ok' }),
            sallaClient: this.d.salla.forStore(storeId),
            whatsappClient: this.d.wa.forTools(),
            logger: this.d.log,
          },
          parsed.data,
        ),
    );
  }
}

/** Only `true` when we refused before sending, or the other side clearly said no. */
function surelyNotDone(err: unknown): boolean {
  if (err instanceof ActionNotRunError || err instanceof RecipientNotAllowedError) return true;
  return err instanceof HttpError && err.status >= 400 && err.status < 500 && err.status !== 408;
}

function readInput(crypto: FieldCrypto, inputEnc: string): unknown {
  try {
    return JSON.parse(crypto.decrypt(inputEnc));
  } catch {
    return undefined;
  }
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'UnknownError';
}
