import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { CodState } from '../cod/stateMachine.js';
import { KeyedMutex } from '../lib/mutex.js';
import { createLogger, type Logger } from '../logger.js';
import { HUMAN_HANDOFF_AGENT_ID, HUMAN_HANDOFF_AGENT_VERSION } from '../agents/handoff.js';
import { THANK_YOU_AGENT_ID, THANK_YOU_AGENT_VERSION } from '../agents/templates.js';
import type { DecisionResult } from '../core/policy.js';
import type {
  ActionState,
  ApprovalDecision,
  ApprovedAction,
  CartRecoveryAttempt,
  CartRecoverySettings,
  NewCartRecoveryAttempt,
  KillSwitchRow,
  KillSwitchScope,
  NewAgentAction,
  AuditEntry,
  CodFlowRow,
  CodFlowTransitionExtra,
  OpenCodFlow,
  ConversationMessageRow,
  ConversationRow,
  HandoffDetailRow,
  HandoffNotificationStatus,
  HandoffStaffPatch,
  HandoffStaffRow,
  HandoffSummaryRow,
  NewConversationMessage,
  NewHandoff,
  NewHandoffStaff,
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
  NewActionRequest,
} from './types.js';
import { codManifest } from '../cod/manifest.js';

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
  salla_synced_at: Date | null;
}

interface PgPendingApprovalRow {
  id: string;
  store_id: string | number;
  agent_id: string;
  tool: string;
  risk: string;
  input_enc: Buffer;
  created_at: Date;
}

interface PgStoreAgentRow {
  id: string;
  enabled: boolean;
}

interface PgConversationRow {
  id: string | number;
  store_id: string | number;
  customer_phone_enc: string;
  customer_phone_hash: string;
  created_at: Date;
  updated_at: Date;
}

interface PgConversationMessageRow {
  id: string | number;
  store_id: string | number;
  conversation_id: string | number;
  provider_message_id: string | null;
  idempotency_key: string;
  direction: ConversationMessageRow['direction'];
  sender: ConversationMessageRow['sender'];
  message_type: ConversationMessageRow['type'];
  body_enc: string;
  status: ConversationMessageRow['status'];
  created_at: Date;
}

interface PgHandoffRow {
  id: string | number;
  store_id: string | number;
  conversation_id: string | number;
  customer_phone_enc: string;
  customer_phone_hash: string;
  reason_enc: string;
  source_message_id: string;
  status: HandoffSummaryRow['status'];
  claimed_by: string | null;
  claimed_at: Date | null;
  notification_status: HandoffNotificationStatus;
  created_at: Date;
  updated_at: Date;
}

interface PgHandoffStaffRow {
  id: string;
  store_id: string | number;
  name_enc: string;
  wa_number_enc: string;
  wa_number_hash: string;
  role: string;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

const FLOW_COLUMNS = `id, store_id, salla_order_id, order_ref, total_amount, currency, state,
  phone_enc, phone_hash, first_name_enc, wa_message_id, salla_synced_at`;

const HANDOFF_COLUMNS = `h.id, h.store_id, h.conversation_id, c.customer_phone_enc,
  c.customer_phone_hash, h.reason_enc, h.source_message_id, h.status, h.claimed_by,
  h.claimed_at, h.notification_status, h.created_at, h.updated_at`;

const DEFAULT_AGENTS: ReadonlyArray<Omit<StoreAgent, 'enabled'>> = [
  { id: codManifest.id, name: 'COD Confirmation Agent', description: 'Confirms Cash on Delivery orders via WhatsApp' },
  { id: THANK_YOU_AGENT_ID, name: 'Post-Delivery Thank You', description: 'Sends a post-delivery thank-you and includes a review request only when a store link is configured.' },
  { id: 'l1-low-stock', name: 'Low Stock Alert', description: 'Notifies the merchant when a product stock falls below 5.' },
  { id: 'r4-voice-ai', name: 'Voice AI Agent', description: 'Processes voice notes and routes intent.' },
  { id: HUMAN_HANDOFF_AGENT_ID, name: 'Human Handoff Agent', description: 'Routes customer conversations to the store inbox for a human response.' },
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
    sallaSynced: row.salla_synced_at !== null,
  };
}

function toConversation(row: PgConversationRow): ConversationRow {
  return {
    id: Number(row.id),
    storeId: Number(row.store_id),
    customerPhoneEnc: row.customer_phone_enc,
    customerPhoneHash: row.customer_phone_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toConversationMessage(row: PgConversationMessageRow): ConversationMessageRow {
  return {
    id: Number(row.id),
    storeId: Number(row.store_id),
    conversationId: Number(row.conversation_id),
    providerMessageId: row.provider_message_id,
    idempotencyKey: row.idempotency_key,
    direction: row.direction,
    sender: row.sender,
    type: row.message_type,
    bodyEnc: row.body_enc,
    status: row.status,
    createdAt: row.created_at,
  };
}

function toHandoffStaff(row: PgHandoffStaffRow): HandoffStaffRow {
  return {
    id: row.id,
    storeId: Number(row.store_id),
    nameEnc: row.name_enc,
    waNumberEnc: row.wa_number_enc,
    waNumberHash: row.wa_number_hash,
    role: row.role,
    isActive: row.is_active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toHandoff(row: PgHandoffRow): HandoffSummaryRow {
  return {
    id: Number(row.id),
    storeId: Number(row.store_id),
    conversationId: Number(row.conversation_id),
    customerPhoneEnc: row.customer_phone_enc,
    customerPhoneHash: row.customer_phone_hash,
    reasonEnc: row.reason_enc,
    sourceMessageId: row.source_message_id,
    status: row.status,
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at,
    notificationStatus: row.notification_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function readTokens(executor: QueryExecutor, storeId: number): Promise<TokenRow | null> {
  const result = await executor.query<PgTokenRow>(
    'SELECT access_token_enc, refresh_token_enc, expires_at FROM store_tokens WHERE store_id=$1',
    [storeId],
  );
  const row = result.rows[0];
  return row ? { accessTokenEnc: row.access_token_enc, refreshTokenEnc: row.refresh_token_enc, expiresAt: new Date(row.expires_at) } : null;
}

async function writeTokens(executor: QueryExecutor, storeId: number, tokens: TokenRow): Promise<void> {
  await executor.query(
    `INSERT INTO store_tokens (store_id, access_token_enc, refresh_token_enc, expires_at, updated_at)
     VALUES ($1,$2,$3,$4,now())
     ON CONFLICT (store_id) DO UPDATE SET access_token_enc=EXCLUDED.access_token_enc,
       refresh_token_enc=EXCLUDED.refresh_token_enc, expires_at=EXCLUDED.expires_at, updated_at=now()`,
    [storeId, tokens.accessTokenEnc, tokens.refreshTokenEnc, tokens.expiresAt],
  );
}

export class PgRepo implements Repo {
  private readonly mutex = new KeyedMutex();
  private readonly log: Logger;

  constructor(private readonly pool: pg.Pool, log: Logger = createLogger()) {
    this.log = log;
  }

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

  async markEventQueued(id: number): Promise<void> {
    try {
      await this.pool.query('UPDATE webhook_events SET queued_at=now() WHERE id=$1', [id]);
    } catch (err: unknown) {
      this.logError('markEventQueued', err, { eventId: id });
      throw err;
    }
  }

  async findUnqueuedEvent(key: string): Promise<number | null> {
    try {
      const result = await this.pool.query<{ id: string | number }>(
        "SELECT id FROM webhook_events WHERE idempotency_key=$1 AND queued_at IS NULL AND status='received'",
        [key],
      );
      const row = result.rows[0];
      return row ? Number(row.id) : null;
    } catch (err: unknown) {
      this.logError('findUnqueuedEvent', err, {});
      throw err;
    }
  }

  async getEvent(id: number): Promise<WebhookEventRow | null> {
    try {
      const result = await this.pool.query<PgEventRow>(
        'SELECT id, source, event, merchant_id, payload_enc, status FROM webhook_events WHERE id=$1',
        [id],
      );
      const row = result.rows[0];
      return row ? { id: Number(row.id), source: row.source, event: row.event, merchantId: row.merchant_id, payloadEnc: row.payload_enc, status: row.status } : null;
    } catch (err: unknown) {
      this.logError('getEvent', err, { eventId: id });
      throw err;
    }
  }

  async markEvent(id: number, status: Exclude<WebhookEventStatus, 'received'>): Promise<void> {
    try {
      await this.pool.query('UPDATE webhook_events SET status=$2, processed_at=now() WHERE id=$1', [id, status]);
    } catch (err: unknown) {
      this.logError('markEvent', err, { eventId: id, status });
      throw err;
    }
  }

  async upsertStore(sallaMerchantId: string): Promise<StoreRow> {
    try {
      const result = await this.pool.query<PgStoreRow>(
        `INSERT INTO stores (salla_merchant_id) VALUES ($1)
         ON CONFLICT (salla_merchant_id) DO UPDATE SET status='active', uninstalled_at=NULL
         RETURNING id, salla_merchant_id, status`,
        [sallaMerchantId],
      );
      const row = result.rows[0];
      if (!row) throw new Error('Failed to upsert store row');
      return { id: Number(row.id), sallaMerchantId: row.salla_merchant_id, status: row.status };
    } catch (err: unknown) {
      this.logError('upsertStore', err, { sallaMerchantId });
      throw err;
    }
  }

  async getStoreByMerchant(sallaMerchantId: string): Promise<StoreRow | null> {
    try {
      const result = await this.pool.query<PgStoreRow>(
        'SELECT id, salla_merchant_id, status FROM stores WHERE salla_merchant_id=$1',
        [sallaMerchantId],
      );
      const row = result.rows[0];
      return row ? { id: Number(row.id), sallaMerchantId: row.salla_merchant_id, status: row.status } : null;
    } catch (err: unknown) {
      this.logError('getStoreByMerchant', err, { sallaMerchantId });
      throw err;
    }
  }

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

  async getTokens(storeId: number): Promise<TokenRow | null> {
    try { return await readTokens(this.pool, storeId); } catch (err: unknown) { this.logError('getTokens', err, { storeId }); throw err; }
  }

  async saveTokens(storeId: number, tokens: TokenRow): Promise<void> {
    try { await writeTokens(this.pool, storeId, tokens); } catch (err: unknown) { this.logError('saveTokens', err, { storeId }); throw err; }
  }

  async withStoreLock<T>(storeId: number, fn: (tx: TokenTx) => Promise<T>): Promise<T> {
    return this.mutex.run(`store:${storeId}`, async (): Promise<T> => {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock(hashtext('fareeq-store-' || $1::text))", [storeId]);
        const result = await fn({
          getTokens: (id: number): Promise<TokenRow | null> => readTokens(client, id),
          saveTokens: (id: number, tokens: TokenRow): Promise<void> => writeTokens(client, id, tokens),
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

  async createCodFlow(flow: NewCodFlow): Promise<CodFlowRow | null> {
    try {
      const result = await this.pool.query<PgCodFlowRow>(
        `INSERT INTO cod_flows (store_id, salla_order_id, order_ref, total_amount, currency, state, phone_enc, phone_hash, first_name_enc, delete_after)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (store_id, salla_order_id) DO NOTHING RETURNING ${FLOW_COLUMNS}`,
        [flow.storeId, flow.sallaOrderId, flow.orderRef, flow.totalAmount, flow.currency, flow.state, flow.phoneEnc, flow.phoneHash, flow.firstNameEnc, flow.deleteAfter],
      );
      const row = result.rows[0];
      return row ? toFlow(row) : null;
    } catch (err: unknown) {
      this.logError('createCodFlow', err, { storeId: flow.storeId });
      throw err;
    }
  }

  async getCodFlow(id: number): Promise<CodFlowRow | null> {
    try {
      const result = await this.pool.query<PgCodFlowRow>(`SELECT ${FLOW_COLUMNS} FROM cod_flows WHERE id=$1`, [id]);
      const row = result.rows[0];
      return row ? toFlow(row) : null;
    } catch (err: unknown) {
      this.logError('getCodFlow', err, { flowId: id });
      throw err;
    }
  }

  async getCodFlowByOrder(storeId: number, sallaOrderId: string): Promise<CodFlowRow | null> {
    try {
      const result = await this.pool.query<PgCodFlowRow>(
        `SELECT ${FLOW_COLUMNS} FROM cod_flows WHERE store_id=$1 AND salla_order_id=$2`,
        [storeId, sallaOrderId],
      );
      const row = result.rows[0];
      return row ? toFlow(row) : null;
    } catch (err: unknown) {
      this.logError('getCodFlowByOrder', err, { storeId });
      throw err;
    }
  }

  async markCodFlowSynced(id: number): Promise<void> {
    try {
      await this.pool.query('UPDATE cod_flows SET salla_synced_at=now() WHERE id=$1', [id]);
    } catch (err: unknown) {
      this.logError('markCodFlowSynced', err, { flowId: id });
      throw err;
    }
  }

  async transitionCodFlow(id: number, from: CodState, to: CodState, extra?: CodFlowTransitionExtra): Promise<boolean> {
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

  async listOpenCodFlows(idleSince: Date, afterId: number, limit: number): Promise<OpenCodFlow[]> {
    try {
      const result = await this.pool.query<
        PgCodFlowRow & { updated_at: Date; last_inbound_at: Date | null; handoff_open: boolean }
      >(
        `SELECT f.*,
           (SELECT max(m.created_at) FROM conversation_messages m
             WHERE m.conversation_id = c.id AND m.direction = 'inbound') AS last_inbound_at,
           EXISTS (SELECT 1 FROM handoffs h
             WHERE h.conversation_id = c.id AND h.status IN ('pending', 'assigned')) AS handoff_open
         FROM cod_flows f
         JOIN stores s ON s.id = f.store_id AND s.status = 'active'
         LEFT JOIN conversations c ON c.store_id = f.store_id AND c.customer_phone_hash = f.phone_hash
         WHERE f.state IN ('new', 'awaiting', 'reminded') AND f.updated_at <= $1 AND f.id > $2
         ORDER BY f.id LIMIT $3`,
        [idleSince, afterId, limit],
      );
      return result.rows.map((row) => ({
        flow: toFlow(row),
        updatedAt: row.updated_at,
        lastInboundAt: row.last_inbound_at,
        handoffOpen: row.handoff_open,
      }));
    } catch (err: unknown) {
      this.logError('listOpenCodFlows', err, {});
      throw err;
    }
  }

  async getStaffCallList(storeId: number): Promise<StaffCallListItem[]> {
    try {
      const result = await this.pool.query<StaffCallListItem>(
        `SELECT id, store_id, source, salla_order_id, title, total_amount, currency, state, phone_enc, first_name_enc, input_enc, created_at, updated_at
         FROM staff_call_list_view WHERE store_id = $1 ORDER BY created_at ASC`,
        [storeId],
      );
      return result.rows;
    } catch (err: unknown) {
      this.logError('getStaffCallList', err, { storeId });
      throw err;
    }
  }

  async getPendingApprovals(storeId: number): Promise<PendingApproval[]> {
    try {
      const result = await this.pool.query<PgPendingApprovalRow>(
        `SELECT id::text as id, store_id, agent_id, tool, risk, input_enc, created_at
         FROM action_requests WHERE store_id = $1 AND status = 'pending' AND expires_at > now() ORDER BY created_at ASC`,
        [storeId],
      );
      return result.rows.map((row): PendingApproval => ({
        id: row.id,
        store_id: Number(row.store_id),
        agent_id: row.agent_id,
        tool: row.tool,
        risk: row.risk,
        reason: `Agent '${row.agent_id}' wants to run '${row.tool}'`,
        input_enc: row.input_enc.toString('utf8'),
        created_at: row.created_at,
      }));
    } catch (err: unknown) {
      this.logError('getPendingApprovals', err, { storeId });
      throw err;
    }
  }

  async createActionRequest(req: NewActionRequest): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO action_requests (
          store_id, agent_id, tool, input_enc, risk, idempotency_key, channel, requested_by, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')`,
        [
          req.storeId,
          req.agentId,
          req.tool,
          Buffer.from(req.inputEnc, 'utf8'),
          req.risk,
          `action_${randomUUID()}`,
          req.channel,
          req.requestedBy,
        ],
      );
    } catch (err: unknown) {
      this.logError('createActionRequest', err, { storeId: req.storeId });
      throw err;
    }
  }

  async decideApproval(storeId: number, actionRequestId: string, decision: ApprovalDecision, decidedBy: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ expires_at: Date }>(
        `UPDATE action_requests SET status = $1
         WHERE id = $2 AND store_id = $3 AND status = 'pending' AND (expires_at <= now()) = $4
         RETURNING expires_at`,
        [decision, actionRequestId, storeId, decision === 'expired'],
      );
      const request = result.rows[0];
      if (!request) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        'INSERT INTO approvals (action_request_id, decision, decided_by, expires_at) VALUES ($1, $2, $3, $4)',
        [actionRequestId, decision, decidedBy, request.expires_at],
      );
      await client.query(
        `INSERT INTO audit_log (store_id, actor, action, target, result, action_request_id, decision)
         VALUES ($1, $2, 'approval.decide', $3, 'ok', $4, $5)`,
        [storeId, decidedBy, `action_request:${actionRequestId}`, actionRequestId, decision],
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

  async claimApprovedAction(storeId: number, actionRequestId: string): Promise<ApprovedAction | null> {
    try {
      const result = await this.pool.query<{ agent_id: string; tool: string; input_enc: Buffer; decided_at: Date }>(
        `UPDATE action_requests r SET status = 'executing', started_at = now()
         FROM approvals a
         WHERE r.id = $1 AND r.store_id = $2 AND r.status = 'approved'
           AND a.action_request_id = r.id AND a.decision = 'approved'
         RETURNING r.agent_id, r.tool, r.input_enc, a.decided_at`,
        [actionRequestId, storeId],
      );
      const row = result.rows[0];
      return row
        ? { agentId: row.agent_id, tool: row.tool, inputEnc: row.input_enc.toString('utf8'), approvedAt: row.decided_at }
        : null;
    } catch (err: unknown) {
      this.logError('claimApprovedAction', err, { storeId, actionRequestId });
      throw err;
    }
  }

  async finishApprovedAction(actionRequestId: string, status: 'executed' | 'not_done' | 'unclear'): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE action_requests SET status = $2, executed_at = CASE WHEN $2 = 'executed' THEN now() END
         WHERE id = $1 AND status = 'executing'`,
        [actionRequestId, status],
      );
    } catch (err: unknown) {
      this.logError('finishApprovedAction', err, { actionRequestId, status });
      throw err;
    }
  }

  async listWaitingApprovedActions(): Promise<Array<{ storeId: number; id: string }>> {
    try {
      const result = await this.pool.query<{ store_id: string; id: string }>(
        `SELECT r.store_id, r.id::text AS id FROM action_requests r
         JOIN approvals a ON a.action_request_id = r.id
         WHERE r.status = 'approved' AND a.decided_at < now() - interval '1 minute'
         ORDER BY a.decided_at LIMIT 100`,
      );
      return result.rows.map((row) => ({ storeId: Number(row.store_id), id: row.id }));
    } catch (err: unknown) {
      this.logError('listWaitingApprovedActions', err, {});
      throw err;
    }
  }

  async closeFailedAction(storeId: number, actionRequestId: string, closedBy: string): Promise<boolean> {
    try {
      const result = await this.pool.query(
        `WITH closed AS (
           UPDATE action_requests SET status = 'closed'
           WHERE id = $1 AND store_id = $2 AND (status IN ('not_done', 'unclear')
             OR (status = 'executing' AND started_at < now() - interval '10 minutes'))
           RETURNING id, store_id
         )
         INSERT INTO audit_log (store_id, actor, action, target, result, action_request_id)
         SELECT store_id, $3, 'approval.close', 'action_request:' || id, 'ok', id FROM closed`,
        [actionRequestId, storeId, closedBy],
      );
      return result.rowCount === 1;
    } catch (err: unknown) {
      this.logError('closeFailedAction', err, { storeId, actionRequestId });
      throw err;
    }
  }

  async getStoreAgents(storeId: number): Promise<StoreAgent[]> {
    try {
      const result = await this.pool.query<PgStoreAgentRow>(
        'SELECT agent_id as id, enabled FROM store_agents WHERE store_id = $1',
        [storeId],
      );
      const overrides = new Map<string, boolean>(result.rows.map((row) => [row.id, row.enabled]));
      return DEFAULT_AGENTS.map((agent): StoreAgent => ({
        ...agent,
        enabled: overrides.get(agent.id) ?? (agent.id === codManifest.id || agent.id === THANK_YOU_AGENT_ID),
      }));
    } catch (err: unknown) {
      this.logError('getStoreAgents', err, { storeId });
      throw err;
    }
  }

  async toggleStoreAgent(storeId: number, agentId: string, enabled: boolean): Promise<boolean> {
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

  async getThankYouReviewLink(storeId: number): Promise<string | null> {
    try {
      const result = await this.pool.query<{ review_link: string | null }>(
        `SELECT settings->>'reviewLink' AS review_link
         FROM store_agents
         WHERE store_id = $1 AND agent_id = $2`,
        [storeId, THANK_YOU_AGENT_ID],
      );
      return result.rows[0]?.review_link ?? null;
    } catch (err: unknown) {
      this.logError('getThankYouReviewLink', err, { storeId });
      throw err;
    }
  }

  async setThankYouReviewLink(storeId: number, reviewLink: string | null): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO store_agents (store_id, agent_id, agent_version, enabled, settings)
         VALUES ($1, $2, $3, true, jsonb_build_object('reviewLink', $4::text))
         ON CONFLICT (store_id, agent_id) DO UPDATE SET
           settings = CASE
             WHEN $4::text IS NULL THEN store_agents.settings - 'reviewLink'
             ELSE jsonb_set(COALESCE(store_agents.settings, '{}'::jsonb), '{reviewLink}', to_jsonb($4::text), true)
           END,
           updated_at = now()`,
        [storeId, THANK_YOU_AGENT_ID, THANK_YOU_AGENT_VERSION, reviewLink],
      );
    } catch (err: unknown) {
      this.logError('setThankYouReviewLink', err, { storeId });
      throw err;
    }
  }

  async claimThankYouDelivery(storeId: number, orderId: string): Promise<boolean> {
    try {
      const result = await this.pool.query<{ order_id: string }>(
        `INSERT INTO agent_delivery_attempts (store_id, agent_id, order_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (store_id, agent_id, order_id) DO NOTHING
         RETURNING order_id`,
        [storeId, THANK_YOU_AGENT_ID, orderId],
      );
      return result.rows.length === 1;
    } catch (err: unknown) {
      this.logError('claimThankYouDelivery', err, { storeId });
      throw err;
    }
  }

  async finishThankYouDelivery(
    storeId: number,
    orderId: string,
    status: 'sent' | 'failed',
  ): Promise<void> {
    try {
      const result = await this.pool.query(
        `UPDATE agent_delivery_attempts
         SET status = $4, updated_at = now()
         WHERE store_id = $1 AND agent_id = $2 AND order_id = $3`,
        [storeId, THANK_YOU_AGENT_ID, orderId, status],
      );
      if (result.rowCount === 0) {
        throw new Error('Thank-you delivery was not claimed');
      }
    } catch (err: unknown) {
      this.logError('finishThankYouDelivery', err, { storeId });
      throw err;
    }
  }

  async getOrCreateConversation(
    storeId: number,
    customerPhoneEnc: string,
    customerPhoneHash: string,
  ): Promise<ConversationRow> {
    try {
      const result = await this.pool.query<PgConversationRow>(
        `INSERT INTO conversations (store_id, customer_phone_enc, customer_phone_hash)
         VALUES ($1, $2, $3)
         ON CONFLICT (store_id, customer_phone_hash) DO UPDATE
           SET customer_phone_enc = EXCLUDED.customer_phone_enc, updated_at = now()
         RETURNING id, store_id, customer_phone_enc, customer_phone_hash, created_at, updated_at`,
        [storeId, customerPhoneEnc, customerPhoneHash],
      );
      const row = result.rows[0];
      if (!row) throw new Error('Failed to create or retrieve conversation');
      return toConversation(row);
    } catch (err: unknown) {
      this.logError('getOrCreateConversation', err, { storeId });
      throw err;
    }
  }

  async recordConversationMessage(message: NewConversationMessage): Promise<number | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ id: string | number }>(
        `INSERT INTO conversation_messages (
           store_id, conversation_id, provider_message_id, idempotency_key,
           direction, sender, message_type, body_enc, status
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [
          message.storeId,
          message.conversationId,
          message.providerMessageId,
          message.idempotencyKey,
          message.direction,
          message.sender,
          message.type,
          message.bodyEnc,
          message.status,
        ],
      );
      if (result.rows[0]) {
        await client.query('UPDATE conversations SET updated_at=now() WHERE id=$1 AND store_id=$2', [
          message.conversationId,
          message.storeId,
        ]);
        await client.query(
          `UPDATE handoffs SET updated_at=now()
           WHERE conversation_id=$1 AND store_id=$2 AND status IN ('pending','assigned')`,
          [message.conversationId, message.storeId],
        );
      }
      await client.query('COMMIT');
      return result.rows[0] ? Number(result.rows[0].id) : null;
    } catch (err: unknown) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      this.logError('recordConversationMessage', err, { storeId: message.storeId });
      throw err;
    } finally {
      client.release();
    }
  }

  async getConversationMessageByIdempotencyKey(
    storeId: number,
    idempotencyKey: string,
  ): Promise<ConversationMessageRow | null> {
    try {
      const result = await this.pool.query<PgConversationMessageRow>(
        `SELECT id, store_id, conversation_id, provider_message_id, idempotency_key,
                direction, sender, message_type, body_enc, status, created_at
         FROM conversation_messages WHERE store_id=$1 AND idempotency_key=$2`,
        [storeId, idempotencyKey],
      );
      return result.rows[0] ? toConversationMessage(result.rows[0]) : null;
    } catch (err: unknown) {
      this.logError('getConversationMessageByIdempotencyKey', err, { storeId });
      throw err;
    }
  }

  async updateConversationMessageBody(
    storeId: number,
    providerMessageId: string,
    bodyEnc: string,
  ): Promise<void> {
    try {
      const result = await this.pool.query(
        `UPDATE conversation_messages SET body_enc=$3
         WHERE store_id=$1 AND provider_message_id=$2`,
        [storeId, providerMessageId, bodyEnc],
      );
      if (!result.rowCount) throw new Error('Conversation message was not found');
    } catch (err: unknown) {
      this.logError('updateConversationMessageBody', err, { storeId });
      throw err;
    }
  }

  async finishConversationMessage(
    messageId: number,
    status: 'sent' | 'failed',
    providerMessageId?: string | null,
  ): Promise<void> {
    try {
      const result = await this.pool.query(
        `UPDATE conversation_messages
         SET status=$2, provider_message_id=COALESCE($3, provider_message_id)
         WHERE id=$1`,
        [messageId, status, providerMessageId ?? null],
      );
      if (!result.rowCount) throw new Error('Conversation message was not reserved');
    } catch (err: unknown) {
      this.logError('finishConversationMessage', err, { messageId, status });
      throw err;
    }
  }

  async getOpenHandoff(storeId: number, conversationId: number): Promise<HandoffSummaryRow | null> {
    try {
      const result = await this.pool.query<PgHandoffRow>(
        `SELECT ${HANDOFF_COLUMNS}
         FROM handoffs h
         JOIN conversations c ON c.id=h.conversation_id AND c.store_id=h.store_id
         WHERE h.store_id=$1 AND h.conversation_id=$2 AND h.status IN ('pending','assigned')
         ORDER BY h.created_at DESC LIMIT 1`,
        [storeId, conversationId],
      );
      return result.rows[0] ? toHandoff(result.rows[0]) : null;
    } catch (err: unknown) {
      this.logError('getOpenHandoff', err, { storeId, conversationId });
      throw err;
    }
  }

  async createHandoff(
    input: NewHandoff,
  ): Promise<{ handoff: HandoffSummaryRow; created: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const conversation = await client.query(
        'SELECT id FROM conversations WHERE id=$1 AND store_id=$2 FOR UPDATE',
        [input.conversationId, input.storeId],
      );
      if (!conversation.rowCount) throw new Error('Conversation not found for store');

      const existingByMessage = await client.query<PgHandoffRow>(
        `SELECT ${HANDOFF_COLUMNS}
         FROM handoffs h
         JOIN conversations c ON c.id=h.conversation_id AND c.store_id=h.store_id
         WHERE h.store_id=$1 AND h.source_message_id=$2`,
        [input.storeId, input.sourceMessageId],
      );
      if (existingByMessage.rows[0]) {
        await client.query('COMMIT');
        return { handoff: toHandoff(existingByMessage.rows[0]), created: false };
      }

      const existingOpen = await client.query<PgHandoffRow>(
        `SELECT ${HANDOFF_COLUMNS}
         FROM handoffs h
         JOIN conversations c ON c.id=h.conversation_id AND c.store_id=h.store_id
         WHERE h.store_id=$1 AND h.conversation_id=$2 AND h.status IN ('pending','assigned')
         ORDER BY h.created_at DESC LIMIT 1`,
        [input.storeId, input.conversationId],
      );
      if (existingOpen.rows[0]) {
        await client.query('COMMIT');
        return { handoff: toHandoff(existingOpen.rows[0]), created: false };
      }

      const inserted = await client.query<{ id: string | number }>(
        `INSERT INTO handoffs (store_id, conversation_id, source_message_id, reason_enc)
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [input.storeId, input.conversationId, input.sourceMessageId, input.reasonEnc],
      );
      const id = inserted.rows[0]?.id;
      if (id === undefined) throw new Error('Failed to create handoff');
      const result = await client.query<PgHandoffRow>(
        `SELECT ${HANDOFF_COLUMNS}
         FROM handoffs h
         JOIN conversations c ON c.id=h.conversation_id AND c.store_id=h.store_id
         WHERE h.id=$1`,
        [id],
      );
      const row = result.rows[0];
      if (!row) throw new Error('Created handoff could not be read');
      await client.query('COMMIT');
      return { handoff: toHandoff(row), created: true };
    } catch (err: unknown) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      this.logError('createHandoff', err, { storeId: input.storeId, conversationId: input.conversationId });
      throw err;
    } finally {
      client.release();
    }
  }

  async listHandoffs(storeId: number): Promise<HandoffSummaryRow[]> {
    try {
      const result = await this.pool.query<PgHandoffRow>(
        `SELECT ${HANDOFF_COLUMNS}
         FROM handoffs h
         JOIN conversations c ON c.id=h.conversation_id AND c.store_id=h.store_id
         WHERE h.store_id=$1
         ORDER BY h.updated_at DESC, h.id DESC`,
        [storeId],
      );
      return result.rows.map(toHandoff);
    } catch (err: unknown) {
      this.logError('listHandoffs', err, { storeId });
      throw err;
    }
  }

  async getHandoff(storeId: number, handoffId: number): Promise<HandoffDetailRow | null> {
    try {
      const result = await this.pool.query<PgHandoffRow>(
        `SELECT ${HANDOFF_COLUMNS}
         FROM handoffs h
         JOIN conversations c ON c.id=h.conversation_id AND c.store_id=h.store_id
         WHERE h.store_id=$1 AND h.id=$2`,
        [storeId, handoffId],
      );
      const handoff = result.rows[0];
      if (!handoff) return null;
      const messages = await this.pool.query<PgConversationMessageRow>(
        `SELECT id, store_id, conversation_id, provider_message_id, idempotency_key,
                direction, sender, message_type, body_enc, status, created_at
         FROM conversation_messages
         WHERE store_id=$1 AND conversation_id=$2
         ORDER BY created_at ASC, id ASC`,
        [storeId, handoff.conversation_id],
      );
      return { ...toHandoff(handoff), messages: messages.rows.map(toConversationMessage) };
    } catch (err: unknown) {
      this.logError('getHandoff', err, { storeId, handoffId });
      throw err;
    }
  }

  async claimHandoff(storeId: number, handoffId: number, claimedBy: string): Promise<boolean> {
    try {
      const result = await this.pool.query(
        `UPDATE handoffs SET status='assigned', claimed_by=$3, claimed_at=now(), updated_at=now()
         WHERE store_id=$1 AND id=$2 AND status='pending'`,
        [storeId, handoffId, claimedBy],
      );
      return (result.rowCount ?? 0) === 1;
    } catch (err: unknown) {
      this.logError('claimHandoff', err, { storeId, handoffId });
      throw err;
    }
  }

  async resolveHandoff(storeId: number, handoffId: number, resolvedBy: string): Promise<boolean> {
    try {
      const result = await this.pool.query(
        `UPDATE handoffs SET status='resolved', resolved_by=$3, resolved_at=now(), updated_at=now()
         WHERE store_id=$1 AND id=$2 AND status='assigned' AND claimed_by=$3`,
        [storeId, handoffId, resolvedBy],
      );
      return (result.rowCount ?? 0) === 1;
    } catch (err: unknown) {
      this.logError('resolveHandoff', err, { storeId, handoffId });
      throw err;
    }
  }

  async claimHandoffNotification(handoffId: number): Promise<boolean> {
    try {
      const result = await this.pool.query(
        `UPDATE handoffs SET notification_status='claimed'
         WHERE id=$1 AND notification_status='pending'`,
        [handoffId],
      );
      return (result.rowCount ?? 0) === 1;
    } catch (err: unknown) {
      this.logError('claimHandoffNotification', err, { handoffId });
      throw err;
    }
  }

  async finishHandoffNotification(
    handoffId: number,
    status: Exclude<HandoffNotificationStatus, 'pending' | 'claimed'>,
  ): Promise<void> {
    try {
      const result = await this.pool.query(
        `UPDATE handoffs SET notification_status=$2, updated_at=now()
         WHERE id=$1 AND notification_status='claimed'`,
        [handoffId, status],
      );
      if (!result.rowCount) throw new Error('Handoff notification was not claimed');
    } catch (err: unknown) {
      this.logError('finishHandoffNotification', err, { handoffId, status });
      throw err;
    }
  }

  async getHandoffStaffPhoneEnc(storeId: number): Promise<string | null> {
    try {
      const result = await this.pool.query<{ staff_phone_enc: string | null }>(
        `SELECT settings->>'staffPhoneEnc' AS staff_phone_enc
         FROM store_agents WHERE store_id=$1 AND agent_id=$2`,
        [storeId, HUMAN_HANDOFF_AGENT_ID],
      );
      return result.rows[0]?.staff_phone_enc ?? null;
    } catch (err: unknown) {
      this.logError('getHandoffStaffPhoneEnc', err, { storeId });
      throw err;
    }
  }

  async setHandoffStaffPhoneEnc(storeId: number, phoneEnc: string | null): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO store_agents (store_id, agent_id, agent_version, enabled, settings)
         VALUES ($1,$2,$3,false,
           CASE WHEN $4::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('staffPhoneEnc', $4::text) END)
         ON CONFLICT (store_id, agent_id) DO UPDATE SET
           settings = CASE
             WHEN $4::text IS NULL THEN store_agents.settings - 'staffPhoneEnc'
             ELSE jsonb_set(COALESCE(store_agents.settings, '{}'::jsonb), '{staffPhoneEnc}', to_jsonb($4::text), true)
           END,
           updated_at=now()`,
        [storeId, HUMAN_HANDOFF_AGENT_ID, HUMAN_HANDOFF_AGENT_VERSION, phoneEnc],
      );
    } catch (err: unknown) {
      this.logError('setHandoffStaffPhoneEnc', err, { storeId });
      throw err;
    }
  }

  async listHandoffStaff(storeId: number): Promise<HandoffStaffRow[]> {
    try {
      const result = await this.pool.query<PgHandoffStaffRow>(
        `SELECT id, store_id, name_enc, wa_number_enc, wa_number_hash, role,
                is_active, created_at, updated_at
         FROM handoff_staff
         WHERE store_id = $1 AND is_active = true
         ORDER BY created_at ASC, id ASC`,
        [storeId],
      );
      return result.rows.map(toHandoffStaff);
    } catch (err: unknown) {
      this.logError('listHandoffStaff', err, { storeId });
      throw err;
    }
  }

  async createHandoffStaff(input: NewHandoffStaff): Promise<HandoffStaffRow> {
    try {
      const result = await this.pool.query<PgHandoffStaffRow>(
        `INSERT INTO handoff_staff (store_id, name_enc, wa_number_enc, wa_number_hash, role, is_active)
         VALUES ($1,$2,$3,$4,$5,true)
         ON CONFLICT (store_id, wa_number_hash) DO UPDATE SET
           name_enc = EXCLUDED.name_enc,
           wa_number_enc = EXCLUDED.wa_number_enc,
           role = EXCLUDED.role,
           is_active = true,
           updated_at = now()
         RETURNING id, store_id, name_enc, wa_number_enc, wa_number_hash, role,
                   is_active, created_at, updated_at`,
        [
          input.storeId,
          input.nameEnc,
          input.waNumberEnc,
          input.waNumberHash,
          input.role ?? 'agent',
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error('Failed to create handoff staff');
      return toHandoffStaff(row);
    } catch (err: unknown) {
      this.logError('createHandoffStaff', err, { storeId: input.storeId });
      throw err;
    }
  }

  async updateHandoffStaff(
    storeId: number,
    id: string,
    patch: HandoffStaffPatch,
  ): Promise<HandoffStaffRow | null> {
    try {
      const result = await this.pool.query<PgHandoffStaffRow>(
        `UPDATE handoff_staff SET
           name_enc = COALESCE($3, name_enc),
           wa_number_enc = COALESCE($4, wa_number_enc),
           wa_number_hash = COALESCE($5, wa_number_hash),
           role = COALESCE($6, role),
           updated_at = now()
         WHERE store_id = $1 AND id = $2
         RETURNING id, store_id, name_enc, wa_number_enc, wa_number_hash, role,
                   is_active, created_at, updated_at`,
        [
          storeId,
          id,
          patch.nameEnc ?? null,
          patch.waNumberEnc ?? null,
          patch.waNumberHash ?? null,
          patch.role ?? null,
        ],
      );
      return result.rows[0] ? toHandoffStaff(result.rows[0]) : null;
    } catch (err: unknown) {
      this.logError('updateHandoffStaff', err, { storeId, id });
      throw err;
    }
  }

  async deactivateHandoffStaff(storeId: number, id: string): Promise<boolean> {
    try {
      const result = await this.pool.query(
        `UPDATE handoff_staff SET is_active = false, updated_at = now()
         WHERE store_id = $1 AND id = $2 AND is_active = true`,
        [storeId, id],
      );
      return (result.rowCount ?? 0) === 1;
    } catch (err: unknown) {
      this.logError('deactivateHandoffStaff', err, { storeId, id });
      throw err;
    }
  }

  async getActionState(storeId: number, agentId: string, shopperHash: string | null): Promise<ActionState> {
    try {
      return await this.readActionState(this.pool, storeId, agentId, shopperHash);
    } catch (err: unknown) {
      this.logError('getActionState', err, { storeId, agentId });
      throw err;
    }
  }

  private async readActionState(
    db: QueryExecutor,
    storeId: number,
    agentId: string,
    shopperHash: string | null,
  ): Promise<ActionState> {
    const result = await db.query<{
      status: string | null;
      global: boolean;
      store: boolean;
      agent: boolean;
      runs: number;
      messages: number;
    }>(
      `SELECT (SELECT status FROM stores WHERE id = $1) AS status,
         EXISTS (SELECT 1 FROM kill_switches WHERE is_on AND scope = 'global') AS global,
         EXISTS (SELECT 1 FROM kill_switches WHERE is_on AND scope = 'store' AND target_id = $1::bigint::text) AS store,
         EXISTS (SELECT 1 FROM kill_switches WHERE is_on AND scope = 'agent' AND target_id = $2) AS agent,
         (SELECT count(*)::int FROM audit_log
           WHERE store_id = $1 AND agent_id = $2 AND decision = 'run'
             AND created_at > now() - interval '1 hour') AS runs,
         (SELECT count(*)::int FROM audit_log
           WHERE store_id = $1 AND agent_id = $2 AND decision = 'run' AND shopper_hash = $3
             AND result <> 'failed' AND created_at > now() - interval '24 hours') AS messages`,
      [storeId, agentId, shopperHash],
    );
    const row = result.rows[0]!;
    return {
      storeStatus: row.status ?? 'unknown',
      killed: { global: row.global, store: row.store, agent: row.agent },
      runsLastHour: row.runs,
      messagesToShopper: row.messages,
    };
  }

  async beginAction(
    action: NewAgentAction,
    evaluate: (state: ActionState) => DecisionResult,
  ): Promise<{ auditId: number; decision: DecisionResult }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('agent-action:' || $1::text, 0))", [action.storeId]);
      const state = await this.readActionState(client, action.storeId, action.agentId, action.shopperHash);
      const decision = evaluate(state);
      const result = { run: 'started', approve: 'waiting_for_approval', refuse: 'refused' }[decision.decision];
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO audit_log (store_id, actor, action, target, result, agent_id, tool, decision, reason, shopper_hash, action_request_id)
         VALUES ($1, $2, 'agent.action', $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [action.storeId, action.actor, action.target, result, action.agentId, action.tool, decision.decision, decision.reason, action.shopperHash, action.actionRequestId],
      );
      await client.query('COMMIT');
      return { auditId: Number(inserted.rows[0]!.id), decision };
    } catch (err: unknown) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      this.logError('beginAction', err, { storeId: action.storeId, tool: action.tool });
      throw err;
    } finally {
      client.release();
    }
  }

  async finishAction(auditId: number, result: 'ok' | 'failed'): Promise<void> {
    try {
      await this.pool.query(
        `WITH done AS (
           UPDATE audit_log SET result = $2 WHERE id = $1 AND result = 'started'
           RETURNING store_id, agent_id, tool
         )
         INSERT INTO agent_usage (store_id, agent_id, month, actions, messages)
         SELECT store_id, agent_id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'), 1,
           CASE WHEN tool LIKE 'whatsapp.%' THEN 1 ELSE 0 END
         FROM done WHERE $2 = 'ok'
         ON CONFLICT (store_id, agent_id, month) DO UPDATE SET
           actions = agent_usage.actions + EXCLUDED.actions,
           messages = agent_usage.messages + EXCLUDED.messages`,
        [auditId, result],
      );
    } catch (err: unknown) {
      this.logError('finishAction', err, { auditId });
      throw err;
    }
  }

  async setKillSwitch(
    scope: KillSwitchScope,
    targetId: string | null,
    on: boolean,
    setBy: string,
    reason: string | null,
  ): Promise<void> {
    try {
      await this.pool.query(
        `WITH changed AS (
           INSERT INTO kill_switches (scope, target_id, is_on, set_by, reason) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (scope, COALESCE(target_id, '')) DO UPDATE SET
             is_on = EXCLUDED.is_on, set_by = EXCLUDED.set_by, reason = EXCLUDED.reason, updated_at = now()
           RETURNING 1
         )
         INSERT INTO audit_log (store_id, actor, action, target, result, reason)
         SELECT CASE WHEN $1 = 'store' THEN $2::bigint END, $4, 'kill_switch.set',
           concat_ws(':', $1, $2), CASE WHEN $3 THEN 'on' ELSE 'off' END, $5 FROM changed`,
        [scope, targetId, on, setBy, reason],
      );
    } catch (err: unknown) {
      this.logError('setKillSwitch', err, { scope, on });
      throw err;
    }
  }

  async listKillSwitches(): Promise<KillSwitchRow[]> {
    try {
      const result = await this.pool.query<{ scope: KillSwitchScope; target_id: string | null; set_by: string; reason: string | null }>(
        'SELECT scope, target_id, set_by, reason FROM kill_switches WHERE is_on ORDER BY scope, target_id',
      );
      return result.rows.map((row) => ({ scope: row.scope, targetId: row.target_id, setBy: row.set_by, reason: row.reason }));
    } catch (err: unknown) {
      this.logError('listKillSwitches', err, {});
      throw err;
    }
  }

  async listUnsyncedCodFlows(idleSince: Date, notBefore: Date): Promise<CodFlowRow[]> {
    try {
      const result = await this.pool.query<PgCodFlowRow>(
        `SELECT f.* FROM cod_flows f JOIN stores s ON s.id = f.store_id AND s.status = 'active'
         WHERE f.state IN ('confirmed', 'cancel_requested') AND f.salla_synced_at IS NULL
           AND f.updated_at BETWEEN $2 AND $1
         ORDER BY random() LIMIT 50`,
        [idleSince, notBefore],
      );
      return result.rows.map(toFlow);
    } catch (err: unknown) {
      this.logError('listUnsyncedCodFlows', err, {});
      throw err;
    }
  }

  async getCartRecoverySettings(storeId: number): Promise<CartRecoverySettings> {
    try {
      const result = await this.pool.query<{ cart_recovery_enabled: boolean; cart_recovery_delay_minutes: number }>(
        'SELECT cart_recovery_enabled, cart_recovery_delay_minutes FROM cart_recovery_settings WHERE store_id = $1',
        [storeId],
      );
      const row = result.rows[0];
      if (!row) return { enabled: false, delayMinutes: 30 };
      return { enabled: row.cart_recovery_enabled, delayMinutes: row.cart_recovery_delay_minutes };
    } catch (err: unknown) {
      this.logError('getCartRecoverySettings', err, { storeId });
      throw err;
    }
  }

  async setCartRecoverySettings(
    storeId: number,
    settings: { enabled?: boolean; delayMinutes?: number },
  ): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO cart_recovery_settings (store_id, cart_recovery_enabled, cart_recovery_delay_minutes)
         VALUES ($1, COALESCE($2, false), COALESCE($3, 30))
         ON CONFLICT (store_id) DO UPDATE SET
           cart_recovery_enabled = COALESCE($2, cart_recovery_settings.cart_recovery_enabled),
           cart_recovery_delay_minutes = COALESCE($3, cart_recovery_settings.cart_recovery_delay_minutes),
           updated_at = now()`,
        [storeId, settings.enabled ?? null, settings.delayMinutes ?? null],
      );
    } catch (err: unknown) {
      this.logError('setCartRecoverySettings', err, { storeId });
      throw err;
    }
  }

  async createCartRecoveryAttempt(input: NewCartRecoveryAttempt): Promise<boolean> {
    try {
      const result = await this.pool.query<{ cart_id: string }>(
        `INSERT INTO cart_recovery_attempts
           (store_id, cart_id, phone_enc, phone_hash, customer_name_enc, scheduled_for)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (store_id, cart_id) DO NOTHING
         RETURNING cart_id`,
        [input.storeId, input.cartId, input.phoneEnc, input.phoneHash, input.customerNameEnc, input.scheduledFor],
      );
      return result.rows.length === 1;
    } catch (err: unknown) {
      this.logError('createCartRecoveryAttempt', err, { storeId: input.storeId, cartId: input.cartId });
      throw err;
    }
  }

  async getCartRecoveryAttempt(storeId: number, cartId: string): Promise<CartRecoveryAttempt | null> {
    try {
      const result = await this.pool.query(
        `SELECT store_id, cart_id, phone_enc, phone_hash, customer_name_enc, scheduled_for,
                cart_recovery_sent_at, status, cancel_reason, order_placed_at
           FROM cart_recovery_attempts WHERE store_id = $1 AND cart_id = $2`,
        [storeId, cartId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        storeId: row.store_id,
        cartId: row.cart_id,
        phoneEnc: row.phone_enc,
        phoneHash: row.phone_hash,
        customerNameEnc: row.customer_name_enc,
        scheduledFor: row.scheduled_for,
        sentAt: row.cart_recovery_sent_at,
        status: row.status,
        cancelReason: row.cancel_reason,
        orderPlacedAt: row.order_placed_at,
      };
    } catch (err: unknown) {
      this.logError('getCartRecoveryAttempt', err, { storeId, cartId });
      throw err;
    }
  }

  async markCartRecoverySent(storeId: number, cartId: string, sentAt: Date): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE cart_recovery_attempts
           SET status = 'sent', cart_recovery_sent_at = $3, updated_at = now()
         WHERE store_id = $1 AND cart_id = $2`,
        [storeId, cartId, sentAt],
      );
    } catch (err: unknown) {
      this.logError('markCartRecoverySent', err, { storeId, cartId });
      throw err;
    }
  }

  async markCartRecoveryCancelled(storeId: number, cartId: string, reason: string): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE cart_recovery_attempts
           SET status = 'cancelled', cancel_reason = $3, updated_at = now()
         WHERE store_id = $1 AND cart_id = $2`,
        [storeId, cartId, reason],
      );
    } catch (err: unknown) {
      this.logError('markCartRecoveryCancelled', err, { storeId, cartId });
      throw err;
    }
  }

  async deferCartRecovery(storeId: number, cartId: string, newScheduledFor: Date): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE cart_recovery_attempts
           SET scheduled_for = $3, updated_at = now()
         WHERE store_id = $1 AND cart_id = $2 AND status = 'scheduled'`,
        [storeId, cartId, newScheduledFor],
      );
    } catch (err: unknown) {
      this.logError('deferCartRecovery', err, { storeId, cartId });
      throw err;
    }
  }

  async markCartRecoveryOrderPlaced(storeId: number, cartId: string, placedAt: Date): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE cart_recovery_attempts
           SET order_placed_at = $3, updated_at = now()
         WHERE store_id = $1 AND cart_id = $2`,
        [storeId, cartId, placedAt],
      );
    } catch (err: unknown) {
      this.logError('markCartRecoveryOrderPlaced', err, { storeId, cartId });
      throw err;
    }
  }

  async listDueCartRecoveryAttempts(now: Date): Promise<CartRecoveryAttempt[]> {
    try {
      const result = await this.pool.query(
        `SELECT store_id, cart_id, phone_enc, phone_hash, customer_name_enc, scheduled_for,
                cart_recovery_sent_at, status, cancel_reason, order_placed_at
           FROM cart_recovery_attempts
           WHERE status = 'scheduled' AND scheduled_for <= $1
           ORDER BY scheduled_for ASC LIMIT 100`,
        [now],
      );
      return result.rows.map((row) => ({
        storeId: row.store_id,
        cartId: row.cart_id,
        phoneEnc: row.phone_enc,
        phoneHash: row.phone_hash,
        customerNameEnc: row.customer_name_enc,
        scheduledFor: row.scheduled_for,
        sentAt: row.cart_recovery_sent_at,
        status: row.status,
        cancelReason: row.cancel_reason,
        orderPlacedAt: row.order_placed_at,
      }));
    } catch (err: unknown) {
      this.logError('listDueCartRecoveryAttempts', err, {});
      throw err;
    }
  }

  async hasMarketingConsent(storeId: number, phoneHash: string): Promise<boolean> {
    try {
      const result = await this.pool.query<{ granted: boolean }>(
        'SELECT granted FROM marketing_consent WHERE store_id = $1 AND phone_hash = $2',
        [storeId, phoneHash],
      );
      return result.rows[0]?.granted === true;
    } catch (err: unknown) {
      this.logError('hasMarketingConsent', err, { storeId });
      throw err;
    }
  }

  async setMarketingConsent(
    storeId: number,
    phoneHash: string,
    granted: boolean,
    source?: string,
  ): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO marketing_consent (store_id, phone_hash, granted, source)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (store_id, phone_hash) DO UPDATE SET
           granted = EXCLUDED.granted,
           source = COALESCE(EXCLUDED.source, marketing_consent.source),
           updated_at = now()`,
        [storeId, phoneHash, granted, source ?? null],
      );
    } catch (err: unknown) {
      this.logError('setMarketingConsent', err, { storeId });
      throw err;
    }
  }

  async listConversationMessages(
    storeId: number,
    conversationId: number,
    limit: number,
  ): Promise<ConversationMessageRow[]> {
    try {
      const result = await this.pool.query(
        `SELECT id, store_id, conversation_id, provider_message_id, idempotency_key,
                direction, sender, type, body_enc, status, created_at
           FROM conversation_messages
           WHERE store_id = $1 AND conversation_id = $2
           ORDER BY id DESC LIMIT $3`,
        [storeId, conversationId, limit],
      );
      return result.rows.reverse().map((row) => ({
        id: row.id,
        storeId: row.store_id,
        conversationId: row.conversation_id,
        providerMessageId: row.provider_message_id,
        idempotencyKey: row.idempotency_key,
        direction: row.direction,
        sender: row.sender,
        type: row.type,
        bodyEnc: row.body_enc,
        status: row.status,
        createdAt: row.created_at,
      }));
    } catch (err: unknown) {
      this.logError('listConversationMessages', err, { storeId, conversationId });
      throw err;
    }
  }

  async getVoiceTokensUsed(storeId: number, date: string): Promise<number> {
    try {
      const result = await this.pool.query<{ total: string }>(
        `SELECT (tokens_in + tokens_out)::text AS total
           FROM voice_llm_usage WHERE store_id = $1 AND date = $2`,
        [storeId, date],
      );
      return result.rows[0] ? Number(result.rows[0].total) : 0;
    } catch (err: unknown) {
      this.logError('getVoiceTokensUsed', err, { storeId });
      throw err;
    }
  }

  async addVoiceTokensUsed(storeId: number, date: string, tokensIn: number, tokensOut: number): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO voice_llm_usage (store_id, date, tokens_in, tokens_out)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (store_id, date) DO UPDATE SET
           tokens_in = voice_llm_usage.tokens_in + EXCLUDED.tokens_in,
           tokens_out = voice_llm_usage.tokens_out + EXCLUDED.tokens_out,
           updated_at = now()`,
        [storeId, date, tokensIn, tokensOut],
      );
    } catch (err: unknown) {
      this.logError('addVoiceTokensUsed', err, { storeId });
      throw err;
    }
  }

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

  private logError(operation: string, err: unknown, context: Record<string, unknown>): void {
    this.log.error({ repo: 'PgRepo', operation, ...context, errorName: err instanceof Error ? err.name : 'UnknownError' }, 'database operation failed');
  }
}