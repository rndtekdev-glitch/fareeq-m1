import type { CodService } from '../cod/service.js';
import type { CartRecoveryService } from '../cart/recovery.js';
import type { VoiceReply } from '../voice/reply.js';
import { VOICE_FALLBACK_TEMPLATE } from '../voice/reply.js';
import { codManifest } from '../cod/manifest.js';
import { HUMAN_HANDOFF_AGENT_ID } from '../agents/handoff.js';
import { THANK_YOU_AGENT_ID, THANK_YOU_MESSAGE } from '../agents/templates.js';
import type { AgentActions } from '../core/actions.js';
import type { ApprovedActions } from '../core/approvals.js';
import type { Repo, StoreAgent } from '../db/types.js';
import { normalizePhone, type FieldCrypto } from '../lib/crypto.js';
import { parseIntent } from '../lib/intent.js';
import { transcribeAudio } from '../lib/stt.js';
import { fieldNames, type Logger } from '../logger.js';
import type { JobData, JobHandler, JobName } from '../queue/queue.js';
import type { TokenManager } from '../salla/tokens.js';
import type { Queue } from '../queue/queue.js';
import {
  readAudioMessages,
  readButtonReplies,
  readTextMessages,
  type WhatsAppClient,
} from '../whatsapp/client.js';

const TEXT_REPLY =
  'شكراً لرسالتك. للتحدث مع أحد موظفي المتجر، أرسل كلمة "موظف".\n\nThank you for your message. To speak with store staff, reply "human".';

export interface HandlerDeps {
  repo: Repo;
  crypto: FieldCrypto;
  cod: CodService;
  cartRecovery: CartRecoveryService;
  voiceReply: VoiceReply;
  /** Every minute: due COD reminders and timeouts, and approved actions that wait too long. */
  sweep: () => Promise<void>;
  tokens: TokenManager;
  actions: AgentActions;
  approved: ApprovedActions;
  /** Read-only: sending goes through `actions`. */
  media: Pick<WhatsAppClient, 'downloadMedia'>;
  queue: Queue;
  log: Logger;
  demoStoreId: string;
}

interface SallaAuthorizeData {
  access_token: string;
  refresh_token: string;
  expires: number | string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAuthorizeData(value: unknown): value is SallaAuthorizeData {
  if (!isRecord(value)) return false;
  return (
    typeof value.access_token === 'string' &&
    typeof value.refresh_token === 'string' &&
    (typeof value.expires === 'number' || typeof value.expires === 'string')
  );
}

/**
 * Salla's delivered slug, plus its default Arabic name for payloads that carry no slug.
 * "completed" (تم التنفيذ) is excluded on purpose: it can precede the actual delivery.
 */
const DELIVERED_STATUSES: ReadonlySet<string> = new Set(['delivered', 'تم التوصيل']);

/**
 * Reads the order out of an `order.status.updated` payload. Salla documents `data` as a
 * status-history entry (`data.id` is NOT the order ID and `data.status` is a localized string)
 * with the order nested under `data.order`; a flat order object is accepted as well.
 */
function readStatusUpdate(data: unknown): {
  order: Record<string, unknown>;
  delivered: boolean;
} | null {
  if (!isRecord(data)) return null;
  const order = isRecord(data.order) ? data.order : data;
  const statuses = [order.status, data.status];
  const slug = statuses
    .map((status) => (isRecord(status) ? status.slug : undefined))
    .find((value): value is string => typeof value === 'string' && value.length > 0);
  const name = statuses
    .map((status) => (isRecord(status) ? status.name : status))
    .find((value): value is string => typeof value === 'string' && value.length > 0);
  const status = (slug ?? name ?? '').trim().toLowerCase();
  return { order, delivered: DELIVERED_STATUSES.has(status) };
}

/** Returns the order's normalized customer phone, or `null`; never substitutes another number. */
function readOrderPhone(order: Record<string, unknown>): string | null {
  if (!isRecord(order.customer)) return null;
  const { mobile, mobile_code: code } = order.customer;
  if (typeof mobile !== 'string' && typeof mobile !== 'number') return null;
  return normalizePhone(mobile, typeof code === 'string' || typeof code === 'number' ? code : null);
}

function readCustomerFirstName(data: unknown): string {
  if (!isRecord(data) || !isRecord(data.customer)) return 'Customer';
  const firstName = data.customer.first_name;
  return typeof firstName === 'string' && firstName.length > 0 ? firstName : 'Customer';
}

function readOptionalId(data: unknown): string | number | undefined {
  if (!isRecord(data)) return undefined;
  return typeof data.id === 'string' || typeof data.id === 'number' ? data.id : undefined;
}

function readHttpsReviewLink(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Creates the background worker job handler.
 */
export function createJobHandler(d: HandlerDeps): JobHandler {
  return async (name: JobName, data: JobData): Promise<void> => {
    if (name === 'cod.sweep') {
      await d.sweep();
      return;
    }
    if (name === 'handoff.notify') {
      if (!('handoffId' in data)) throw new Error('Invalid handoff notification job payload');
      await handleHandoffNotification(d, data.storeId, data.handoffId);
      return;
    }
    if (name === 'action.run') {
      if (!('actionRequestId' in data)) throw new Error('Invalid approved action job payload');
      await d.approved.run(data.storeId, data.actionRequestId);
      return;
    }
    if (!('eventId' in data)) throw new Error('Invalid webhook job payload');
    const { eventId } = data;
    const ev = await d.repo.getEvent(eventId);
    if (!ev || ev.status !== 'received') return;

    try {
      const body: unknown = JSON.parse(d.crypto.decrypt(ev.payloadEnc));
      if (name === 'salla.event') {
        await handleSalla(d, ev.event, body);
      } else {
        await handleMeta(d, body);
      }
      await d.repo.markEvent(eventId, 'processed');
    } catch (err: unknown) {
      d.log.error({ eventId, event: ev.event, errorName: err instanceof Error ? err.name : 'UnknownError' }, 'job failed');
      throw err;
    }
  };
}

async function handleSalla(d: HandlerDeps, event: string, body: unknown): Promise<void> {
  if (!isRecord(body)) return;
  const merchant = String(body.merchant).trim();
  if (merchant !== String(d.demoStoreId).trim()) return;

  const data = body.data;
  d.log.info({ event, merchant, fields: fieldNames(data, 1) }, 'salla event');

  if (event === 'app.store.authorize') {
    if (!isAuthorizeData(data)) throw new Error('Invalid app.store.authorize payload');
    const store = await d.repo.upsertStore(merchant);
    await d.tokens.saveFromAuthorize(store.id, data);
    await d.repo.audit({ storeId: store.id, actor: 'system', action: 'app.store.authorize', result: 'tokens_saved' });
    d.log.info({ event, merchant }, 'tokens saved');
    return;
  }

  const store = await d.repo.getStoreByMerchant(merchant);
  if (!store) {
    d.log.warn({ event, merchant }, 'event for unknown store');
    return;
  }

  if (event === 'app.uninstalled') {
    await d.repo.setStoreStatus(store.id, 'uninstalled');
    await d.repo.audit({ storeId: store.id, actor: 'system', action: 'app.uninstalled', result: 'store_marked' });
    return;
  }

  if (event === 'order.created') {
    if (store.status !== 'active') return;
    // Cart recovery: if this order came from a tracked abandoned cart, cancel the pending send.
    const cartIdForOrder = readOrderCartId(data);
    if (cartIdForOrder) {
      await d.cartRecovery.onOrderCreated(store.id, cartIdForOrder, new Date());
    }
    const codAgent = (await d.repo.getStoreAgents(store.id)).find(
      (agent) => agent.id === codManifest.id,
    );
    if (!codAgent?.enabled) {
      d.log.info({ event, storeId: store.id }, 'COD agent is paused; skipping new order');
      return;
    }
    const result = await d.cod.onOrderCreated(store.id, data);
    d.log.info({ event, result }, 'order.created handled');
    return;
  }

  if (event === 'order.status.updated') {
    if (store.status !== 'active') return;
    const update = readStatusUpdate(data);
    if (update?.delivered) {
      const orderId = readOptionalId(update.order);
      if (orderId === undefined) {
        d.log.warn({ event, storeId: store.id }, 'delivered order has no ID; skipping L1 message');
        return;
      }

      const thankYouAgent = (await d.repo.getStoreAgents(store.id)).find(
        (agent) => agent.id === THANK_YOU_AGENT_ID,
      );
      if (!thankYouAgent?.enabled) {
        d.log.info({ event, storeId: store.id, orderId }, 'post-delivery thank-you agent is paused');
        return;
      }

      const configuredReviewLink = await d.repo.getThankYouReviewLink(store.id);
      const reviewLink = readHttpsReviewLink(configuredReviewLink);
      if (configuredReviewLink && !reviewLink) {
        d.log.warn({ event, storeId: store.id }, 'invalid review link stored; sending thank-you only');
      }

      const phone = readOrderPhone(update.order);
      if (!phone) {
        d.log.warn({ event, storeId: store.id, orderId }, 'delivered order has no usable phone; skipping L1 message');
        return;
      }

      const claimed = await d.repo.claimThankYouDelivery(store.id, String(orderId));
      if (!claimed) {
        d.log.info({ event, storeId: store.id, orderId }, 'post-delivery message already claimed');
        return;
      }

      const message = reviewLink
        ? `${THANK_YOU_MESSAGE}\n\nيسعدنا معرفة رأيك بتجربتك: ${reviewLink}`
        : THANK_YOU_MESSAGE;
      try {
        await d.actions.sendText(
          { storeId: store.id, agentId: THANK_YOU_AGENT_ID, target: `order:${orderId}`, shopperHash: d.crypto.hashPhone(phone) },
          phone,
          message,
        );
      } catch (err: unknown) {
        await d.repo.finishThankYouDelivery(store.id, String(orderId), 'failed');
        d.log.warn({ event, storeId: store.id, errorName: err instanceof Error ? err.name : 'UnknownError' }, 'failed to send L1 message');
        return;
      }
      await d.repo.finishThankYouDelivery(store.id, String(orderId), 'sent');
      await d.repo.audit({ storeId: store.id, actor: `agent:${THANK_YOU_AGENT_ID}`, action: 'order.delivered.thank_you', result: 'success' });
      d.log.info({ event, storeId: store.id, reviewRequestSent: Boolean(reviewLink) }, 'post-delivery message sent');
    }
    return;
  }

  if (event === 'abandoned.cart' || event === 'cart.abandoned') {
    if (store.status !== 'active') return;
    const cartId = readOptionalId(data);
    if (cartId === undefined) {
      d.log.warn({ event, storeId: store.id }, 'abandoned cart has no ID; skipping');
      return;
    }
    const phone = isRecord(data) ? readOrderPhone(data) : null;
    const customerName = readCustomerFirstName(data);
    const outcome = await d.cartRecovery.onAbandonedCart({
      storeId: store.id,
      cartId: String(cartId),
      phone,
      customerName,
      now: new Date(),
    });
    d.log.info({ event, storeId: store.id, cartId, outcome }, 'abandoned cart handled');
  }
}

/** Reads the cart ID from an `order.created` payload if the order came from a tracked cart. */
function readOrderCartId(data: unknown): string | null {
  if (!isRecord(data)) return null;
  if (typeof data.cart_id === 'string' || typeof data.cart_id === 'number') {
    return String(data.cart_id);
  }
  if (isRecord(data.cart)) {
    const { id } = data.cart;
    if (typeof id === 'string' || typeof id === 'number') return String(id);
  }
  return null;
}

interface InboundContext {
  storeId: number;
  conversationId: number;
  phone: string;
}

async function handleMeta(d: HandlerDeps, body: unknown): Promise<void> {
  d.log.info('processing meta webhook event in worker');

  for (const reply of readButtonReplies(body)) {
    const result = await d.cod.onButtonReply(reply);
    d.log.info({ result }, 'button reply handled');
  }

  for (const audio of readAudioMessages(body)) {
    let context: InboundContext | null;
    try {
      context = await recordInboundMessage(d, audio.from, audio.messageId, '[Voice message]', 'voice');
    } catch (err: unknown) {
      d.log.error(
        { messageId: audio.messageId, errorName: err instanceof Error ? err.name : 'UnknownError' },
        'failed to persist inbound voice message',
      );
      await sendPersistenceFailure(d, audio.from, audio.messageId);
      continue;
    }
    if (!context) continue;
    try {
      const openHandoff = await d.repo.getOpenHandoff(context.storeId, context.conversationId);
      if (openHandoff) {
        if (openHandoff.sourceMessageId === audio.messageId) {
          await queueAndAcknowledgeHandoff(d, context, openHandoff.id, audio.messageId);
        } else {
          // Staff read this thread, so give them the words; the bot itself stays silent.
          await transcribeInboundVoice(d, context, audio);
        }
        continue;
      }

      const transcribedText = await transcribeInboundVoice(d, context, audio);
      const intentData = await parseIntent(transcribedText, d.log);
      d.log.info(
        { messageId: audio.messageId, intent: intentData.intent, confidence: intentData.confidence },
        'voice intent parsed',
      );

      // The keyword check keeps voice handoff working when the intent LLM is unconfigured or down.
      if (intentData.intent === 'talk_to_human' || isHumanHandoffIntent(transcribedText)) {
        await requestHumanHandoff(d, context, audio.messageId, transcribedText);
        continue;
      }

      await handleVoiceReply(d, context, audio.messageId, transcribedText);
    } catch (err: unknown) {
      d.log.error(
        { messageId: audio.messageId, errorName: err instanceof Error ? err.name : 'UnknownError' },
        'failed to process audio message',
      );
    }
  }

  for (const message of readTextMessages(body)) {
    let context: InboundContext | null;
    try {
      context = await recordInboundMessage(d, message.from, message.messageId, message.text, 'text');
    } catch (err: unknown) {
      d.log.error(
        { messageId: message.messageId, errorName: err instanceof Error ? err.name : 'UnknownError' },
        'failed to persist inbound text message',
      );
      await sendPersistenceFailure(d, message.from, message.messageId);
      continue;
    }
    if (!context) continue;
    try {
      const openHandoff = await d.repo.getOpenHandoff(context.storeId, context.conversationId);
      if (openHandoff) {
        if (openHandoff.sourceMessageId === message.messageId) {
          await queueAndAcknowledgeHandoff(d, context, openHandoff.id, message.messageId);
        }
        continue;
      }

      if (isHumanHandoffIntent(message.text)) {
        await requestHumanHandoff(d, context, message.messageId, message.text);
      } else {
        await sendConversationMessage(
          d,
          context,
          `bot:reply:${message.messageId}`,
          'bot',
          'text',
          TEXT_REPLY,
        );
      }
    } catch (err: unknown) {
      d.log.error(
        { messageId: message.messageId, errorName: err instanceof Error ? err.name : 'UnknownError' },
        'failed to process text message',
      );
    }
  }
}

/**
 * Replies to a voice note using the R6 LLM. Safety path: a state-change request or an
 * LLM refusal creates a handoff and a fixed acknowledgement is sent. Budget exhaustion or
 * any failure falls back to the fixed template.
 */
async function handleVoiceReply(
  d: HandlerDeps,
  context: InboundContext,
  sourceMessageId: string,
  transcript: string,
): Promise<void> {
  const store = await d.repo.getStoreByMerchant(d.demoStoreId);
  const storeName = store?.sallaMerchantId ?? 'our store';
  const history = await d.repo.listConversationMessages(context.storeId, context.conversationId, 5);
  const decision = await d.voiceReply.generate(
    {
      storeId: context.storeId,
      conversationId: context.conversationId,
      storeName,
      question: transcript,
      catalogSummary: '',
      shopperHash: d.crypto.hashPhone(context.phone),
    },
    history,
  );
  if (decision.kind === 'reply') {
    await sendConversationMessage(d, context, `bot:reply:${sourceMessageId}`, 'bot', 'text', decision.text);
    return;
  }
  if (decision.kind === 'handoff_state_change') {
    await requestHumanHandoff(d, context, sourceMessageId, transcript);
    return;
  }
  if (decision.kind === 'handoff_refusal') {
    await requestHumanHandoff(d, context, sourceMessageId, transcript);
    return;
  }
  await sendConversationMessage(d, context, `bot:reply:${sourceMessageId}`, 'bot', 'text', VOICE_FALLBACK_TEMPLATE);
}

/** Transcribes a persisted voice note and stores the text in the conversation thread. */
async function transcribeInboundVoice(
  d: HandlerDeps,
  context: InboundContext,
  audio: { messageId: string; audioId: string },
): Promise<string> {
  const text = await d.actions.transcribe(
    { storeId: context.storeId, agentId: HUMAN_HANDOFF_AGENT_ID, target: `message:${audio.messageId}` },
    audio.messageId,
    async () => transcribeAudio(await d.media.downloadMedia(audio.audioId), d.log),
  );
  // Keep the "[Voice message]" placeholder when nothing intelligible was heard.
  if (text.trim()) {
    await d.repo.updateConversationMessageBody(
      context.storeId,
      audio.messageId,
      d.crypto.encrypt(text),
    );
  }
  return text;
}

async function recordInboundMessage(
  d: HandlerDeps,
  rawPhone: string,
  providerMessageId: string,
  body: string,
  type: 'text' | 'voice',
): Promise<InboundContext | null> {
  const phone = normalizePhone(rawPhone);
  if (!phone) {
    d.log.warn({ providerMessageId }, 'invalid customer phone in inbound WhatsApp message');
    return null;
  }
  const store = await d.repo.getStoreByMerchant(String(d.demoStoreId));
  if (!store || store.status !== 'active') return null;
  const conversation = await d.repo.getOrCreateConversation(
    store.id,
    d.crypto.encrypt(phone),
    d.crypto.hashPhone(phone),
  );
  await d.repo.recordConversationMessage({
    storeId: store.id,
    conversationId: conversation.id,
    providerMessageId,
    idempotencyKey: `meta:${providerMessageId}`,
    direction: 'inbound',
    sender: 'customer',
    type,
    bodyEnc: d.crypto.encrypt(body),
    status: 'received',
  });
  return { storeId: store.id, conversationId: conversation.id, phone };
}

function isHumanHandoffIntent(text: string): boolean {
  // Fold hamza forms so that "إنسان" and "انسان" both match.
  const value = text.toLowerCase().replace(/[أإآ]/g, 'ا');
  return value.includes('human') || value.includes('agent') || value.includes('انسان') || value.includes('موظف');
}

async function requestHumanHandoff(
  d: HandlerDeps,
  context: InboundContext,
  sourceMessageId: string,
  reason: string,
): Promise<void> {
  let agent: StoreAgent | undefined;
  try {
    agent = (await d.repo.getStoreAgents(context.storeId)).find(
      (item) => item.id === HUMAN_HANDOFF_AGENT_ID,
    );
  } catch (err: unknown) {
    d.log.error(
      { storeId: context.storeId, errorName: err instanceof Error ? err.name : 'UnknownError' },
      'could not verify human handoff agent state',
    );
    await sendHandoffFallback(
      d,
      context,
      sourceMessageId,
      'handoff-failed',
      'تعذر التحقق من توفر التحويل إلى موظف. لم تتم إحالة المحادثة؛ يرجى المحاولة لاحقاً.',
      'We could not verify human handoff availability. The conversation has not been transferred; please try again later.',
    );
    return;
  }
  if (!agent?.enabled) {
    d.log.info({ storeId: context.storeId }, 'handoff disabled for store, skipping creation');
    await sendHandoffFallback(
      d,
      context,
      sourceMessageId,
      'handoff-disabled',
      'التحويل إلى موظف غير متاح حالياً. لم تتم إحالة رسالتك إلى الموظفين؛ يرجى المحاولة لاحقاً.',
      'Human handoff is paused. Your message has not been forwarded to staff; please try again later.',
    );
    return;
  }

  try {
    const result = await d.repo.createHandoff({
      storeId: context.storeId,
      conversationId: context.conversationId,
      sourceMessageId,
      reasonEnc: d.crypto.encrypt(reason),
    });
    if (result.handoff.sourceMessageId !== sourceMessageId) return;
    await queueAndAcknowledgeHandoff(d, context, result.handoff.id, sourceMessageId);
  } catch (err: unknown) {
    d.log.error(
      { storeId: context.storeId, errorName: err instanceof Error ? err.name : 'UnknownError' },
      'failed to persist human handoff',
    );
    await sendHandoffFallback(
      d,
      context,
      sourceMessageId,
      'handoff-failed',
      'تعذر تسجيل طلبك للتحويل إلى موظف. لم تتم إحالة المحادثة؛ يرجى المحاولة لاحقاً.',
      'We could not register your request for a human. The conversation has not been transferred; please try again later.',
    );
  }
}

async function sendPersistenceFailure(d: HandlerDeps, phone: string, providerMessageId: string): Promise<void> {
  try {
    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) return;
    const store = await d.repo.getStoreByMerchant(d.demoStoreId);
    if (!store) return;
    await d.actions.sendText(
      { storeId: store.id, agentId: HUMAN_HANDOFF_AGENT_ID, target: `message:${providerMessageId}` },
      normalizedPhone,
      'تعذر حفظ رسالتك حالياً ولم يتم توجيهها إلى فريق المتجر. يرجى المحاولة لاحقاً.\n\nYour message could not be saved and was not routed to store staff. Please try again later.',
    );
  } catch (err: unknown) {
    d.log.warn(
      { messageId: providerMessageId, errorName: err instanceof Error ? err.name : 'UnknownError' },
      'could not send inbound persistence failure notice',
    );
  }
}

async function queueAndAcknowledgeHandoff(
  d: HandlerDeps,
  context: InboundContext,
  handoffId: number,
  sourceMessageId: string,
): Promise<void> {
  try {
    await d.queue.send('handoff.notify', { handoffId, storeId: context.storeId });
  } catch (err: unknown) {
    d.log.error(
      { handoffId, storeId: context.storeId, errorName: err instanceof Error ? err.name : 'UnknownError' },
      'failed to enqueue handoff notification',
    );
    await sendHandoffFallback(
      d,
      context,
      sourceMessageId,
      'handoff-enqueue-failed',
      'تم حفظ رسالتك، لكن تعذر تأكيد توجيهها إلى فريق المتجر. يرجى التواصل مع المتجر مباشرة إذا كان الأمر عاجلاً.',
      'Your message was saved, but we could not confirm routing to the store team. Please contact the store directly if this is urgent.',
    );
    return;
  }

  await sendHandoffReply(
    d,
    context,
    sourceMessageId,
    'handoff-accepted',
    'تم تسجيل طلبك في صندوق وارد المتجر. سيرد عليك أحد الموظفين في أقرب وقت.\n\nYour request is in the store inbox. A team member will reply as soon as possible.',
  );
}

async function sendHandoffFallback(
  d: HandlerDeps,
  context: InboundContext,
  sourceMessageId: string,
  key: string,
  arabic: string,
  english: string,
): Promise<void> {
  await sendHandoffReply(d, context, sourceMessageId, key, `${arabic}\n\n${english}`);
}

async function sendHandoffReply(
  d: HandlerDeps,
  context: InboundContext,
  sourceMessageId: string,
  key: string,
  body: string,
): Promise<void> {
  try {
    await sendConversationMessage(d, context, `${key}:${sourceMessageId}`, 'system', 'text', body);
  } catch (err: unknown) {
    d.log.warn(
      { storeId: context.storeId, errorName: err instanceof Error ? err.name : 'UnknownError' },
      'failed to send handoff customer response',
    );
  }
}

async function sendConversationMessage(
  d: HandlerDeps,
  context: InboundContext,
  idempotencyKey: string,
  sender: 'bot' | 'system',
  type: 'text' | 'system',
  body: string,
): Promise<void> {
  const messageId = await d.repo.recordConversationMessage({
    storeId: context.storeId,
    conversationId: context.conversationId,
    providerMessageId: null,
    idempotencyKey,
    direction: 'outbound',
    sender,
    type,
    bodyEnc: d.crypto.encrypt(body),
    status: 'reserved',
  });
  if (messageId === null) return;
  let providerMessageId: string | null;
  try {
    providerMessageId = await d.actions.sendText(
      { storeId: context.storeId, agentId: HUMAN_HANDOFF_AGENT_ID, target: `conversation:${context.conversationId}` },
      context.phone,
      body,
    );
  } catch (err: unknown) {
    await d.repo.finishConversationMessage(messageId, 'failed');
    throw err;
  }
  // Outside the catch: a failed status write must not relabel a delivered message as failed.
  await d.repo.finishConversationMessage(messageId, 'sent', providerMessageId);
}

async function handleHandoffNotification(
  d: HandlerDeps,
  storeId: number,
  handoffId: number,
): Promise<void> {
  const handoff = await d.repo.getHandoff(storeId, handoffId);
  if (!handoff) throw new Error('Handoff notification references an unknown store handoff');
  if (!(await d.repo.claimHandoffNotification(handoffId))) return;

  try {
    if (handoff.status === 'resolved') {
      await d.repo.finishHandoffNotification(handoffId, 'skipped');
      return;
    }
    const recipients = await resolveHandoffRecipients(d, storeId);
    if (recipients.length === 0) {
      await d.repo.finishHandoffNotification(handoffId, 'skipped');
      return;
    }
    const body = `New customer handoff #${handoffId} is available in the Fareeq store inbox.`;
    const results = await Promise.all(
      recipients.map(async (phone) => {
        try {
          await d.actions.sendText(
            { storeId, agentId: HUMAN_HANDOFF_AGENT_ID, target: `handoff:${handoffId}` },
            phone,
            body,
          );
          return true;
        } catch (err: unknown) {
          d.log.warn(
            { handoffId, storeId, errorName: err instanceof Error ? err.name : 'UnknownError' },
            'failed to notify one handoff staff recipient',
          );
          return false;
        }
      }),
    );
    const anySent = results.some((ok) => ok);
    await d.repo.finishHandoffNotification(handoffId, anySent ? 'sent' : 'failed');
  } catch (err: unknown) {
    await d.repo.finishHandoffNotification(handoffId, 'failed');
    d.log.error(
      { handoffId, storeId, errorName: err instanceof Error ? err.name : 'UnknownError' },
      'failed to notify configured handoff staff recipient',
    );
  }
}

/**
 * Returns the WhatsApp numbers to notify for a handoff. Prefers the dynamic
 * staff roster. Falls back to the legacy single-number setting and logs that
 * no staff were configured so an operator can fix it.
 */
async function resolveHandoffRecipients(d: HandlerDeps, storeId: number): Promise<string[]> {
  const staff = await d.repo.listHandoffStaff(storeId);
  if (staff.length > 0) {
    return staff.map((row) => d.crypto.decrypt(row.waNumberEnc));
  }
  const phoneEnc = await d.repo.getHandoffStaffPhoneEnc(storeId);
  if (!phoneEnc) {
    d.log.info({ storeId }, 'no staff configured, handoff notification skipped');
    return [];
  }
  d.log.info({ storeId }, 'no staff configured, using store number');
  return [d.crypto.decrypt(phoneEnc)];
}
