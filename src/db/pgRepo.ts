import pg from 'pg';
import type { CodState } from '../cod/stateMachine.js';
import { KeyedMutex } from '../lib/mutex.js';
import { createLogger, type Logger } from '../logger.js';
import type {
  AuditEntry,
  CodFlowRow,
  CodFlowTransitionExtra,
  NewCodFlow,
  NewWebhookEvent,
  PendingApproval,
  Repo,
  StaffCallListItem,
  StoreAgent,
  StoreRow,
  TokenRow,
  TokenTx,
  WebhookEventRow,
  WebhookEventStatus,
} from './types.js';

type QueryExecutor = Pick<pg.PoolClient, 'query'>;

interface PgEventRow {
  id: string | number;
  source: string;
  event: string;
  merchant_id: string | null;
  payload_enc: string;
  status: string;
}

interface PgStoreRow {
  id: string | number;
  salla_merchant_id: string;
  status: string;
}

interface PgTokenRow {
  access_token_enc: string;
  refresh_token_enc: string;
  expires_at: string | Date;
}

interface PgCodFlowRow {
  id: string | number;
  store_id: string | number;
  salla_order_id: string;
  order_ref: string | null;
  total_amount: string | number | null;
  currency: string | null;
  state: CodState;
  phone_enc: string | null;
  phone_hash: string | null;
  first_name_enc: string | null;
  wa_message_id: string | null;
}

interface PgPendingApprovalRow {
  id: string;
  store_id: string | number;
  agent_id: string;
  tool: string;
  risk: string;
  created_at: Date;
}

interface PgStoreAgentRow {
  id: string;
  enabled: boolean;
}

const FLOW_COLUMNS = `id, store_id, salla_order_id, order_ref, total_amount, currency, state,
  phone_enc, phone_hash, first_name_enc, wa_message_id`;

const DEFAULT_AGENTS: ReadonlyArray<Omit<StoreAgent, 'enabled'>> = [
  {
    id: 'r1-cod-confirmation',
    name: 'COD Confirmation Agent',
    description: 'Confirms Cash on Delivery orders via WhatsApp',
  },
  {
    id: 'l1-thank-you',
    name: 'Post-Delivery Thank You',
    description: 'Sends a WhatsApp thank you message when an order is delivered.',
  },
  {
    id: 'l1-low-stock',
    name: 'Low Stock Alert',
    description: 'Notifies the merchant when a product stock falls below 5.',
  },
];

function toFlow(row: PgCodFlowRow): CodFlowRow {
  return {
    id: Number(row.id),
    storeId: Number(row.store_id),
    sallaOrderId: row.salla_order_id,
    orderRef: row.order_ref,
    totalAmount: row.total_amount === null ? null : Number(row.total_amount),
    currency: row.currency,
    state: row.state,
    phoneEnc: row.phone_enc,
    phoneHash: row.phone_hash,
    firstNameEnc: row.first_name_enc,
    waMessageId: row.wa_message_id,
  };
}

async function readTokens(executor: QueryExecutor, storeId: number): Promise<TokenRow | null> {
  const result = await executor.query<PgTokenRow>(
    'SELECT access_token_enc, refresh_token_enc, expires_at FROM store_tokens WHERE store_id=$1',
    [storeId],
  );
  const row = result.rows[0];
  return row
    ? {
        accessTokenEnc: row.access_token_enc,
        refreshTokenEnc: row.refresh_token_enc,
        expiresAt: new Date(row.expires_at),
      }
    : null;
}

async function writeTokens(
  executor: QueryExecutor,
  storeId: number,
  tokens: TokenRow,
): Promise<void> {
  await executor.query(
    `INSERT INTO store_tokens (store_id, access_token_enc, refresh_token_enc, expires_at, updated_at)
     VALUES ($1,$2,$3,$4,now())
     ON CONFLICT (store_id) DO UPDATE SET access_token_enc=EXCLUDED.access_token_enc,
       refresh_token_enc=EXCLUDED.refresh_token_enc, expires_at=EXCLUDED.expires_at, updated_at=now()`,
    [storeId, tokens.accessTokenEnc, tokens.refreshTokenEnc, tokens.expiresAt],
  );
}

/**
 * PostgreSQL-backed implementation of {@link Repo}.
 * Uses parameterized queries, transaction advisory locks for single-use OAuth token refreshes,
 * and compare-and-set updates for concurrent COD state transitions.
 */
export class PgRepo implements Repo {
  private readonly mutex = new KeyedMutex();
  private readonly log: Logger;

  /**
   * @param pool - Configured `pg.Pool` connection pool.
   * @param log - Optional Pino logger instance for safe error diagnostics.
   */
  constructor(
    private readonly pool: pg.Pool,
    log: Logger = createLogger(),
  ) {
    this.log = log;
  }

  /** @inheritdoc */
  async recordEvent(event: NewWebhookEvent): Promise<number | null> {
    try {
      const result = await this.pool.query<{ id: string | number }>(
        `INSERT INTO webhook_events (source, idempotency_key, event, merchant_id, payload_enc)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [event.source, event.key, event.event, event.merchantId, event.payloadEnc],
      );
      const row = result.rows[0];
      return row ? Number(row.id) : null;
    } catch (err: unknown) {
      this.logError('recordEvent', err, { source: event.source, event: event.event });
      throw err;
    }
  }

  /** @inheritdoc */
  async getEvent(id: number): Promise<WebhookEventRow | null> {
    try {
      const result = await this.pool.query<PgEventRow>(
        'SELECT id, source, event, merchant_id, payload_enc, status FROM webhook_events WHERE id=$1',
        [id],
      );
      const row = result.rows[0];
      return row
        ? {
            id: Number(row.id),
            source: row.source,
            event: row.event,
            merchantId: row.merchant_id,
            payloadEnc: row.payload_enc,
            status: row.status,
          }
        : null;
    } catch (err: unknown) {
      this.logError('getEvent', err, { eventId: id });
      throw err;
    }
  }

  /** @inheritdoc */
  async markEvent(
    id: number,
    status: Exclude<WebhookEventStatus, 'received'>,
  ): Promise<void> {
    try {
      await this.pool.query(
        'UPDATE webhook_events SET status=$2, processed_at=now() WHERE id=$1',
        [id, status],
      );
    } catch (err: unknown) {
      this.logError('markEvent', err, { eventId: id, status });
      throw err;
    }
  }

  /** @inheritdoc */
  async upsertStore(sallaMerchantId: string): Promise<StoreRow> {
    try {
      const result = await this.pool.query<PgStoreRow>(
        `INSERT INTO stores (salla_merchant_id) VALUES ($1)
         ON CONFLICT (salla_merchant_id) DO UPDATE SET status='active', uninstalled_at=NULL
         RETURNING id, salla_merchant_id, status`,
        [sallaMerchantId],
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error('Failed to upsert store row');
      }
      return {
        id: Number(row.id),
        sallaMerchantId: row.salla_merchant_id,
        status: row.status,
      };
    } catch (err: unknown) {
      this.logError('upsertStore', err, { sallaMerchantId });
      throw err;
    }
  }

  /** @inheritdoc */
  async getStoreByMerchant(sallaMerchantId: string): Promise<StoreRow | null> {
    try {
      const result = await this.pool.query<PgStoreRow>(
        'SELECT id, salla_merchant_id, status FROM stores WHERE salla_merchant_id=$1',
        [sallaMerchantId],
      );
      const row = result.rows[0];
      return row
        ? {
            id: Number(row.id),
            sallaMerchantId: row.salla_merchant_id,
            status: row.status,
          }
        : null;
    } catch (err: unknown) {
      this.logError('getStoreByMerchant', err, { sallaMerchantId });
      throw err;
    }
  }

  /** @inheritdoc */
  async setStoreStatus(storeId: number, status: string): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE stores SET status=$2, uninstalled_at = CASE WHEN $2='uninstalled' THEN now() ELSE uninstalled_at END WHERE id=$1`,
        [storeId, status],
      );
    } catch (err: unknown) {
      this.logError('setStoreStatus', err, { storeId, status });
      throw err;
    }
  }

  /** @inheritdoc */
  async getTokens(storeId: number): Promise<TokenRow | null> {
    try {
      return await readTokens(this.pool, storeId);
    } catch (err: unknown) {
      this.logError('getTokens', err, { storeId });
      throw err;
    }
  }

  /** @inheritdoc */
  async saveTokens(storeId: number, tokens: TokenRow): Promise<void> {
    try {
      await writeTokens(this.pool, storeId, tokens);
    } catch (err: unknown) {
      this.logError('saveTokens', err, { storeId });
      throw err;
    }
  }

  /** @inheritdoc */
  async withStoreLock<T>(storeId: number, fn: (tx: TokenTx) => Promise<T>): Promise<T> {
    return this.mutex.run(`store:${storeId}`, async (): Promise<T> => {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext('fareeq-store-' || $1::text))",
          [storeId],
        );
        const result = await fn({
          getTokens: (id: number): Promise<TokenRow | null> => readTokens(client, id),
          saveTokens: (id: number, tokens: TokenRow): Promise<void> =>
            writeTokens(client, id, tokens),
        });
        await client.query('COMMIT');
        return result;
      } catch (err: unknown) {
        await client.query('ROLLBACK').catch((): undefined => undefined);
        this.logError('withStoreLock', err, { storeId });
        throw err;
      } finally {
        client.release();
      }
    });
  }

  /** @inheritdoc */
  async createCodFlow(flow: NewCodFlow): Promise<CodFlowRow | null> {
    try {
      const result = await this.pool.query<PgCodFlowRow>(
        `INSERT INTO cod_flows (store_id, salla_order_id, order_ref, total_amount, currency, state, phone_enc, phone_hash, first_name_enc, delete_after)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (store_id, salla_order_id) DO NOTHING RETURNING ${FLOW_COLUMNS}`,
        [
          flow.storeId,
          flow.sallaOrderId,
          flow.orderRef,
          flow.totalAmount,
          flow.currency,
          flow.state,
          flow.phoneEnc,
          flow.phoneHash,
          flow.firstNameEnc,
          flow.deleteAfter,
        ],
      );
      const row = result.rows[0];
      return row ? toFlow(row) : null;
    } catch (err: unknown) {
      this.logError('createCodFlow', err, { storeId: flow.storeId });
      throw err;
    }
  }

  /** @inheritdoc */
  async getCodFlow(id: number): Promise<CodFlowRow | null> {
    try {
      const result = await this.pool.query<PgCodFlowRow>(
        `SELECT ${FLOW_COLUMNS} FROM cod_flows WHERE id=$1`,
        [id],
      );
      const row = result.rows[0];
      return row ? toFlow(row) : null;
    } catch (err: unknown) {
      this.logError('getCodFlow', err, { flowId: id });
      throw err;
    }
  }

  /** @inheritdoc */
  async transitionCodFlow(
    id: number,
    from: CodState,
    to: CodState,
    extra?: CodFlowTransitionExtra,
  ): Promise<boolean> {
    try {
      const result = await this.pool.query(
        `UPDATE cod_flows SET state=$3, updated_at=now(),
           wa_message_id = COALESCE($4, wa_message_id),
           closed_at = CASE WHEN $5 THEN now() ELSE closed_at END
         WHERE id=$1 AND state=$2`,
        [id, from, to, extra?.waMessageId ?? null, extra?.closed ?? false],
      );
      return (result.rowCount ?? 0) === 1;
    } catch (err: unknown) {
      this.logError('transitionCodFlow', err, { flowId: id, from, to });
      throw err;
    }
  }

  /** @inheritdoc */
  async getStaffCallList(storeId: number): Promise<StaffCallListItem[]> {
    try {
      const result = await this.pool.query<StaffCallListItem>(
        `SELECT
           id, store_id, source, salla_order_id, title, total_amount, currency,
           state, phone_enc, first_name_enc, created_at, updated_at
         FROM staff_call_list_view
         WHERE store_id = $1
         ORDER BY created_at ASC`,
        [storeId],
      );
      return result.rows;
    } catch (err: unknown) {
      this.logError('getStaffCallList', err, { storeId });
      throw err;
    }
  }

  /** @inheritdoc */
  async getPendingApprovals(storeId: number): Promise<PendingApproval[]> {
    try {
      const result = await this.pool.query<PgPendingApprovalRow>(
        `SELECT id::text as id, store_id, agent_id, tool, risk, created_at
         FROM action_requests
         WHERE store_id = $1 AND status = 'pending'
         ORDER BY created_at ASC`,
        [storeId],
      );
      return result.rows.map((row): PendingApproval => ({
        id: row.id,
        store_id: Number(row.store_id),
        agent_id: row.agent_id,
        tool: row.tool,
        risk: row.risk,
        reason: `Agent '${row.agent_id}' wants to run '${row.tool}'`,
        created_at: row.created_at,
      }));
    } catch (err: unknown) {
      this.logError('getPendingApprovals', err, { storeId });
      throw err;
    }
  }

  /** @inheritdoc */
  async decideApproval(
    storeId: number,
    actionRequestId: string,
    decision: 'approved' | 'rejected',
    decidedBy: string,
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ id: string }>(
        `UPDATE action_requests SET status = $1, executed_at = CASE WHEN $1 = 'approved' THEN now() ELSE executed_at END
         WHERE id = $2 AND store_id = $3 AND status = 'pending' RETURNING id`,
        [decision, actionRequestId, storeId],
      );
      if (result.rowCount === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        'INSERT INTO approvals (action_request_id, decision, decided_by) VALUES ($1, $2, $3)',
        [actionRequestId, decision, decidedBy],
      );
      await client.query('COMMIT');
      return true;
    } catch (err: unknown) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      this.logError('decideApproval', err, { storeId, actionRequestId, decision });
      throw err;
    } finally {
      client.release();
    }
  }

  /** @inheritdoc */
  async getStoreAgents(storeId: number): Promise<StoreAgent[]> {
    try {
      const result = await this.pool.query<PgStoreAgentRow>(
        'SELECT agent_id as id, enabled FROM store_agents WHERE store_id = $1',
        [storeId],
      );
      const overrides = new Map<string, boolean>(
        result.rows.map((row) => [row.id, row.enabled]),
      );

      return DEFAULT_AGENTS.map((agent): StoreAgent => ({
        ...agent,
        enabled: overrides.get(agent.id) ?? agent.id === 'r1-cod-confirmation',
      }));
    } catch (err: unknown) {
      this.logError('getStoreAgents', err, { storeId });
      throw err;
    }
  }

  /** @inheritdoc */
  async toggleStoreAgent(
    storeId: number,
    agentId: string,
    enabled: boolean,
  ): Promise<boolean> {
    try {
      await this.pool.query(
        `INSERT INTO store_agents (store_id, agent_id, agent_version, enabled)
         VALUES ($1, $2, '1.0.0', $3)
         ON CONFLICT (store_id, agent_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
        [storeId, agentId, enabled],
      );
      return true;
    } catch (err: unknown) {
      this.logError('toggleStoreAgent', err, { storeId, agentId });
      return false;
    }
  }

  /** @inheritdoc */
  async audit(entry: AuditEntry): Promise<void> {
    try {
      await this.pool.query(
        'INSERT INTO audit_log (store_id, actor, action, target, result) VALUES ($1,$2,$3,$4,$5)',
        [entry.storeId, entry.actor, entry.action, entry.target ?? null, entry.result],
      );
    } catch (err: unknown) {
      this.logError('audit', err, { storeId: entry.storeId, action: entry.action });
      throw err;
    }
  }

  private logError(
    operation: string,
    err: unknown,
    context: Record<string, unknown>,
  ): void {
    this.log.error(
      {
        repo: 'PgRepo',
        operation,
        ...context,
        errorName: err instanceof Error ? err.name : 'UnknownError',
      },
      'database operation failed',
    );
  }
}
