import { randomUUID } from 'node:crypto';
import type { CodState } from '../cod/stateMachine.js';
import { KeyedMutex } from '../lib/mutex.js';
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
import { codManifest } from '../cod/manifest.js';
import { HUMAN_HANDOFF_AGENT_ID } from '../agents/handoff.js';
import { THANK_YOU_AGENT_ID } from '../agents/templates.js';

interface MemoryEventRecord extends WebhookEventRow {
  key: string;
}

interface MemoryApprovalRecord extends PendingApproval {
  status: 'pending' | ApprovalDecision | 'executing' | 'executed' | 'not_done' | 'unclear' | 'closed';
  expiresAt: Date;
  decidedBy?: string;
  decidedAt?: Date;
  startedAt?: Date;
}

/** Same rule as `staff_call_list_view`: approved, but not done or not known to be done. */
function isUnfinished(item: MemoryApprovalRecord): boolean {
  return (
    item.status === 'not_done' ||
    item.status === 'unclear' ||
    (item.status === 'executing' && item.startedAt!.getTime() < Date.now() - 10 * 60_000)
  );
}

const DEFAULT_AGENTS: ReadonlyArray<Omit<StoreAgent, 'enabled'>> = [
  {
    id: codManifest.id,
    name: 'COD Confirmation Agent',
    description: 'Confirms Cash on Delivery orders via WhatsApp',
  },
  {
    id: THANK_YOU_AGENT_ID,
    name: 'Post-Delivery Thank You',
    description: 'Sends a post-delivery thank-you and includes a review request only when a store link is configured.',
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
    id: HUMAN_HANDOFF_AGENT_ID,
    name: 'Human Handoff Agent',
    description: 'Routes complex customer requests to your human staff.',
  },
];

interface MemoryAction extends NewAgentAction {
  decision: DecisionResult['decision'];
  reason: DecisionResult['reason'];
  result: 'started' | 'waiting_for_approval' | 'refused' | 'ok' | 'failed';
  at: number;
}

type MemoryCodFlow = CodFlowRow & { deleteAfter: Date | null; createdAt: Date; updatedAt: Date };

/**
 * In-memory implementation of {@link Repo} for unit and end-to-end tests.
 * Mirrors {@link PgRepo} semantics (idempotent webhook recording, per-store locking,
 * and compare-and-set COD flow transitions) without external database I/O.
 */
export class MemoryRepo implements Repo {
  readonly events = new Map<number, MemoryEventRecord>();
  readonly keys = new Set<string>();
  readonly queuedEvents = new Set<number>();
  readonly stores = new Map<number, StoreRow>();
  readonly tokens = new Map<number, TokenRow>();
  readonly flows = new Map<number, MemoryCodFlow>();
  readonly audits: AuditEntry[] = [];
  /** Audit rows of agent actions; the ID is the position plus one. */
  readonly actions: MemoryAction[] = [];
  readonly killSwitches: KillSwitchRow[] = [];
  readonly agentOverrides = new Map<string, boolean>();
  readonly thankYouReviewLinks = new Map<number, string>();
  readonly thankYouDeliveries = new Map<string, 'claimed' | 'sent' | 'failed'>();
  readonly conversations = new Map<number, ConversationRow>();
  readonly conversationMessages = new Map<number, ConversationMessageRow>();
  readonly handoffs = new Map<number, HandoffSummaryRow>();
  readonly handoffStaffPhones = new Map<number, string>();
  readonly handoffStaff = new Map<string, HandoffStaffRow>();
  readonly approvals = new Map<string, MemoryApprovalRecord>();

  private storeSeq = 1;
  private eventSeq = 1;
  private flowSeq = 1;
  private conversationSeq = 1;
  private messageSeq = 1;
  private handoffSeq = 1;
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
  async markEventQueued(id: number): Promise<void> {
    this.queuedEvents.add(id);
  }

  /** @inheritdoc */
  async findUnqueuedEvent(key: string): Promise<number | null> {
    for (const event of this.events.values()) {
      if (event.key === key && event.status === 'received' && !this.queuedEvents.has(event.id)) {
        return event.id;
      }
    }
    return null;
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
    const row: MemoryCodFlow = {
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
      sallaSynced: false,
      deleteAfter: flow.deleteAfter,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.flows.set(row.id, row);
    return row;
  }

  /** @inheritdoc */
  async getCodFlow(id: number): Promise<CodFlowRow | null> {
    return this.flows.get(id) ?? null;
  }

  /** @inheritdoc */
  async getCodFlowByOrder(storeId: number, sallaOrderId: string): Promise<CodFlowRow | null> {
    for (const flow of this.flows.values()) {
      if (flow.storeId === storeId && flow.sallaOrderId === sallaOrderId) return flow;
    }
    return null;
  }

  /** @inheritdoc */
  async markCodFlowSynced(id: number): Promise<void> {
    const flow = this.flows.get(id);
    if (flow) flow.sallaSynced = true;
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
    flow.updatedAt = new Date();
    if (extra?.waMessageId) {
      flow.waMessageId = extra.waMessageId;
    }
    return true;
  }

  /** @inheritdoc */
  async listOpenCodFlows(idleSince: Date, afterId: number, limit: number): Promise<OpenCodFlow[]> {
    return Array.from(this.flows.values())
      .filter(
        (flow) =>
          ['new', 'awaiting', 'reminded'].includes(flow.state) &&
          flow.updatedAt <= idleSince &&
          flow.id > afterId &&
          this.stores.get(flow.storeId)?.status === 'active',
      )
      .sort((a, b) => a.id - b.id)
      .slice(0, limit)
      .map((flow) => {
        const conversation = Array.from(this.conversations.values()).find(
          (item) => item.storeId === flow.storeId && item.customerPhoneHash === flow.phoneHash,
        );
        const inbound = Array.from(this.conversationMessages.values())
          .filter((m) => m.conversationId === conversation?.id && m.direction === 'inbound')
          .map((m) => m.createdAt.getTime());
        return {
          flow: { ...flow },
          updatedAt: flow.updatedAt,
          lastInboundAt: inbound.length > 0 ? new Date(Math.max(...inbound)) : null,
          handoffOpen: Array.from(this.handoffs.values()).some(
            (h) => h.conversationId === conversation?.id && h.status !== 'resolved',
          ),
        };
      });
  }

  /** @inheritdoc */
  async getStaffCallList(storeId: number): Promise<StaffCallListItem[]> {
    const unconfirmed = Array.from(this.flows.values())
      .filter((flow) => flow.state === 'unconfirmed')
      .map((flow): StaffCallListItem => ({
        id: String(flow.id),
        store_id: flow.storeId,
        source: 'cod_flow',
        salla_order_id: flow.sallaOrderId,
        title: flow.orderRef,
        total_amount: flow.totalAmount === null ? null : String(flow.totalAmount),
        currency: flow.currency,
        state: flow.state,
        phone_enc: flow.phoneEnc,
        first_name_enc: flow.firstNameEnc,
        input_enc: null,
        created_at: flow.createdAt,
        updated_at: flow.updatedAt,
      }));
    const requests = Array.from(this.approvals.values())
      .filter((item) => (item.status === 'pending' && item.expiresAt <= new Date()) || isUnfinished(item))
      .map((item): StaffCallListItem => ({
        id: item.id,
        store_id: item.store_id,
        source: item.status === 'pending' ? 'expired_approval' : 'failed_action',
        salla_order_id: null,
        title: item.tool,
        total_amount: null,
        currency: null,
        state: item.status === 'pending' ? 'expired' : item.status === 'not_done' ? 'not_done' : 'unclear',
        phone_enc: null,
        first_name_enc: null,
        input_enc: item.input_enc,
        created_at: item.created_at,
        updated_at: item.startedAt ?? item.expiresAt,
      }));
    return [...unconfirmed, ...requests].filter((item) => item.store_id === storeId);
  }

  /** @inheritdoc */
  async getStoreAgents(storeId: number): Promise<StoreAgent[]> {
    return DEFAULT_AGENTS.map((agent): StoreAgent => {
      const override = this.agentOverrides.get(`${storeId}:${agent.id}`);
      return {
        ...agent,
        enabled: override ?? (agent.id === codManifest.id || agent.id === THANK_YOU_AGENT_ID),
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
  async getThankYouReviewLink(storeId: number): Promise<string | null> {
    return this.thankYouReviewLinks.get(storeId) ?? null;
  }

  /** @inheritdoc */
  async setThankYouReviewLink(storeId: number, reviewLink: string | null): Promise<void> {
    if (reviewLink === null) {
      this.thankYouReviewLinks.delete(storeId);
      return;
    }
    this.thankYouReviewLinks.set(storeId, reviewLink);
  }

  /** @inheritdoc */
  async claimThankYouDelivery(storeId: number, orderId: string): Promise<boolean> {
    const key = `${storeId}:${THANK_YOU_AGENT_ID}:${orderId}`;
    if (this.thankYouDeliveries.has(key)) return false;
    this.thankYouDeliveries.set(key, 'claimed');
    return true;
  }

  /** @inheritdoc */
  async finishThankYouDelivery(
    storeId: number,
    orderId: string,
    status: 'sent' | 'failed',
  ): Promise<void> {
    const key = `${storeId}:${THANK_YOU_AGENT_ID}:${orderId}`;
    if (!this.thankYouDeliveries.has(key)) {
      throw new Error('Thank-you delivery was not claimed');
    }
    this.thankYouDeliveries.set(key, status);
  }

  /** @inheritdoc */
  async getOrCreateConversation(
    storeId: number,
    customerPhoneEnc: string,
    customerPhoneHash: string,
  ): Promise<ConversationRow> {
    const existing = Array.from(this.conversations.values()).find(
      (item) => item.storeId === storeId && item.customerPhoneHash === customerPhoneHash,
    );
    if (existing) {
      existing.customerPhoneEnc = customerPhoneEnc;
      existing.updatedAt = new Date();
      return { ...existing };
    }
    const now = new Date();
    const conversation: ConversationRow = {
      id: this.conversationSeq++,
      storeId,
      customerPhoneEnc,
      customerPhoneHash,
      createdAt: now,
      updatedAt: now,
    };
    this.conversations.set(conversation.id, conversation);
    return { ...conversation };
  }

  /** @inheritdoc */
  async recordConversationMessage(message: NewConversationMessage): Promise<number | null> {
    const duplicate = Array.from(this.conversationMessages.values()).some(
      (item) =>
        item.storeId === message.storeId &&
        (item.idempotencyKey === message.idempotencyKey ||
          (message.providerMessageId !== null && item.providerMessageId === message.providerMessageId)),
    );
    if (duplicate) return null;
    const id = this.messageSeq++;
    this.conversationMessages.set(id, { ...message, id, createdAt: new Date() });
    const conversation = this.conversations.get(message.conversationId);
    if (conversation) {
      conversation.updatedAt = new Date();
      for (const handoff of this.handoffs.values()) {
        if (handoff.conversationId === conversation.id && handoff.status !== 'resolved') {
          handoff.updatedAt = conversation.updatedAt;
        }
      }
    }
    return id;
  }

  /** @inheritdoc */
  async getConversationMessageByIdempotencyKey(
    storeId: number,
    idempotencyKey: string,
  ): Promise<ConversationMessageRow | null> {
    const message = Array.from(this.conversationMessages.values()).find(
      (item) => item.storeId === storeId && item.idempotencyKey === idempotencyKey,
    );
    return message ? { ...message } : null;
  }

  /** @inheritdoc */
  async updateConversationMessageBody(
    storeId: number,
    providerMessageId: string,
    bodyEnc: string,
  ): Promise<void> {
    const message = Array.from(this.conversationMessages.values()).find(
      (item) => item.storeId === storeId && item.providerMessageId === providerMessageId,
    );
    if (!message) throw new Error('Conversation message was not found');
    message.bodyEnc = bodyEnc;
  }

  /** @inheritdoc */
  async finishConversationMessage(
    messageId: number,
    status: 'sent' | 'failed',
    providerMessageId?: string | null,
  ): Promise<void> {
    const message = this.conversationMessages.get(messageId);
    if (!message) throw new Error('Conversation message was not reserved');
    message.status = status;
    if (providerMessageId !== undefined) message.providerMessageId = providerMessageId;
  }

  /** @inheritdoc */
  async getOpenHandoff(storeId: number, conversationId: number): Promise<HandoffSummaryRow | null> {
    const handoff = Array.from(this.handoffs.values()).find(
      (item) =>
        item.storeId === storeId &&
        item.conversationId === conversationId &&
        item.status !== 'resolved',
    );
    return handoff ? { ...handoff } : null;
  }

  /** @inheritdoc */
  async createHandoff(
    input: NewHandoff,
  ): Promise<{ handoff: HandoffSummaryRow; created: boolean }> {
    const sourceDuplicate = Array.from(this.handoffs.values()).find(
      (item) => item.storeId === input.storeId && item.sourceMessageId === input.sourceMessageId,
    );
    if (sourceDuplicate) return { handoff: { ...sourceDuplicate }, created: false };
    const open = await this.getOpenHandoff(input.storeId, input.conversationId);
    if (open) return { handoff: open, created: false };

    const conversation = this.conversations.get(input.conversationId);
    if (!conversation || conversation.storeId !== input.storeId) {
      throw new Error('Conversation not found for store');
    }
    const now = new Date();
    const handoff: HandoffSummaryRow = {
      id: this.handoffSeq++,
      storeId: input.storeId,
      conversationId: input.conversationId,
      customerPhoneEnc: conversation.customerPhoneEnc,
      customerPhoneHash: conversation.customerPhoneHash,
      reasonEnc: input.reasonEnc,
      sourceMessageId: input.sourceMessageId,
      status: 'pending',
      claimedBy: null,
      claimedAt: null,
      notificationStatus: 'pending',
      createdAt: now,
      updatedAt: now,
    };
    this.handoffs.set(handoff.id, handoff);
    return { handoff: { ...handoff }, created: true };
  }

  /** @inheritdoc */
  async listHandoffs(storeId: number): Promise<HandoffSummaryRow[]> {
    return Array.from(this.handoffs.values())
      .filter((item) => item.storeId === storeId)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .map((item) => ({ ...item }));
  }

  /** @inheritdoc */
  async getHandoff(storeId: number, handoffId: number): Promise<HandoffDetailRow | null> {
    const handoff = this.handoffs.get(handoffId);
    if (!handoff || handoff.storeId !== storeId) return null;
    const messages = Array.from(this.conversationMessages.values())
      .filter((item) => item.storeId === storeId && item.conversationId === handoff.conversationId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id)
      .map((item) => ({ ...item }));
    return { ...handoff, messages };
  }

  /** @inheritdoc */
  async claimHandoff(storeId: number, handoffId: number, claimedBy: string): Promise<boolean> {
    const handoff = this.handoffs.get(handoffId);
    if (!handoff || handoff.storeId !== storeId || handoff.status !== 'pending') return false;
    handoff.status = 'assigned';
    handoff.claimedBy = claimedBy;
    handoff.claimedAt = new Date();
    handoff.updatedAt = new Date();
    return true;
  }

  /** @inheritdoc */
  async resolveHandoff(storeId: number, handoffId: number, resolvedBy: string): Promise<boolean> {
    const handoff = this.handoffs.get(handoffId);
    if (
      !handoff ||
      handoff.storeId !== storeId ||
      handoff.status !== 'assigned' ||
      handoff.claimedBy !== resolvedBy
    ) return false;
    handoff.status = 'resolved';
    handoff.updatedAt = new Date();
    return true;
  }

  /** @inheritdoc */
  async claimHandoffNotification(handoffId: number): Promise<boolean> {
    const handoff = this.handoffs.get(handoffId);
    if (!handoff || handoff.notificationStatus !== 'pending') return false;
    handoff.notificationStatus = 'claimed';
    return true;
  }

  /** @inheritdoc */
  async finishHandoffNotification(
    handoffId: number,
    status: Exclude<HandoffNotificationStatus, 'pending' | 'claimed'>,
  ): Promise<void> {
    const handoff = this.handoffs.get(handoffId);
    if (!handoff || handoff.notificationStatus !== 'claimed') {
      throw new Error('Handoff notification was not claimed');
    }
    handoff.notificationStatus = status;
    handoff.updatedAt = new Date();
  }

  /** @inheritdoc */
  async getHandoffStaffPhoneEnc(storeId: number): Promise<string | null> {
    return this.handoffStaffPhones.get(storeId) ?? null;
  }

  /** @inheritdoc */
  async setHandoffStaffPhoneEnc(storeId: number, phoneEnc: string | null): Promise<void> {
    if (phoneEnc === null) {
      this.handoffStaffPhones.delete(storeId);
      return;
    }
    this.handoffStaffPhones.set(storeId, phoneEnc);
  }

  /** @inheritdoc */
  async listHandoffStaff(storeId: number): Promise<HandoffStaffRow[]> {
    return Array.from(this.handoffStaff.values())
      .filter((item) => item.storeId === storeId && item.isActive)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .map((item) => ({ ...item }));
  }

  /** @inheritdoc */
  async createHandoffStaff(input: NewHandoffStaff): Promise<HandoffStaffRow> {
    const existing = Array.from(this.handoffStaff.values()).find(
      (item) => item.storeId === input.storeId && item.waNumberHash === input.waNumberHash,
    );
    const now = new Date();
    if (existing) {
      existing.nameEnc = input.nameEnc;
      existing.waNumberEnc = input.waNumberEnc;
      existing.role = input.role ?? existing.role;
      existing.isActive = true;
      existing.updatedAt = now;
      return { ...existing };
    }
    const row: HandoffStaffRow = {
      id: randomUUID(),
      storeId: input.storeId,
      nameEnc: input.nameEnc,
      waNumberEnc: input.waNumberEnc,
      waNumberHash: input.waNumberHash,
      role: input.role ?? 'agent',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    this.handoffStaff.set(row.id, row);
    return { ...row };
  }

  /** @inheritdoc */
  async updateHandoffStaff(
    storeId: number,
    id: string,
    patch: HandoffStaffPatch,
  ): Promise<HandoffStaffRow | null> {
    const row = this.handoffStaff.get(id);
    if (!row || row.storeId !== storeId) return null;
    if (patch.waNumberHash !== undefined && patch.waNumberHash !== row.waNumberHash) {
      // Reject a number already owned by another active staff of the same store.
      const clash = Array.from(this.handoffStaff.values()).some(
        (item) =>
          item.storeId === storeId &&
          item.id !== id &&
          item.waNumberHash === patch.waNumberHash,
      );
      if (clash) throw new Error('A staff member with this WhatsApp number already exists');
    }
    if (patch.nameEnc !== undefined) row.nameEnc = patch.nameEnc;
    if (patch.waNumberEnc !== undefined) row.waNumberEnc = patch.waNumberEnc;
    if (patch.waNumberHash !== undefined) row.waNumberHash = patch.waNumberHash;
    if (patch.role !== undefined) row.role = patch.role;
    row.updatedAt = new Date();
    return { ...row };
  }

  /** @inheritdoc */
  async deactivateHandoffStaff(storeId: number, id: string): Promise<boolean> {
    const row = this.handoffStaff.get(id);
    if (!row || row.storeId !== storeId || !row.isActive) return false;
    row.isActive = false;
    row.updatedAt = new Date();
    return true;
  }

  /** @inheritdoc */
  async getPendingApprovals(storeId: number): Promise<PendingApproval[]> {
    return Array.from(this.approvals.values())
      .filter((item) => item.store_id === storeId && item.status === 'pending' && item.expiresAt > new Date())
      .map(
        ({ id, store_id, agent_id, tool, risk, reason, input_enc, created_at }): PendingApproval =>
          ({ id, store_id, agent_id, tool, risk, reason, input_enc, created_at }),
      );
  }

  /** @inheritdoc */
  async createActionRequest(req: NewActionRequest): Promise<void> {
    const id = randomUUID();
    this.approvals.set(id, {
      id,
      store_id: req.storeId,
      agent_id: req.agentId,
      tool: req.tool,
      risk: req.risk,
      reason: `Agent '${req.agentId}' wants to run '${req.tool}'`,
      input_enc: req.inputEnc,
      created_at: new Date(),
      status: 'pending',
      expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
    });
  }

  /** @inheritdoc */
  async decideApproval(
    storeId: number,
    actionRequestId: string,
    decision: ApprovalDecision,
    decidedBy: string,
  ): Promise<boolean> {
    const item = this.approvals.get(actionRequestId);
    if (!item || item.store_id !== storeId || item.status !== 'pending') {
      return false;
    }
    if ((item.expiresAt <= new Date()) !== (decision === 'expired')) {
      return false;
    }
    item.status = decision;
    item.decidedBy = decidedBy;
    item.decidedAt = new Date();
    return true;
  }

  /** @inheritdoc */
  async claimApprovedAction(storeId: number, actionRequestId: string): Promise<ApprovedAction | null> {
    const item = this.approvals.get(actionRequestId);
    if (!item?.decidedAt || item.store_id !== storeId || item.status !== 'approved') return null;
    item.status = 'executing';
    item.startedAt = new Date();
    return { agentId: item.agent_id, tool: item.tool, inputEnc: item.input_enc, approvedAt: item.decidedAt };
  }

  /** @inheritdoc */
  async finishApprovedAction(actionRequestId: string, status: 'executed' | 'not_done' | 'unclear'): Promise<void> {
    const item = this.approvals.get(actionRequestId);
    if (item?.status === 'executing') item.status = status;
  }

  /** @inheritdoc */
  async listWaitingApprovedActions(): Promise<Array<{ storeId: number; id: string }>> {
    return Array.from(this.approvals.values())
      .filter((item) => item.status === 'approved' && item.decidedAt!.getTime() < Date.now() - 60_000)
      .map((item) => ({ storeId: item.store_id, id: item.id }));
  }

  /** @inheritdoc */
  async closeFailedAction(storeId: number, actionRequestId: string, _closedBy: string): Promise<boolean> {
    const item = this.approvals.get(actionRequestId);
    if (!item || item.store_id !== storeId || !isUnfinished(item)) return false;
    item.status = 'closed';
    return true;
  }

  /** @inheritdoc */
  async getActionState(storeId: number, agentId: string, shopperHash: string | null): Promise<ActionState> {
    const isOn = (scope: KillSwitchScope, target: string | null) =>
      this.killSwitches.some((item) => item.scope === scope && item.targetId === target);
    const runs = this.actions.filter(
      (item) => item.storeId === storeId && item.agentId === agentId && item.decision === 'run',
    );
    return {
      storeStatus: this.stores.get(storeId)?.status ?? 'unknown',
      killed: { global: isOn('global', null), store: isOn('store', String(storeId)), agent: isOn('agent', agentId) },
      runsLastHour: runs.filter((item) => item.at > Date.now() - 3_600_000).length,
      messagesToShopper: runs.filter(
        (item) =>
          shopperHash !== null &&
          item.shopperHash === shopperHash &&
          item.result !== 'failed' &&
          item.at > Date.now() - 24 * 3_600_000,
      ).length,
    };
  }

  /** @inheritdoc */
  async beginAction(
    action: NewAgentAction,
    evaluate: (state: ActionState) => DecisionResult,
  ): Promise<{ auditId: number; decision: DecisionResult }> {
    const decision = evaluate(await this.getActionState(action.storeId, action.agentId, action.shopperHash));
    const result = ({ run: 'started', approve: 'waiting_for_approval', refuse: 'refused' } as const)[decision.decision];
    const auditId = this.actions.push({ ...action, ...decision, result, at: Date.now() });
    return { auditId, decision };
  }

  /** @inheritdoc */
  async finishAction(auditId: number, result: 'ok' | 'failed'): Promise<void> {
    const action = this.actions[auditId - 1];
    if (action?.result === 'started') action.result = result;
  }

  /** @inheritdoc */
  async setKillSwitch(
    scope: KillSwitchScope,
    targetId: string | null,
    on: boolean,
    setBy: string,
    reason: string | null,
  ): Promise<void> {
    const index = this.killSwitches.findIndex((item) => item.scope === scope && item.targetId === targetId);
    if (index >= 0) this.killSwitches.splice(index, 1);
    if (on) this.killSwitches.push({ scope, targetId, setBy, reason });
  }

  /** @inheritdoc */
  async listKillSwitches(): Promise<KillSwitchRow[]> {
    return [...this.killSwitches];
  }

  /** @inheritdoc */
  async listUnsyncedCodFlows(idleSince: Date, notBefore: Date): Promise<CodFlowRow[]> {
    return Array.from(this.flows.values())
      .filter(
        (flow) =>
          ['confirmed', 'cancel_requested'].includes(flow.state) &&
          !flow.sallaSynced &&
          flow.updatedAt <= idleSince &&
          flow.updatedAt >= notBefore &&
          this.stores.get(flow.storeId)?.status === 'active',
      )
      .map((flow) => ({ ...flow }));
  }

  /** @inheritdoc */
  async listConversationMessages(
    storeId: number,
    conversationId: number,
    limit: number,
  ): Promise<ConversationMessageRow[]> {
    return Array.from(this.conversationMessages.values())
      .filter((m) => m.storeId === storeId && m.conversationId === conversationId)
      .sort((a, b) => a.id - b.id)
      .slice(-limit);
  }

  readonly voiceLlmUsage = new Map<string, { tokensIn: number; tokensOut: number }>();

  /** @inheritdoc */
  async getVoiceTokensUsed(storeId: number, date: string): Promise<number> {
    const row = this.voiceLlmUsage.get(`${storeId}:${date}`);
    return row ? row.tokensIn + row.tokensOut : 0;
  }

  /** @inheritdoc */
  async addVoiceTokensUsed(storeId: number, date: string, tokensIn: number, tokensOut: number): Promise<void> {
    const key = `${storeId}:${date}`;
    const row = this.voiceLlmUsage.get(key) ?? { tokensIn: 0, tokensOut: 0 };
    row.tokensIn += tokensIn;
    row.tokensOut += tokensOut;
    this.voiceLlmUsage.set(key, row);
  }

  readonly cartRecoverySettings = new Map<number, CartRecoverySettings>();
  readonly cartRecoveryAttempts = new Map<string, CartRecoveryAttempt>();
  readonly marketingConsent = new Map<string, boolean>();

  private cartKey(storeId: number, cartId: string): string {
    return `${storeId}:${cartId}`;
  }

  /** @inheritdoc */
  async getCartRecoverySettings(storeId: number): Promise<CartRecoverySettings> {
    return this.cartRecoverySettings.get(storeId) ?? { enabled: false, delayMinutes: 30 };
  }

  /** @inheritdoc */
  async setCartRecoverySettings(
    storeId: number,
    settings: { enabled?: boolean; delayMinutes?: number },
  ): Promise<void> {
    const current = this.cartRecoverySettings.get(storeId) ?? { enabled: false, delayMinutes: 30 };
    this.cartRecoverySettings.set(storeId, {
      enabled: settings.enabled ?? current.enabled,
      delayMinutes: settings.delayMinutes ?? current.delayMinutes,
    });
  }

  /** @inheritdoc */
  async createCartRecoveryAttempt(input: NewCartRecoveryAttempt): Promise<boolean> {
    const key = this.cartKey(input.storeId, input.cartId);
    if (this.cartRecoveryAttempts.has(key)) return false;
    this.cartRecoveryAttempts.set(key, {
      storeId: input.storeId,
      cartId: input.cartId,
      phoneEnc: input.phoneEnc,
      phoneHash: input.phoneHash,
      customerNameEnc: input.customerNameEnc,
      scheduledFor: input.scheduledFor,
      sentAt: null,
      status: 'scheduled',
      cancelReason: null,
      orderPlacedAt: null,
    });
    return true;
  }

  /** @inheritdoc */
  async getCartRecoveryAttempt(storeId: number, cartId: string): Promise<CartRecoveryAttempt | null> {
    const row = this.cartRecoveryAttempts.get(this.cartKey(storeId, cartId));
    return row ? { ...row } : null;
  }

  /** @inheritdoc */
  async markCartRecoverySent(storeId: number, cartId: string, sentAt: Date): Promise<void> {
    const row = this.cartRecoveryAttempts.get(this.cartKey(storeId, cartId));
    if (!row) return;
    row.sentAt = sentAt;
    row.status = 'sent';
  }

  /** @inheritdoc */
  async markCartRecoveryCancelled(storeId: number, cartId: string, reason: string): Promise<void> {
    const row = this.cartRecoveryAttempts.get(this.cartKey(storeId, cartId));
    if (!row) return;
    row.status = 'cancelled';
    row.cancelReason = reason;
  }

  /** @inheritdoc */
  async deferCartRecovery(storeId: number, cartId: string, newScheduledFor: Date): Promise<void> {
    const row = this.cartRecoveryAttempts.get(this.cartKey(storeId, cartId));
    if (!row) return;
    row.scheduledFor = newScheduledFor;
  }

  /** @inheritdoc */
  async markCartRecoveryOrderPlaced(storeId: number, cartId: string, placedAt: Date): Promise<void> {
    const row = this.cartRecoveryAttempts.get(this.cartKey(storeId, cartId));
    if (!row) return;
    row.orderPlacedAt = placedAt;
  }

  /** @inheritdoc */
  async listDueCartRecoveryAttempts(now: Date): Promise<CartRecoveryAttempt[]> {
    return Array.from(this.cartRecoveryAttempts.values())
      .filter((row) => row.status === 'scheduled' && row.scheduledFor.getTime() <= now.getTime())
      .map((row) => ({ ...row }));
  }

  /** @inheritdoc */
  async hasMarketingConsent(storeId: number, phoneHash: string): Promise<boolean> {
    return this.marketingConsent.get(`${storeId}:${phoneHash}`) ?? false;
  }

  /** @inheritdoc */
  async setMarketingConsent(
    storeId: number,
    phoneHash: string,
    granted: boolean,
    _source?: string,
  ): Promise<void> {
    this.marketingConsent.set(`${storeId}:${phoneHash}`, granted);
  }

  /** @inheritdoc */
  async audit(entry: AuditEntry): Promise<void> {
    this.audits.push(entry);
  }
}