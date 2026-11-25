// Worker job handler: loads the stored (encrypted) event and routes it.
import type { Repo } from '../db/types.js';
import type { FieldCrypto } from '../lib/crypto.js';
import { fieldNames, type Logger } from '../logger.js';
import type { CodService } from '../cod/service.js';
import type { TokenManager } from '../salla/tokens.js';
import { readButtonReplies } from '../whatsapp/client.js';
import type { JobHandler } from '../queue/queue.js';

export interface HandlerDeps { repo: Repo; crypto: FieldCrypto; cod: CodService; tokens: TokenManager; log: Logger; demoStoreId: string }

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
    d.log.info({ event, merchant }, 'tokens saved'); // M1 check: Build Guide v0.2 Fix 1
    return;
  }
  const store = await d.repo.getStoreByMerchant(merchant);
  if (!store) { d.log.warn({ event }, 'event for unknown store (authorize not received yet)'); return; }
  if (event === 'app.uninstalled') {
    await d.repo.setStoreStatus(store.id, 'uninstalled'); // data deletion job comes in M4
    await d.repo.audit({ storeId: store.id, actor: 'system', action: 'app.uninstalled', result: 'store_marked' });
    return;
  }
  if (event === 'order.created') {
    if (store.status !== 'active') return;
    const result = await d.cod.onOrderCreated(store.id, body.data);
    d.log.info({ event, result }, 'order.created handled');
  }
}

async function handleMeta(d: HandlerDeps, body: any) {
  for (const reply of readButtonReplies(body)) {
    const result = await d.cod.onButtonReply(reply);
    d.log.info({ result }, 'button reply handled');
  }
}
