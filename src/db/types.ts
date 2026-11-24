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

  audit(e: { storeId: number | null; actor: string; action: string; target?: string; result: string }): Promise<void>;
}
