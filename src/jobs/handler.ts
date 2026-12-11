import type { CodService } from '../cod/service.js';
import type { Repo } from '../db/types.js';
import type { FieldCrypto } from '../lib/crypto.js';
import { parseIntent } from '../lib/intent.js';
import { transcribeAudio } from '../lib/stt.js';
import { fieldNames, type Logger } from '../logger.js';
import type { JobData, JobHandler, JobName } from '../queue/queue.js';
import type { TokenManager } from '../salla/tokens.js';
import {
  readAudioMessages,
  readButtonReplies,
  type WhatsAppClient,
} from '../whatsapp/client.js';

const DEFAULT_FALLBACK_PHONE = '966500000000';

export interface HandlerDeps {
  repo: Repo;
  crypto: FieldCrypto;
  cod: CodService;
  tokens: TokenManager;
  wa: WhatsAppClient;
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

function readOrderStatusName(data: unknown): string {
  if (!isRecord(data)) return '';
  const status = data.status;
  if (isRecord(status) && typeof status.name === 'string') return status.name;
  if (typeof status === 'string') return status;
  return '';
}

function readCustomerMobile(data: unknown): string {
  if (!isRecord(data) || !isRecord(data.customer)) return DEFAULT_FALLBACK_PHONE;
  const mobile = data.customer.mobile;
  return typeof mobile === 'string' && mobile.length > 0 ? mobile : DEFAULT_FALLBACK_PHONE;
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

/**
 * Creates the background worker job handler.
 */
export function createJobHandler(d: HandlerDeps): JobHandler {
  return async (name: JobName, { eventId }: JobData): Promise<void> => {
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
  d.log.info({ event, fields: fieldNames(data, 1) }, 'salla event');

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
    d.log.warn({ event }, 'event for unknown store');
    return;
  }

  if (event === 'app.uninstalled') {
    await d.repo.setStoreStatus(store.id, 'uninstalled');
    await d.repo.audit({ storeId: store.id, actor: 'system', action: 'app.uninstalled', result: 'store_marked' });
    return;
  }

  if (event === 'order.created') {
    if (store.status !== 'active') return;
    const result = await d.cod.onOrderCreated(store.id, data);
    d.log.info({ event, result }, 'order.created handled');
    return;
  }

  if (event === 'order.status.updated') {
    if (store.status !== 'active') return;
    const newStatus = readOrderStatusName(data).toLowerCase();
    if (newStatus === 'delivered' || newStatus === 'completed') {
      const orderId = readOptionalId(data);
      d.log.info({ event, orderId }, 'order delivered, sending L1 thank-you template');
      const phone = readCustomerMobile(data);
      try {
        await d.wa.sendText(phone, 'شكراً لطلبك من متجرنا! نتمنى أن تعجبك مشترياتك.');
        await d.repo.audit({ storeId: store.id, actor: 'agent:l1-thank-you', action: 'order.delivered.thank_you', result: 'success' });
        d.log.info({ event, storeId: store.id }, 'L1 thank-you message sent');
      } catch (err: unknown) {
        d.log.warn({ event, storeId: store.id, errorName: err instanceof Error ? err.name : 'UnknownError' }, 'failed to send L1 message');
      }
    }
    return;
  }

  if (event === 'abandoned.cart' || event === 'cart.abandoned') {
    if (store.status !== 'active') return;
    const cartId = readOptionalId(data);
    d.log.info({ event, cartId }, 'abandoned cart detected, initiating recovery flow');
    const phone = readCustomerMobile(data);
    const customerName = readCustomerFirstName(data);
    try {
      const msg = `مرحباً ${customerName}، لقد تركت بعض المنتجات في سلة التسوق الخاصة بك. هل تريد إكمال طلبك؟`;
      await d.wa.sendText(phone, msg);
      await d.repo.audit({ storeId: store.id, actor: 'agent:r2-cart', action: 'cart.recovery.sent', result: 'success' });
      d.log.info({ event, storeId: store.id, cartId }, 'cart recovery message sent');
    } catch (err: unknown) {
      d.log.warn({ event, storeId: store.id, errorName: err instanceof Error ? err.name : 'UnknownError' }, 'failed to send cart recovery message');
    }
  }
}

async function handleMeta(d: HandlerDeps, body: unknown): Promise<void> {
  d.log.info('processing meta webhook event in worker');

  for (const reply of readButtonReplies(body)) {
    const result = await d.cod.onButtonReply(reply);
    d.log.info({ result }, 'button reply handled');
  }

  // Handle Voice Notes
  for (const audio of readAudioMessages(body)) {
    try {
      d.log.info({ messageId: audio.messageId }, 'audio message received, downloading');
      const buffer = await d.wa.downloadMedia(audio.audioId);
      d.log.info({ messageId: audio.messageId, byteLength: buffer.length }, 'audio downloaded, transcribing');
      
      const transcribedText = await transcribeAudio(buffer, d.log);
      const intentData = await parseIntent(transcribedText, d.log);
      
      d.log.info({ messageId: audio.messageId, intent: intentData.intent, confidence: intentData.confidence }, 'voice intent parsed');

      let replyMsg = `مرحباً، استلمت رسالتك الصوتية:\n"${transcribedText}"\n\n`;
      
      if (intentData.intent === 'sales_today') {
        replyMsg += '📊 مبيعات اليوم: 1,500 ريال (بيانات تجريبية)\nToday\'s Sales: 1,500 SAR (Mock Data)';
      } else if (intentData.intent === 'pending_orders') {
        replyMsg += '📦 لديك 5 طلبات بحاجة للتأكيد (بيانات تجريبية).\nYou have 5 pending orders (Mock Data).';
      } else if (intentData.intent === 'talk_to_human') {
        replyMsg += 'جاري تحويلك إلى أحد موظفينا، يرجى الانتظار قليلاً. (Transferring you to a human agent...)\n';
        
        // 1. Save to DB FIRST
        try {
          const store = await d.repo.getStoreByMerchant(String(d.demoStoreId));
          if (store) {
            await d.repo.createActionRequest({
              storeId: store.id,
              agentId: 'human-handoff-agent',
              tool: 'escalate_to_human',
              risk: 'high',
              reason: `Customer requested human agent. Voice transcript: "${transcribedText}"`
            });
            d.log.info({ messageId: audio.messageId }, 'voice human handoff saved to DB');
          }
        } catch (dbErr) {
          d.log.error({ err: dbErr, messageId: audio.messageId }, 'Failed to save voice handoff to DB');
        }
      } else {
        replyMsg += 'عذراً، لم أفهم طلبك. جرب أن تسأل عن "المبيعات" أو "الطلبات المعلقة".\nSorry, I didn\'t understand. Try asking about "sales" or "pending orders".';
      }

      // 2. Try sending WhatsApp Message
      try {
        await d.wa.sendText(audio.from, replyMsg);
        d.log.info({ messageId: audio.messageId }, 'audio reply sent');
      } catch (waErr) {
        d.log.error({ err: waErr, messageId: audio.messageId }, 'WhatsApp send failed but DB is updated');
      }

    } catch (err: unknown) {
      d.log.error({ messageId: audio.messageId, errorName: err instanceof Error ? err.name : 'UnknownError' }, 'failed to process audio message');
    }
  }

  // Handle Text Messages
  if (isRecord(body) && Array.isArray(body.entry)) {
    for (const entry of body.entry) {
      if (isRecord(entry) && Array.isArray(entry.changes)) {
        for (const change of entry.changes) {
          if (isRecord(change) && isRecord(change.value) && Array.isArray(change.value.messages)) {
            for (const msg of change.value.messages) {
              if (isRecord(msg) && msg.type === 'text' && isRecord(msg.text) && typeof msg.text.body === 'string') {
                const textBody = msg.text.body.toLowerCase();
                d.log.info({ from: msg.from, text: msg.text.body }, 'Incoming text message received');
                
                const isHandoff = textBody.includes('human') || textBody.includes('agent') || textBody.includes('انسان') || textBody.includes('موظف');

                if (isHandoff) {
                  // 1. Save to DB FIRST
                  try {
                    const store = await d.repo.getStoreByMerchant(String(d.demoStoreId));
                    if (store) {
                      await d.repo.createActionRequest({
                        storeId: store.id,
                        agentId: 'human-handoff-agent',
                        tool: 'escalate_to_human',
                        risk: 'high',
                        reason: `Customer requested human agent via text: "${msg.text.body}"`
                      });
                      d.log.info({ from: msg.from }, 'text human handoff saved to DB');
                    }
                  } catch (dbErr) {
                    d.log.error({ err: dbErr, from: msg.from }, 'Failed to save text handoff to DB');
                  }

                  // 2. Try sending WhatsApp Message
                  try {
                    await d.wa.sendText(String(msg.from), 'جاري تحويلك إلى أحد موظفينا... (Transferring you to a human agent...)');
                  } catch (waErr) {
                    d.log.error({ err: waErr, from: msg.from }, 'WhatsApp send failed but DB is updated');
                  }

                } else {
                  // Generic Reply
                  try {
                    await d.wa.sendText(String(msg.from), 'Hello! Aapka message Fareeq AI ko mil gaya hai. System is working perfectly! 🚀');
                  } catch (waErr) {
                    d.log.error({ err: waErr, from: msg.from }, 'Failed to send generic reply');
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}