// Worker job handler: loads the stored (encrypted) event and routes it.
import { parseIntent } from '../lib/intent.js';
import { transcribeAudio } from '../lib/stt.js';
import type { Repo } from '../db/types.js';
import type { FieldCrypto } from '../lib/crypto.js';
import { fieldNames, type Logger } from '../logger.js';
import type { CodService } from '../cod/service.js';
import type { TokenManager } from '../salla/tokens.js';
import type { WhatsAppClient } from '../whatsapp/client.js';
import { readButtonReplies, readAudioMessages } from '../whatsapp/client.js';
import type { JobHandler } from '../queue/queue.js';

export interface HandlerDeps { 
  repo: Repo; crypto: FieldCrypto; cod: CodService; tokens: TokenManager; wa: WhatsAppClient; log: Logger; demoStoreId: string 
}

export function createJobHandler(d: HandlerDeps): JobHandler {
  return async (name, { eventId }) => {
    const ev = await d.repo.getEvent(eventId);
    if (!ev || ev.status !== 'received') return; // already done (idempotent)
    const body = JSON.parse(d.crypto.decrypt(ev.payloadEnc));
    try {
      if (name === 'salla.event') await handleSalla(d, ev.event, body);
      else await handleMeta(d, body);
      await d.repo.markEvent(eventId, 'processed');
    } catch (err) {
      d.log.error({ eventId, event: ev.event, error: (err as Error).message }, 'job failed');
      throw err; // pg-boss retries with back-off
    }
  };
}

async function handleSalla(d: HandlerDeps, event: string, body: any) {
  const merchant = String(body.merchant);
  if (merchant !== d.demoStoreId) return; // DEMO_STORE_ID guard (also checked at the webhook)
  d.log.info({ event, fields: fieldNames(body.data, 1) }, 'salla event');
  
  if (event === 'app.store.authorize') {
    const store = await d.repo.upsertStore(merchant);
    await d.tokens.saveFromAuthorize(store.id, body.data);
    await d.repo.audit({ storeId: store.id, actor: 'system', action: 'app.store.authorize', result: 'tokens_saved' });
    d.log.info({ event, merchant }, 'tokens saved');
    return;
  }
  
  const store = await d.repo.getStoreByMerchant(merchant);
  if (!store) { d.log.warn({ event }, 'event for unknown store (authorize not received yet)'); return; }
  
  if (event === 'app.uninstalled') {
    await d.repo.setStoreStatus(store.id, 'uninstalled');
    await d.repo.audit({ storeId: store.id, actor: 'system', action: 'app.uninstalled', result: 'store_marked' });
    return;
  }

  // 1. M1 - COD Order Created Flow
  if (event === 'order.created') {
    if (store.status !== 'active') return;
    const result = await d.cod.onOrderCreated(store.id, body.data);
    d.log.info({ event, result }, 'order.created handled');
    return;
  }

  // 2. Salla Suggestion #1 - Order Status Notifications (L1 Thank You)
  if (event === 'order.status.updated') {
    if (store.status !== 'active') return;
    const newStatus = body.data?.status?.name || body.data?.status; 
    
    if (String(newStatus).toLowerCase() === 'delivered' || String(newStatus).toLowerCase() === 'completed') {
      d.log.info({ event, order: body.data?.id }, 'Order delivered, sending L1 template (Thank You)');
      
      const phone = body.data?.customer?.mobile || '966500000000';
      
      try {
        await d.wa.sendText(phone, 'شكراً لطلبك من متجرنا! نتمنى أن تعجبك مشترياتك.');
        await d.repo.audit({ storeId: store.id, actor: 'agent:l1-thank-you', action: 'order.delivered.thank_you', result: 'success' });
        d.log.info({ phone }, 'L1 Thank You message sent');
      } catch (err: any) {
        d.log.warn({ error: err.message }, 'Failed to send L1 message (might not be on allowlist)');
      }
    }
    return;
  }

  // 3. Salla Suggestion #2 - Abandoned Cart Recovery (R2)
  if (event === 'abandoned.cart' || event === 'cart.abandoned') {
    if (store.status !== 'active') return;
    d.log.info({ event, cartId: body.data?.id }, 'Abandoned cart detected, initiating recovery flow');
    
    const phone = body.data?.customer?.mobile || '966500000000';
    const customerName = body.data?.customer?.first_name || 'Customer';
    
    try {
      const msg = `مرحباً ${customerName}، لقد تركت بعض المنتجات في سلة التسوق الخاصة بك. هل تريد إكمال طلبك؟`;
      await d.wa.sendText(phone, msg);
      
      await d.repo.audit({ storeId: store.id, actor: 'agent:r2-cart', action: 'cart.recovery.sent', result: 'success' });
      d.log.info({ phone }, 'Cart recovery message sent');
    } catch (err: any) {
      d.log.warn({ error: err.message }, 'Failed to send cart recovery message (check allowlist)');
    }
    return;
  }
}

async function handleMeta(d: HandlerDeps, body: any) {
  // 1. Handle Button Replies (M1 COD Flow)
  for (const reply of readButtonReplies(body)) {
    const result = await d.cod.onButtonReply(reply);
    d.log.info({ result }, 'button reply handled');
  }

  // 2. Handle Audio Messages (M4 Voice Assistant)
  for (const audio of readAudioMessages(body)) {
    try {
      d.log.info({ from: audio.from }, 'audio message received, downloading...');
      const buffer = await d.wa.downloadMedia(audio.audioId);
      
      d.log.info({ from: audio.from, size: buffer.length }, 'audio downloaded, transcribing with Groq...');
      
      // Actual Speech-to-Text (Groq Whisper)
      const transcribedText = await transcribeAudio(buffer);
      d.log.info({ from: audio.from, transcribedText }, 'transcription successful');
      
      // Parse Intent (Groq Llama 3)
      const intentData = await parseIntent(transcribedText);
      d.log.info({ from: audio.from, intent: intentData.intent, confidence: intentData.confidence }, 'intent parsed');
      
      // Create Reply based on Intent
      let replyMsg = `مرحباً، استلمت رسالتك الصوتية:\n"${transcribedText}"\n\n`;
      
      if (intentData.intent === 'sales_today') {
        replyMsg += `📊 مبيعات اليوم: 1,500 ريال (بيانات تجريبية)\nToday's Sales: 1,500 SAR (Mock Data)`;
      } else if (intentData.intent === 'pending_orders') {
        replyMsg += `📦 لديك 5 طلبات بحاجة للتأكيد (بيانات تجريبية).\nYou have 5 pending orders (Mock Data).`;
      } else if (intentData.intent === 'talk_to_human') {
        replyMsg += `جاري تحويلك إلى أحد موظفينا، يرجى الانتظار قليلاً. (Transferring you to a human agent...)\n`;
        // Salla Suggestion #3 - Team Inbox / Human Handoff Trigger
        d.log.info({ from: audio.from }, 'HUMAN HANDOFF TRIGGERED: Assigned to Team Inbox');
      } else {
        replyMsg += `عذراً، لم أفهم طلبك. جرب أن تسأل عن "المبيعات" أو "الطلبات المعلقة".\nSorry, I didn't understand. Try asking about "sales" or "pending orders".`;
      }
      
      await d.wa.sendText(audio.from, replyMsg);
      d.log.info({ from: audio.from }, 'audio reply sent');
      
    } catch (err: any) {
      d.log.error({ error: err.message }, 'failed to process audio');
      await d.wa.sendText(audio.from, 'عذراً، حدث خطأ أثناء معالجة رسالتك الصوتية.'); 
    }
  }
}