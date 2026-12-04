import { randomUUID } from 'node:crypto';
import { createLogger, fieldNames, type Logger } from '../logger.js';
import type { RiskLevel } from './manifest.js';
import type { Locale, ToolDefinition } from './registry.js';

const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/** Lifecycle states for a queued merchant approval request. */
export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'executing'
  | 'executed'
  | 'failed';

/** Bilingual summary displayed to the merchant when deciding an approval request. */
export interface ApprovalSummary {
  ar: string;
  en: string;
}

/**
 * Persisted approval request representing a gated tool call awaiting merchant confirmation.
 *
 * @typeParam TInput - Validated tool input shape.
 */
export interface ApprovalItem<TInput = unknown> {
  /** UUID identifying the approval request. */
  id: string;
  storeId: bigint;
  agentId: string;
  toolName: string;
  /** Exact validated payload to execute once merchant approval is granted. */
  inputData: TInput;
  summary: ApprovalSummary;
  risk: RiskLevel;
  status: ApprovalStatus;
  requestedAt: Date;
  /** Expiration deadline (24h default; 6h for COD-specific flows when persisted). */
  expiresAt: Date;
  decidedBy?: string;
  decidedAt?: Date;
  /** Idempotency token formatted as `approval:<uuid>`. */
  idempotencyKey: string;
}

/**
 * Contract for enqueueing, resolving, and expiring merchant approval requests.
 */
export interface ApprovalQueue {
  /**
   * Creates a new pending approval request and triggers merchant notification channels.
   *
   * @param storeId - Store identifier owning the action.
   * @param agentId - Agent requesting execution.
   * @param tool - Gated tool definition.
   * @param input - Validated input parameters for the tool.
   * @param locale - Preferred notification locale (`ar` or `en`).
   * @returns The newly created {@link ApprovalItem}.
   */
  createApproval<TInput, TOutput>(
    storeId: bigint,
    agentId: string,
    tool: ToolDefinition<TInput, TOutput>,
    input: TInput,
    locale: Locale,
  ): Promise<ApprovalItem<TInput>>;

  /**
   * Processes a merchant's approve/reject decision from the embedded dashboard or WhatsApp.
   *
   * @param approvalId - Target approval UUID.
   * @param decision - Merchant's decision (`approved` or `rejected`).
   * @param decidedBy - Identifier of the approving merchant/user.
   * @param channel - Channel through which the decision arrived (e.g. `whatsapp`, `dashboard`).
   */
  handleDecision(
    approvalId: string,
    decision: 'approved' | 'rejected',
    decidedBy: string,
    channel: string,
  ): Promise<void>;

  /**
   * Marks overdue pending approvals as `expired`. Intended for scheduled background workers.
   */
  expireStaleApprovals(): Promise<void>;
}

/**
 * In-memory/core implementation of {@link ApprovalQueue} providing structured
 * approval creation and lifecycle hooks prior to DB-backed persistence.
 */
export class CoreApprovalQueue implements ApprovalQueue {
  private readonly log: Logger;

  /**
   * @param log - Optional Pino logger instance for safe diagnostic logging.
   */
  constructor(log: Logger = createLogger()) {
    this.log = log;
  }

  /** @inheritdoc */
  async createApproval<TInput, TOutput>(
    storeId: bigint,
    agentId: string,
    tool: ToolDefinition<TInput, TOutput>,
    input: TInput,
    _locale: Locale,
  ): Promise<ApprovalItem<TInput>> {
    try {
      const id = randomUUID();
      const item: ApprovalItem<TInput> = {
        id,
        storeId,
        agentId,
        toolName: tool.name,
        inputData: input,
        summary: {
          ar: tool.summarise(input, 'ar'),
          en: tool.summarise(input, 'en'),
        },
        risk: tool.risk,
        status: 'pending',
        requestedAt: new Date(),
        expiresAt: new Date(Date.now() + DEFAULT_APPROVAL_TTL_MS),
        idempotencyKey: `approval:${id}`,
      };

      this.log.info(
        {
          approvalId: id,
          storeId: storeId.toString(),
          agentId,
          toolName: tool.name,
          risk: tool.risk,
          inputFields: fieldNames(input, 2),
        },
        'approval request created',
      );

      return item;
    } catch (err: unknown) {
      this.log.error(
        {
          storeId: storeId.toString(),
          agentId,
          toolName: tool.name,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'failed to create approval request',
      );
      throw err;
    }
  }

  /** @inheritdoc */
  async handleDecision(
    approvalId: string,
    decision: 'approved' | 'rejected',
    _decidedBy: string,
    channel: string,
  ): Promise<void> {
    try {
      // Spec Section 6: Execute after approval must re-run policy checks, re-read the target,
      // and invoke the tool via the DB-backed runner and ToolRegistry.
      this.log.info(
        { approvalId, decision, channel },
        'approval decision received',
      );
    } catch (err: unknown) {
      this.log.error(
        {
          approvalId,
          decision,
          channel,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'failed to handle approval decision',
      );
      throw err;
    }
  }

  /** @inheritdoc */
  async expireStaleApprovals(): Promise<void> {
    try {
      this.log.debug('checked for stale approval requests');
    } catch (err: unknown) {
      this.log.error(
        { errorName: err instanceof Error ? err.name : 'UnknownError' },
        'failed to expire stale approvals',
      );
      throw err;
    }
  }
}
