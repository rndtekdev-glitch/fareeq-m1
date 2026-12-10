import type { CodState } from '../cod/stateMachine.js';

/** Webhook source system identifier. */
export type WebhookSource = 'salla' | 'meta';

/** Processing lifecycle status of an ingested webhook event. */
export type WebhookEventStatus = 'received' | 'processed' | 'ignored' | 'failed';

/** Persisted merchant store record. */
export interface StoreRow {
  id: number;
  sallaMerchantId: string;
  status: string;
}

/** Encrypted Salla OAuth token pair for a store. */
export interface TokenRow {
  accessTokenEnc: string;
  refreshTokenEnc: string;
  expiresAt: Date;
}

/** Persisted Cash-on-Delivery (COD) confirmation flow record. */
export interface CodFlowRow {
  id: number;
  storeId: number;
  sallaOrderId: string;
  orderRef: string | null;
  totalAmount: number | null;
  currency: string | null;
  state: CodState;
  phoneEnc: string | null;
  phoneHash: string | null;
  firstNameEnc: string | null;
  waMessageId: string | null;
}

/** Input payload for creating a new COD confirmation flow. */
export interface NewCodFlow {
  storeId: number;
  sallaOrderId: string;
  orderRef: string | null;
  totalAmount: number | null;
  currency: string | null;
  state: CodState;
  phoneEnc: string | null;
  phoneHash: string | null;
  firstNameEnc: string | null;
  deleteAfter: Date | null;
}

/** Input payload for recording an inbound webhook event once. */
export interface NewWebhookEvent {
  source: WebhookSource;
  key: string;
  event: string;
  merchantId: string | null;
  payloadEnc: string;
}

/** Stored webhook event record returned by {@link Repo.getEvent}. */
export interface WebhookEventRow {
  id: number;
  source: string;
  event: string;
  merchantId: string | null;
  payloadEnc: string;
  status: string;
}

/** Optional metadata updated during a compare-and-set COD flow transition. */
export interface CodFlowTransitionExtra {
  waMessageId?: string;
  closed?: boolean;
}

/** Input payload for creating a new action request (e.g., human handoff). */
export interface NewActionRequest {
  storeId: number;
  agentId: string;
  tool: string;
  risk: string;
  reason: string;
}

/** Structured audit log entry. Must never contain raw tokens or unencrypted PII. */
export interface AuditEntry {
  storeId: number | null;
  actor: string;
  action: string;
  target?: string;
  result: string;
}

/** Scoped transactional token accessor passed to {@link Repo.withStoreLock} callbacks. */
export interface TokenTx {
  getTokens(storeId: number): Promise<TokenRow | null>;
  saveTokens(storeId: number, tokens: TokenRow): Promise<void>;
}

/** Row projected from `staff_call_list_view` for merchant follow-up calls. */
export interface StaffCallListItem {
  id: string;
  store_id: number;
  source: 'cod_flow' | 'expired_approval';
  salla_order_id: string | null;
  title: string | null;
  /** Numeric column returned as string by PostgreSQL to preserve decimal precision. */
  total_amount: string | null;
  currency: string | null;
  state: string;
  phone_enc: string | null;
  first_name_enc: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Store-level agent configuration returned to the merchant dashboard. */
export interface StoreAgent {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}

/** Pending action request awaiting merchant approval in the dashboard queue. */
export interface PendingApproval {
  id: string;
  store_id: number;
  agent_id: string;
  tool: string;
  risk: string;
  /** Human-readable summary derived from the requesting agent and tool name. */
  reason: string;
  created_at: Date;
}

/**
 * Storage repository abstraction implemented by {@link PgRepo} (PostgreSQL)
 * and {@link MemoryRepo} (in-memory test double).
 */
export interface Repo {
  /** Inserts a webhook event idempotently. Returns its internal ID, or `null` if already seen. */
  recordEvent(event: NewWebhookEvent): Promise<number | null>;
  /** Fetches a stored webhook event by internal ID. */
  getEvent(id: number): Promise<WebhookEventRow | null>;
  /** Updates the processing status of a stored webhook event. */
  markEvent(id: number, status: Exclude<WebhookEventStatus, 'received'>): Promise<void>;

  /** Inserts or reactivates a store record by its Salla merchant ID. */
  upsertStore(sallaMerchantId: string): Promise<StoreRow>;
  /** Looks up a store by its Salla merchant ID. */
  getStoreByMerchant(sallaMerchantId: string): Promise<StoreRow | null>;
  /** Updates the lifecycle status of a store (e.g. `active`, `uninstalled`). */
  setStoreStatus(storeId: number, status: string): Promise<void>;

  /** Retrieves encrypted OAuth tokens for a store. */
  getTokens(storeId: number): Promise<TokenRow | null>;
  /** Persists encrypted OAuth tokens for a store. */
  saveTokens(storeId: number, tokens: TokenRow): Promise<void>;
  /**
   * Executes `fn` while holding a per-store mutual exclusion lock
   * (PostgreSQL transaction advisory lock + in-process keyed mutex).
   */
  withStoreLock<T>(storeId: number, fn: (tx: TokenTx) => Promise<T>): Promise<T>;

  /** Creates a COD confirmation flow, returning `null` if one already exists for the order. */
  createCodFlow(flow: NewCodFlow): Promise<CodFlowRow | null>;
  /** Fetches a COD confirmation flow by internal ID. */
  getCodFlow(id: number): Promise<CodFlowRow | null>;
  /** Atomically transitions a COD flow from `from` to `to` using compare-and-set semantics. */
  transitionCodFlow(
    id: number,
    from: CodState,
    to: CodState,
    extra?: CodFlowTransitionExtra,
  ): Promise<boolean>;

  /** Fetches pending staff follow-up items from `staff_call_list_view` for a store. */
  getStaffCallList(storeId: number): Promise<StaffCallListItem[]>;
  /** Lists available agents for a store merged with merchant enablement overrides. */
  getStoreAgents(storeId: number): Promise<StoreAgent[]>;
  /** Enables or disables an agent for a store. */
  toggleStoreAgent(storeId: number, agentId: string, enabled: boolean): Promise<boolean>;
  
  /** Lists pending action requests awaiting merchant approval. */
  getPendingApprovals(storeId: number): Promise<PendingApproval[]>;
  
  /** Creates a new action request (e.g., human handoff) in the pending queue. */
  createActionRequest(req: NewActionRequest): Promise<void>;

  /** Records a merchant approval or rejection decision atomically inside a transaction. */
  decideApproval(
    storeId: number,
    actionRequestId: string,
    decision: 'approved' | 'rejected',
    decidedBy: string,
  ): Promise<boolean>;

  /** Appends an entry to the immutable store audit log. */
  audit(entry: AuditEntry): Promise<void>;
}