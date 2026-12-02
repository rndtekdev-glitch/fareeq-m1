// Storage interface used by the app. Two implementations: PgRepo (real) and MemoryRepo (tests).
import type { CodState } from '../cod/stateMachine.js';

export interface StoreRow { id: number; sallaMerchantId: string; status: string }
export interface TokenRow { accessTokenEnc: string; refreshTokenEnc: string; expiresAt: Date }
export interface CodFlowRow {
  id: number; storeId: number; sallaOrderId: string; orderRef: string | null;
  totalAmount: number | null; currency: string | null; state: CodState;
  phoneEnc: string | null; phoneHash: string | null; firstNameEnc: string | null;
  waMessageId: string | null;
}
export interface NewCodFlow {
  storeId: number; sallaOrderId: string; orderRef: string | null; totalAmount: number | null;
  currency: string | null; state: CodState; phoneEnc: string | null; phoneHash: string | null;
  firstNameEnc: string | null; deleteAfter: Date | null;
}

export interface TokenTx {
  getTokens(storeId: number): Promise<TokenRow | null>;
  saveTokens(storeId: number, t: TokenRow): Promise<void>;
}

export interface StaffCallListItem {
  id: string;
  store_id: number;
  source: 'cod_flow' | 'expired_approval';
  salla_order_id: string | null;
  title: string | null;
  total_amount: string | null; // View returns numeric as string
  currency: string | null;
  state: string;
  phone_enc: string | null;
  first_name_enc: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface StoreAgent {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}

export interface PendingApproval {
  id: string; // action_request id
  store_id: number;
  agent_id: string;
  tool: string;
  risk: string;
  reason: string; // M2 mein input_enc hai, but UI ke liye hum tool aur risk dikhayenge
  created_at: Date;
}

export interface Repo {
  /** Insert a webhook event once. Returns its id, or null if the idempotency key was already seen. */
  recordEvent(e: { source: 'salla' | 'meta'; key: string; event: string; merchantId: string | null; payloadEnc: string }): Promise<number | null>;
  getEvent(id: number): Promise<{ id: number; source: string; event: string; merchantId: string | null; payloadEnc: string; status: string } | null>;
  markEvent(id: number, status: 'processed' | 'ignored' | 'failed'): Promise<void>;

  upsertStore(sallaMerchantId: string): Promise<StoreRow>;
  getStoreByMerchant(sallaMerchantId: string): Promise<StoreRow | null>;
  setStoreStatus(storeId: number, status: string): Promise<void>;

  getTokens(storeId: number): Promise<TokenRow | null>;
  saveTokens(storeId: number, t: TokenRow): Promise<void>;
  /** Run fn while holding a per-store lock (Postgres advisory lock + in-process mutex). */
  withStoreLock<T>(storeId: number, fn: (tx: TokenTx) => Promise<T>): Promise<T>;

  createCodFlow(f: NewCodFlow): Promise<CodFlowRow | null>; // null if a flow already exists for that order
  getCodFlow(id: number): Promise<CodFlowRow | null>;
  /** Compare-and-set state change. Returns false if the flow was not in `from`. */
  transitionCodFlow(id: number, from: CodState, to: CodState, extra?: { waMessageId?: string; closed?: boolean }): Promise<boolean>;
  /** Fetch Staff Call List view for a specific store */
  getStaffCallList(storeId: number): Promise<StaffCallListItem[]>;
  getStoreAgents(storeId: number): Promise<StoreAgent[]>;
  toggleStoreAgent(storeId: number, agentId: string, enabled: boolean): Promise<boolean>;
  /** Fetch pending action requests that need merchant approval */
  getPendingApprovals(storeId: number): Promise<PendingApproval[]>;
  /** Update the decision (approved/rejected) for a specific approval */
  decideApproval(storeId: number, actionRequestId: string, decision: 'approved' | 'rejected', decidedBy: string): Promise<boolean>;
  audit(e: { storeId: number | null; actor: string; action: string; target?: string; result: string }): Promise<void>;
}
