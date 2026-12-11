import type { CodState } from '../cod/stateMachine.js';
import { KeyedMutex } from '../lib/mutex.js';
import type {
  AuditEntry,
  CodFlowRow,
  CodFlowTransitionExtra,
  NewActionRequest,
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

interface MemoryEventRecord extends WebhookEventRow {
  key: string;
}

interface MemoryApprovalRecord extends PendingApproval {
  status: 'pending' | 'approved' | 'rejected';
  decidedBy?: string;
}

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
  {
    id: 'r4-voice-ai',
    name: 'Voice AI Agent',
    description: 'Understands Arabic voice notes and provides AI responses.',
  },
  {
    id: 'r5-human-handoff',
    name: 'Human Handoff Agent',
    description: 'Routes complex customer requests to your human staff.',
  },
];

/**
 * In-memory implementation of {@link Repo} for unit and end-to-end tests.
 * Mirrors {@link PgRepo} semantics (idempotent webhook recording, per-store locking,
 * and compare-and-set COD flow transitions) without external database I/O.
 */
export class MemoryRepo implements Repo {
  readonly events = new Map<number, MemoryEventRecord>();
  readonly keys = new Set<string>();
  readonly stores = new Map<number, StoreRow>();
  readonly tokens = new Map<number, TokenRow>();
  readonly flows = new Map<number, CodFlowRow & { deleteAfter: Date | null }>();
  readonly audits: AuditEntry[] = [];
  readonly agentOverrides = new Map<string, boolean>();
  readonly approvals = new Map<string, MemoryApprovalRecord>();
  readonly staffCallItems: StaffCallListItem[] = [];

  private storeSeq = 1;
  private eventSeq = 1;
  private flowSeq = 1;
  private readonly mutex = new KeyedMutex();

  /** @inheritdoc */
  async recordEvent(event: NewWebhookEvent): Promise<number | null> {
    if (this.keys.has(event.key)) {
      return null;
    }
    this.keys.add(event.key);
    const id = this.eventSeq++;
    this.events.set(id, {
      id,
      source: event.source,
      key: event.key,
      event: event.event,
      merchantId: event.merchantId,
      payloadEnc: event.payloadEnc,
      status: 'received',
    });
    return id;
  }

  /** @inheritdoc */
  async getEvent(id: number): Promise<WebhookEventRow | null> {
    const record = this.events.get(id);
    if (!record) {
      return null;
    }
    return {
      id: record.id,
      source: record.source,
      event: record.event,
      merchantId: record.merchantId,
      payloadEnc: record.payloadEnc,
      status: record.status,
    };
  }

  /** @inheritdoc */
  async markEvent(
    id: number,
    status: Exclude<WebhookEventStatus, 'received'>,
  ): Promise<void> {
    const record = this.events.get(id);
    if (record) {
      record.status = status;
    }
  }

  /** @inheritdoc */
  async upsertStore(sallaMerchantId: string): Promise<StoreRow> {
    for (const store of this.stores.values()) {
      if (store.sallaMerchantId === sallaMerchantId) {
        store.status = 'active';
        return store;
      }
    }
    const created: StoreRow = {
      id: this.storeSeq++,
      sallaMerchantId,
      status: 'active',
    };
    this.stores.set(created.id, created);
    return created;
  }

  /** @inheritdoc */
  async getStoreByMerchant(sallaMerchantId: string): Promise<StoreRow | null> {
    for (const store of this.stores.values()) {
      if (store.sallaMerchantId === sallaMerchantId) {
        return store;
      }
    }
    return null;
  }

  /** @inheritdoc */
  async setStoreStatus(storeId: number, status: string): Promise<void> {
    const store = this.stores.get(storeId);
    if (store) {
      store.status = status;
    }
  }

  /** @inheritdoc */
  async getTokens(storeId: number): Promise<TokenRow | null> {
    const tokens = this.tokens.get(storeId);
    return tokens ? { ...tokens } : null;
  }

  /** @inheritdoc */
  async saveTokens(storeId: number, tokens: TokenRow): Promise<void> {
    this.tokens.set(storeId, { ...tokens });
  }

  /** @inheritdoc */
  async withStoreLock<T>(storeId: number, fn: (tx: TokenTx) => Promise<T>): Promise<T> {
    return this.mutex.run(`store:${storeId}`, (): Promise<T> =>
      fn({
        getTokens: (id: number): Promise<TokenRow | null> => this.getTokens(id),
        saveTokens: (id: number, tokens: TokenRow): Promise<void> =>
          this.saveTokens(id, tokens),
      }),
    );
  }

  /** @inheritdoc */
  async createCodFlow(flow: NewCodFlow): Promise<CodFlowRow | null> {
    for (const existing of this.flows.values()) {
      if (
        existing.storeId === flow.storeId &&
        existing.sallaOrderId === flow.sallaOrderId
      ) {
        return null;
      }
    }
    const row: CodFlowRow & { deleteAfter: Date | null } = {
      id: this.flowSeq++,
      storeId: flow.storeId,
      sallaOrderId: flow.sallaOrderId,
      orderRef: flow.orderRef,
      totalAmount: flow.totalAmount,
      currency: flow.currency,
      state: flow.state,
      phoneEnc: flow.phoneEnc,
      phoneHash: flow.phoneHash,
      firstNameEnc: flow.firstNameEnc,
      waMessageId: null,
      deleteAfter: flow.deleteAfter,
    };
    this.flows.set(row.id, row);
    return row;
  }

  /** @inheritdoc */
  async getCodFlow(id: number): Promise<CodFlowRow | null> {
    return this.flows.get(id) ?? null;
  }

  /** @inheritdoc */
  async transitionCodFlow(
    id: number,
    from: CodState,
    to: CodState,
    extra?: CodFlowTransitionExtra,
  ): Promise<boolean> {
    const flow = this.flows.get(id);
    if (!flow || flow.state !== from) {
      return false;
    }
    flow.state = to;
    if (extra?.waMessageId) {
      flow.waMessageId = extra.waMessageId;
    }
    return true;
  }

  /** @inheritdoc */
  async getStaffCallList(storeId: number): Promise<StaffCallListItem[]> {
    return this.staffCallItems.filter((item) => item.store_id === storeId);
  }

  /** @inheritdoc */
  async getStoreAgents(storeId: number): Promise<StoreAgent[]> {
    return DEFAULT_AGENTS.map((agent): StoreAgent => {
      const override = this.agentOverrides.get(`${storeId}:${agent.id}`);
      return {
        ...agent,
        enabled: override ?? agent.id === 'r1-cod-confirmation',
      };
    });
  }

  /** @inheritdoc */
  async toggleStoreAgent(
    storeId: number,
    agentId: string,
    enabled: boolean,
  ): Promise<boolean> {
    this.agentOverrides.set(`${storeId}:${agentId}`, enabled);
    return true;
  }

  /** @inheritdoc */
  async getPendingApprovals(storeId: number): Promise<PendingApproval[]> {
    return Array.from(this.approvals.values())
      .filter((item) => item.store_id === storeId && item.status === 'pending')
      .map(
        ({ status: _status, decidedBy: _decidedBy, ...approval }): PendingApproval =>
          approval,
      );
  }

  /** @inheritdoc */
  async createActionRequest(req: NewActionRequest): Promise<void> {
    const id = `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    this.approvals.set(id, {
      id,
      store_id: req.storeId,
      agent_id: req.agentId,
      tool: req.tool,
      risk: req.risk,
      reason: req.reason,
      created_at: new Date(),
      status: 'pending',
    });
  }

  /** @inheritdoc */
  async decideApproval(
    storeId: number,
    actionRequestId: string,
    decision: 'approved' | 'rejected',
    decidedBy: string,
  ): Promise<boolean> {
    const item = this.approvals.get(actionRequestId);
    if (!item || item.store_id !== storeId || item.status !== 'pending') {
      return false;
    }
    item.status = decision;
    item.decidedBy = decidedBy;
    return true;
  }

  /** @inheritdoc */
  async audit(entry: AuditEntry): Promise<void> {
    this.audits.push(entry);
  }
}