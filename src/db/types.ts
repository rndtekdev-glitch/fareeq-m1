import type { KillSwitchState } from '../core/killswitch.js';
import type { DecisionResult } from '../core/policy.js';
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
  /** `true` once Salla accepted the tag/status for the shopper's answer. */
  sallaSynced: boolean;
}

/** An unanswered COD flow, with what the reminder job needs to know about its shopper. */
export interface OpenCodFlow {
  flow: CodFlowRow;
  /** When the flow entered its current state. */
  updatedAt: Date;
  /** Last WhatsApp text or voice message from this shopper. */
  lastInboundAt: Date | null;
  handoffOpen: boolean;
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

export type ApprovalDecision = 'approved' | 'rejected' | 'expired';

/** Input payload for creating a merchant approval request. */
export interface NewActionRequest {
  storeId: number;
  agentId: string;
  tool: string;
  risk: string;
  /** Tool input encrypted with FieldCrypto; it may contain customer data. */
  inputEnc: string;
  channel: string;
  requestedBy: string;
}

/** Structured audit log entry. Must never contain raw tokens or unencrypted PII. */
export interface AuditEntry {
  storeId: number | null;
  actor: string;
  action: string;
  target?: string;
  result: string;
}

/** What the action gate needs to know before it decides. */
export interface ActionState {
  storeStatus: string;
  killed: KillSwitchState;
  runsLastHour: number;
  messagesToShopper: number;
}

/** One agent action, as written to the audit log. */
export interface NewAgentAction {
  storeId: number;
  agentId: string;
  actor: string;
  tool: string;
  target: string | null;
  shopperHash: string | null;
  /** The approved request this action comes from. */
  actionRequestId: string | null;
}

/** A request that staff approved, taken by one job to run. */
export interface ApprovedAction {
  agentId: string;
  tool: string;
  inputEnc: string;
  approvedAt: Date;
}

export type KillSwitchScope = 'global' | 'store' | 'agent';

export interface KillSwitchRow {
  scope: KillSwitchScope;
  /** Internal store ID, or agent ID. `null` for `global`. */
  targetId: string | null;
  setBy: string;
  reason: string | null;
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
  source: 'cod_flow' | 'expired_approval' | 'failed_action';
  salla_order_id: string | null;
  title: string | null;
  /** Numeric column returned as string by PostgreSQL to preserve decimal precision. */
  total_amount: string | null;
  currency: string | null;
  state: string;
  phone_enc: string | null;
  first_name_enc: string | null;
  /** Encrypted input of an approval request; `null` for a COD order. */
  input_enc: string | null;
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

export type HandoffStatus = 'pending' | 'assigned' | 'resolved';
export type HandoffNotificationStatus = 'pending' | 'claimed' | 'sent' | 'skipped' | 'failed';
export type ConversationMessageDirection = 'inbound' | 'outbound';
export type ConversationMessageSender = 'customer' | 'bot' | 'staff' | 'system';
export type ConversationMessageType = 'text' | 'voice' | 'system';
export type ConversationMessageStatus = 'received' | 'reserved' | 'sent' | 'failed';

export interface ConversationRow {
  id: number;
  storeId: number;
  customerPhoneEnc: string;
  customerPhoneHash: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewConversationMessage {
  storeId: number;
  conversationId: number;
  providerMessageId: string | null;
  idempotencyKey: string;
  direction: ConversationMessageDirection;
  sender: ConversationMessageSender;
  type: ConversationMessageType;
  bodyEnc: string;
  status: ConversationMessageStatus;
}

export interface ConversationMessageRow extends NewConversationMessage {
  id: number;
  createdAt: Date;
}

export interface HandoffSummaryRow {
  id: number;
  storeId: number;
  conversationId: number;
  customerPhoneEnc: string;
  customerPhoneHash: string;
  reasonEnc: string;
  sourceMessageId: string;
  status: HandoffStatus;
  claimedBy: string | null;
  claimedAt: Date | null;
  notificationStatus: HandoffNotificationStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface HandoffDetailRow extends HandoffSummaryRow {
  messages: ConversationMessageRow[];
}

export interface NewHandoff {
  storeId: number;
  conversationId: number;
  sourceMessageId: string;
  reasonEnc: string;
}

/** One staff member on the handoff notification roster. */
export interface HandoffStaffRow {
  id: string;
  storeId: number;
  nameEnc: string;
  waNumberEnc: string;
  waNumberHash: string;
  role: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Input for adding a staff member. Name and number are encrypted by the caller. */
export interface NewHandoffStaff {
  storeId: number;
  nameEnc: string;
  waNumberEnc: string;
  waNumberHash: string;
  role?: string;
}

/** Fields that `updateHandoffStaff` may change; undefined means unchanged. */
export interface HandoffStaffPatch {
  nameEnc?: string;
  waNumberEnc?: string;
  waNumberHash?: string;
  role?: string;
}

/** Per-store cart recovery (R2) settings. Off by default. */
export interface CartRecoverySettings {
  enabled: boolean;
  delayMinutes: number;
}

/** Shape of a scheduled cart recovery attempt. One row per (store, cart). */
export interface CartRecoveryAttempt {
  storeId: number;
  cartId: string;
  phoneEnc: string | null;
  phoneHash: string | null;
  customerNameEnc: string | null;
  scheduledFor: Date;
  sentAt: Date | null;
  status: 'scheduled' | 'sent' | 'cancelled';
  cancelReason: string | null;
  orderPlacedAt: Date | null;
}

/** Input for creating a new cart recovery attempt. */
export interface NewCartRecoveryAttempt {
  storeId: number;
  cartId: string;
  phoneEnc: string;
  phoneHash: string;
  customerNameEnc: string;
  scheduledFor: Date;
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
  /** Tool input encrypted with FieldCrypto. Rows from old versions may hold plain text. */
  input_enc: string;
  created_at: Date;
}

/**
 * Storage repository abstraction implemented by {@link PgRepo} (PostgreSQL)
 * and {@link MemoryRepo} (in-memory test double).
 */
export interface Repo {
  /** Inserts a webhook event idempotently. Returns its internal ID, or `null` if already seen. */
  recordEvent(event: NewWebhookEvent): Promise<number | null>;
  /** Marks an event as safely handed to the job queue. */
  markEventQueued(id: number): Promise<void>;
  /** Returns the ID of an already recorded event that never reached the queue, else `null`. */
  findUnqueuedEvent(key: string): Promise<number | null>;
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
  /** Fetches the COD confirmation flow of a Salla order. */
  getCodFlowByOrder(storeId: number, sallaOrderId: string): Promise<CodFlowRow | null>;
  /** Records that Salla accepted the tag/status for a closed flow. */
  markCodFlowSynced(id: number): Promise<void>;
  /** Atomically transitions a COD flow from `from` to `to` using compare-and-set semantics. */
  transitionCodFlow(
    id: number,
    from: CodState,
    to: CodState,
    extra?: CodFlowTransitionExtra,
  ): Promise<boolean>;

  /**
   * Pages through `new`, `awaiting` and `reminded` flows of active stores that have not changed
   * since `idleSince`, in ID order.
   */
  listOpenCodFlows(idleSince: Date, afterId: number, limit: number): Promise<OpenCodFlow[]>;

  /** Fetches pending staff follow-up items from `staff_call_list_view` for a store. */
  getStaffCallList(storeId: number): Promise<StaffCallListItem[]>;
  /** Lists available agents for a store merged with merchant enablement overrides. */
  getStoreAgents(storeId: number): Promise<StoreAgent[]>;
  /** Enables or disables an agent for a store. */
  toggleStoreAgent(storeId: number, agentId: string, enabled: boolean): Promise<boolean>;
  /** Reads the optional per-store review link for the post-delivery thank-you agent. */
  getThankYouReviewLink(storeId: number): Promise<string | null>;
  /** Saves or clears the optional per-store review link for the post-delivery thank-you agent. */
  setThankYouReviewLink(storeId: number, reviewLink: string | null): Promise<void>;
  /** Reserves the unique post-delivery message for a store/order before sending. */
  claimThankYouDelivery(storeId: number, orderId: string): Promise<boolean>;
  /** Records the outcome of a reserved post-delivery message without releasing its idempotency key. */
  finishThankYouDelivery(storeId: number, orderId: string, status: 'sent' | 'failed'): Promise<void>;

  /** Creates or retrieves the store/customer conversation using its keyed phone hash. */
  getOrCreateConversation(storeId: number, customerPhoneEnc: string, customerPhoneHash: string): Promise<ConversationRow>;
  /** Inserts a message once using provider ID and idempotency key uniqueness. */
  recordConversationMessage(message: NewConversationMessage): Promise<number | null>;
  /** Finds a store-scoped message by its idempotency key for safe retry responses. */
  getConversationMessageByIdempotencyKey(storeId: number, idempotencyKey: string): Promise<ConversationMessageRow | null>;
  /** Replaces the encrypted body after an inbound voice note has been transcribed. */
  updateConversationMessageBody(storeId: number, providerMessageId: string, bodyEnc: string): Promise<void>;
  /** Updates an outbound message after the WhatsApp send attempt. */
  finishConversationMessage(messageId: number, status: 'sent' | 'failed', providerMessageId?: string | null): Promise<void>;
  /** Returns the pending/assigned handoff controlling automation for a conversation. */
  getOpenHandoff(storeId: number, conversationId: number): Promise<HandoffSummaryRow | null>;
  /** Creates a handoff once per source message, or returns the current open handoff. */
  createHandoff(handoff: NewHandoff): Promise<{ handoff: HandoffSummaryRow; created: boolean }>;
  /** Lists handoffs for the authenticated store. */
  listHandoffs(storeId: number): Promise<HandoffSummaryRow[]>;
  /** Reads a store-scoped handoff together with its messages. */
  getHandoff(storeId: number, handoffId: number): Promise<HandoffDetailRow | null>;
  /** Atomically claims a pending handoff and records the staff identity and time. */
  claimHandoff(storeId: number, handoffId: number, claimedBy: string): Promise<boolean>;
  /** Resolves a handoff and returns the conversation to automation. */
  resolveHandoff(storeId: number, handoffId: number, resolvedBy: string): Promise<boolean>;
  /** Claims the optional staff notification so a retry cannot send it twice. */
  claimHandoffNotification(handoffId: number): Promise<boolean>;
  /** Records the outcome of the one-time staff notification attempt. */
  finishHandoffNotification(handoffId: number, status: Exclude<HandoffNotificationStatus, 'pending' | 'claimed'>): Promise<void>;
  /** Reads the encrypted optional staff WhatsApp recipient configured for a store. */
  getHandoffStaffPhoneEnc(storeId: number): Promise<string | null>;
  /** Saves or clears the encrypted optional staff WhatsApp recipient for a store. */
  setHandoffStaffPhoneEnc(storeId: number, phoneEnc: string | null): Promise<void>;

  /** Lists the active handoff staff members for a store, in creation order. */
  listHandoffStaff(storeId: number): Promise<HandoffStaffRow[]>;
  /** Adds a staff member, or restores a deactivated one with the same wa number. */
  createHandoffStaff(input: NewHandoffStaff): Promise<HandoffStaffRow>;
  /** Edits a staff member. Fields may be undefined to leave them unchanged. */
  updateHandoffStaff(
    storeId: number,
    id: string,
    patch: HandoffStaffPatch,
  ): Promise<HandoffStaffRow | null>;
  /** Soft-deactivates a staff member; the row stays for audit. */
  deactivateHandoffStaff(storeId: number, id: string): Promise<boolean>;

  /** Lists pending action requests awaiting merchant approval. */
  getPendingApprovals(storeId: number): Promise<PendingApproval[]>;
  
  /** Creates a new action request in the merchant approval queue. */
  createActionRequest(req: NewActionRequest): Promise<void>;

  /**
   * Records a decision once, in one transaction. `approved` and `rejected` need a request that is
   * still open; `expired` dismisses one whose time has run out.
   */
  decideApproval(
    storeId: number,
    actionRequestId: string,
    decision: ApprovalDecision,
    decidedBy: string,
  ): Promise<boolean>;

  /** Takes an approved request to run it. Only one caller ever gets it; the others get `null`. */
  claimApprovedAction(storeId: number, actionRequestId: string): Promise<ApprovedAction | null>;
  finishApprovedAction(actionRequestId: string, status: 'executed' | 'not_done' | 'unclear'): Promise<void>;
  /** Approved requests that no job has taken for a minute. */
  listWaitingApprovedActions(): Promise<Array<{ storeId: number; id: string }>>;
  /** Staff removed an approved action that did not finish from their list. */
  closeFailedAction(storeId: number, actionRequestId: string, closedBy: string): Promise<boolean>;

  /** Reads kill switches, store status and usage without changing anything. */
  getActionState(storeId: number, agentId: string, shopperHash: string | null): Promise<ActionState>;
  /**
   * Decides on an action and writes its audit row in one step, one action at a time per store,
   * so that parallel jobs cannot go over a limit. An allowed action starts as `started`.
   */
  beginAction(
    action: NewAgentAction,
    evaluate: (state: ActionState) => DecisionResult,
  ): Promise<{ auditId: number; decision: DecisionResult }>;
  /** Sets the final result of a `started` action, once, and adds it to the monthly usage. */
  finishAction(auditId: number, result: 'ok' | 'failed'): Promise<void>;
  setKillSwitch(
    scope: KillSwitchScope,
    targetId: string | null,
    on: boolean,
    setBy: string,
    reason: string | null,
  ): Promise<void>;
  /** Lists the switches that are on. */
  listKillSwitches(): Promise<KillSwitchRow[]>;
  /**
   * Answered COD orders that Salla does not know about, unchanged since `idleSince`.
   * At most 50 random ones, so that orders which keep failing cannot block the rest or use up
   * the hourly limit.
   */
  listUnsyncedCodFlows(idleSince: Date, notBefore: Date): Promise<CodFlowRow[]>;

  /** Reads the cart recovery (R2) settings for a store. Defaults: disabled, 30 minutes. */
  getCartRecoverySettings(storeId: number): Promise<CartRecoverySettings>;
  /** Writes the cart recovery settings for a store. Pass `null` to keep a field unchanged. */
  setCartRecoverySettings(
    storeId: number,
    settings: { enabled?: boolean; delayMinutes?: number },
  ): Promise<void>;
  /**
   * Inserts a cart recovery attempt. Returns `false` when one already exists for the
   * `(store_id, cart_id)` pair (duplicate abandoned.cart deliveries do not resend).
   */
  createCartRecoveryAttempt(input: NewCartRecoveryAttempt): Promise<boolean>;
  /** Reads one cart recovery attempt by its natural key. */
  getCartRecoveryAttempt(storeId: number, cartId: string): Promise<CartRecoveryAttempt | null>;
  /** Marks an attempt as sent and stamps `cart_recovery_sent_at`. */
  markCartRecoverySent(storeId: number, cartId: string, sentAt: Date): Promise<void>;
  /** Marks an attempt as cancelled with a reason; never resent. */
  markCartRecoveryCancelled(storeId: number, cartId: string, reason: string): Promise<void>;
  /** Pushes the attempt's `scheduled_for` forward (used for Riyadh quiet hours). */
  deferCartRecovery(storeId: number, cartId: string, newScheduledFor: Date): Promise<void>;
  /** Records that an order was placed for this cart; the next deliver call will cancel. */
  markCartRecoveryOrderPlaced(storeId: number, cartId: string, placedAt: Date): Promise<void>;
  /** Scheduled attempts whose `scheduled_for <= now`. */
  listDueCartRecoveryAttempts(now: Date): Promise<CartRecoveryAttempt[]>;

  /** PDPL marketing consent check for cart recovery sends. */
  hasMarketingConsent(storeId: number, phoneHash: string): Promise<boolean>;
  /** Writes PDPL marketing consent for a shopper. */
  setMarketingConsent(
    storeId: number,
    phoneHash: string,
    granted: boolean,
    source?: string,
  ): Promise<void>;

  /** Lists the most recent messages of a conversation, oldest-first (limit N). */
  listConversationMessages(storeId: number, conversationId: number, limit: number): Promise<ConversationMessageRow[]>;

  /** Total voice LLM tokens (in + out) used for a store on a given UTC date. */
  getVoiceTokensUsed(storeId: number, date: string): Promise<number>;
  /** Adds token usage to the daily counter. */
  addVoiceTokensUsed(storeId: number, date: string, tokensIn: number, tokensOut: number): Promise<void>;

  /** Appends an entry to the immutable store audit log. */
  audit(entry: AuditEntry): Promise<void>;
}