// In-memory Repo for unit tests. Same behaviour as PgRepo for the parts tests rely on.
import { KeyedMutex } from '../lib/mutex.js';
import type { CodState } from '../cod/stateMachine.js';
import type { CodFlowRow, NewCodFlow, Repo, StoreRow, TokenRow, TokenTx } from './types.js';

export class MemoryRepo implements Repo {
  events = new Map<number, { id: number; source: string; key: string; event: string; merchantId: string | null; payloadEnc: string; status: string }>();
  keys = new Set<string>();
  stores = new Map<number, StoreRow>();
  tokens = new Map<number, TokenRow>();
  flows = new Map<number, CodFlowRow & { deleteAfter: Date | null }>();
  audits: Array<{ storeId: number | null; actor: string; action: string; target?: string; result: string }> = [];
  private seq = 1;
  private mutex = new KeyedMutex();

  async recordEvent(e: { source: 'salla' | 'meta'; key: string; event: string; merchantId: string | null; payloadEnc: string }) {
    if (this.keys.has(e.key)) return null;
    this.keys.add(e.key);
    const id = this.seq++;
    this.events.set(id, { id, ...e, status: 'received' });
    return id;
  }
  async getEvent(id: number) { return this.events.get(id) ?? null; }
  async markEvent(id: number, status: 'processed' | 'ignored' | 'failed') { const e = this.events.get(id); if (e) e.status = status; }

  async upsertStore(m: string) {
    for (const s of this.stores.values()) if (s.sallaMerchantId === m) { s.status = 'active'; return s; }
    const s = { id: this.seq++, sallaMerchantId: m, status: 'active' };
    this.stores.set(s.id, s);
    return s;
  }
  async getStoreByMerchant(m: string) { for (const s of this.stores.values()) if (s.sallaMerchantId === m) return s; return null; }
  async setStoreStatus(id: number, status: string) { const s = this.stores.get(id); if (s) s.status = status; }

  async getTokens(id: number) { const t = this.tokens.get(id); return t ? { ...t } : null; }
  async saveTokens(id: number, t: TokenRow) { this.tokens.set(id, { ...t }); }
  async withStoreLock<T>(id: number, fn: (tx: TokenTx) => Promise<T>) {
    return this.mutex.run(`store:${id}`, () => fn({ getTokens: (s) => this.getTokens(s), saveTokens: (s, t) => this.saveTokens(s, t) }));
  }

  async createCodFlow(f: NewCodFlow) {
    for (const x of this.flows.values()) if (x.storeId === f.storeId && x.sallaOrderId === f.sallaOrderId) return null;
    const row = { id: this.seq++, waMessageId: null, ...f };
    this.flows.set(row.id, row);
    return row;
  }
  async getCodFlow(id: number) { return this.flows.get(id) ?? null; }
  async transitionCodFlow(id: number, from: CodState, to: CodState, extra?: { waMessageId?: string }) {
    const f = this.flows.get(id);
    if (!f || f.state !== from) return false;
    f.state = to;
    if (extra?.waMessageId) f.waMessageId = extra.waMessageId;
    return true;
  }
  async audit(e: { storeId: number | null; actor: string; action: string; target?: string; result: string }) { this.audits.push(e); }
}
