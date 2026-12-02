// Postgres implementation of Repo.
import pg from 'pg';
import { KeyedMutex } from '../lib/mutex.js';
import type { CodState } from '../cod/stateMachine.js';
import type { CodFlowRow, NewCodFlow, Repo, StoreRow, TokenRow, TokenTx, StaffCallListItem, PendingApproval, StoreAgent } from './types.js';

type Q = Pick<pg.PoolClient, 'query'>;

const flowCols = `id, store_id, salla_order_id, order_ref, total_amount, currency, state,
  phone_enc, phone_hash, first_name_enc, wa_message_id`;

function toFlow(r: any): CodFlowRow {
  return {
    id: Number(r.id), storeId: Number(r.store_id), sallaOrderId: r.salla_order_id, orderRef: r.order_ref,
    totalAmount: r.total_amount === null ? null : Number(r.total_amount), currency: r.currency,
    state: r.state, phoneEnc: r.phone_enc, phoneHash: r.phone_hash, firstNameEnc: r.first_name_enc,
    waMessageId: r.wa_message_id,
  };
}

async function readTokens(q: Q, storeId: number): Promise<TokenRow | null> {
  const r = await q.query('SELECT access_token_enc, refresh_token_enc, expires_at FROM store_tokens WHERE store_id=$1', [storeId]);
  const row = r.rows[0];
  return row ? { accessTokenEnc: row.access_token_enc, refreshTokenEnc: row.refresh_token_enc, expiresAt: new Date(row.expires_at) } : null;
}

async function writeTokens(q: Q, storeId: number, t: TokenRow) {
  await q.query(
    `INSERT INTO store_tokens (store_id, access_token_enc, refresh_token_enc, expires_at, updated_at)
     VALUES ($1,$2,$3,$4,now())
     ON CONFLICT (store_id) DO UPDATE SET access_token_enc=EXCLUDED.access_token_enc,
       refresh_token_enc=EXCLUDED.refresh_token_enc, expires_at=EXCLUDED.expires_at, updated_at=now()`,
    [storeId, t.accessTokenEnc, t.refreshTokenEnc, t.expiresAt],
  );
}

export class PgRepo implements Repo {
  private mutex = new KeyedMutex();
  constructor(private readonly pool: pg.Pool) {}

  async recordEvent(e: { source: 'salla' | 'meta'; key: string; event: string; merchantId: string | null; payloadEnc: string }) {
    const r = await this.pool.query(
      `INSERT INTO webhook_events (source, idempotency_key, event, merchant_id, payload_enc)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [e.source, e.key, e.event, e.merchantId, e.payloadEnc],
    );
    return r.rows[0] ? Number(r.rows[0].id) : null;
  }
  
  async getEvent(id: number) {
    const r = await this.pool.query('SELECT id, source, event, merchant_id, payload_enc, status FROM webhook_events WHERE id=$1', [id]);
    const x = r.rows[0];
    return x ? { id: Number(x.id), source: x.source, event: x.event, merchantId: x.merchant_id, payloadEnc: x.payload_enc, status: x.status } : null;
  }
  
  async markEvent(id: number, status: 'processed' | 'ignored' | 'failed') {
    await this.pool.query('UPDATE webhook_events SET status=$2, processed_at=now() WHERE id=$1', [id, status]);
  }

  async upsertStore(m: string): Promise<StoreRow> {
    const r = await this.pool.query(
      `INSERT INTO stores (salla_merchant_id) VALUES ($1)
       ON CONFLICT (salla_merchant_id) DO UPDATE SET status='active', uninstalled_at=NULL
       RETURNING id, salla_merchant_id, status`, [m]);
    const x = r.rows[0];
    return { id: Number(x.id), sallaMerchantId: x.salla_merchant_id, status: x.status };
  }
  
  async getStoreByMerchant(m: string) {
    const r = await this.pool.query('SELECT id, salla_merchant_id, status FROM stores WHERE salla_merchant_id=$1', [m]);
    const x = r.rows[0];
    return x ? { id: Number(x.id), sallaMerchantId: x.salla_merchant_id, status: x.status } : null;
  }
  
  async setStoreStatus(id: number, status: string) {
    await this.pool.query(
      `UPDATE stores SET status=$2, uninstalled_at = CASE WHEN $2='uninstalled' THEN now() ELSE uninstalled_at END WHERE id=$1`,
      [id, status]);
  }

  getTokens(id: number) { return readTokens(this.pool, id); }
  saveTokens(id: number, t: TokenRow) { return writeTokens(this.pool, id, t); }

  async withStoreLock<T>(storeId: number, fn: (tx: TokenTx) => Promise<T>): Promise<T> {
    return this.mutex.run(`store:${storeId}`, async () => {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock(hashtext('fareeq-store-' || $1::text))", [storeId]);
        const result = await fn({ getTokens: (s) => readTokens(client, s), saveTokens: (s, t) => writeTokens(client, s, t) });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });
  }

  async createCodFlow(f: NewCodFlow) {
    const r = await this.pool.query(
      `INSERT INTO cod_flows (store_id, salla_order_id, order_ref, total_amount, currency, state, phone_enc, phone_hash, first_name_enc, delete_after)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (store_id, salla_order_id) DO NOTHING RETURNING ${flowCols}`,
      [f.storeId, f.sallaOrderId, f.orderRef, f.totalAmount, f.currency, f.state, f.phoneEnc, f.phoneHash, f.firstNameEnc, f.deleteAfter]);
    return r.rows[0] ? toFlow(r.rows[0]) : null;
  }
  
  async getCodFlow(id: number) {
    const r = await this.pool.query(`SELECT ${flowCols} FROM cod_flows WHERE id=$1`, [id]);
    return r.rows[0] ? toFlow(r.rows[0]) : null;
  }
  
  async transitionCodFlow(id: number, from: CodState, to: CodState, extra?: { waMessageId?: string; closed?: boolean }) {
    const r = await this.pool.query(
      `UPDATE cod_flows SET state=$3, updated_at=now(),
         wa_message_id = COALESCE($4, wa_message_id),
         closed_at = CASE WHEN $5 THEN now() ELSE closed_at END
       WHERE id=$1 AND state=$2`,
      [id, from, to, extra?.waMessageId ?? null, extra?.closed ?? false]);
    return (r.rowCount ?? 0) === 1;
  }

  async getStaffCallList(storeId: number): Promise<StaffCallListItem[]> {
    const r = await this.pool.query(
      `SELECT 
         id, store_id, source, salla_order_id, title, total_amount, currency, 
         state, phone_enc, first_name_enc, created_at, updated_at
       FROM staff_call_list_view
       WHERE store_id = $1
       ORDER BY created_at ASC`,
      [storeId]
    );
    return r.rows;
  }

  async getPendingApprovals(storeId: number): Promise<PendingApproval[]> {
    const r = await this.pool.query(
      `SELECT id::text as id, store_id, agent_id, tool, risk, created_at
       FROM action_requests
       WHERE store_id = $1 AND status = 'pending'
       ORDER BY created_at ASC`,
      [storeId]
    );
    return r.rows.map(row => ({
      ...row,
      store_id: Number(row.store_id),
      reason: `Agent '${row.agent_id}' wants to run '${row.tool}'`
    }));
  }

  async decideApproval(storeId: number, actionRequestId: string, decision: 'approved' | 'rejected', decidedBy: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(
        `UPDATE action_requests SET status = $1, executed_at = CASE WHEN $1 = 'approved' THEN now() ELSE executed_at END
         WHERE id = $2 AND store_id = $3 AND status = 'pending' RETURNING id`,
        [decision, actionRequestId, storeId]
      );
      if (r.rowCount === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        `INSERT INTO approvals (action_request_id, decision, decided_by) VALUES ($1, $2, $3)`,
        [actionRequestId, decision, decidedBy]
      );
      await client.query('COMMIT');
      return true;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  async getStoreAgents(storeId: number): Promise<StoreAgent[]> {
    // 1. Fetch all enabled/disabled overrides for this store
    const r = await this.pool.query(
      `SELECT agent_id as id, enabled FROM store_agents WHERE store_id = $1`,
      [storeId]
    );
    const overrides = new Map(r.rows.map(row => [row.id, row.enabled]));

    // 2. In a real app, you would fetch available templates from the database or code.
    // For now, we mock the list here, merging with the overrides.
    const availableAgents = [
      { id: 'r1-cod-confirmation', name: 'COD Confirmation Agent', description: 'Confirms Cash on Delivery orders via WhatsApp' },
      { id: 'l1-thank-you', name: 'Post-Delivery Thank You', description: 'Sends a WhatsApp thank you message when an order is delivered.' },
      { id: 'l1-low-stock', name: 'Low Stock Alert', description: 'Notifies the merchant when a product stock falls below 5.' }
    ];

    return availableAgents.map(agent => ({
      ...agent,
      enabled: overrides.has(agent.id) ? overrides.get(agent.id) : (agent.id === 'r1-cod-confirmation') // R1 is ON by default
    }));
  }

  async toggleStoreAgent(storeId: number, agentId: string, enabled: boolean): Promise<boolean> {
    try {
      await this.pool.query(
        `INSERT INTO store_agents (store_id, agent_id, agent_version, enabled) 
         VALUES ($1, $2, '1.0.0', $3)
         ON CONFLICT (store_id, agent_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
        [storeId, agentId, enabled]
      );
      return true;
    } catch (e) {
      console.error('Failed to toggle agent:', e);
      return false;
    }
  }

  async audit(e: { storeId: number | null; actor: string; action: string; target?: string; result: string }) {
    await this.pool.query('INSERT INTO audit_log (store_id, actor, action, target, result) VALUES ($1,$2,$3,$4,$5)',
      [e.storeId, e.actor, e.action, e.target ?? null, e.result]);
  }
}