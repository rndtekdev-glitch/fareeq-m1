// WhatsApp Cloud API client (Meta TEST number in R1).
// STOP: in development every recipient must be on WA_TEST_RECIPIENT_ALLOWLIST. Real customers are never messaged in R1.
import { requestJson, type HttpOptions } from '../lib/http.js';

export class RecipientNotAllowedError extends Error {
  constructor() { super('recipient not on WA_TEST_RECIPIENT_ALLOWLIST (R1 safety guard)'); }
}

export interface CodButtonsMessage {
  to: string;                // international digits
  flowId: number;
  orderRef: string;
  totalText: string;         // e.g. "175.47 SAR"
  firstName: string | null;
}

export const buttonId = (action: 'confirm' | 'cancel', flowId: number) => `cod:${action}:${flowId}`;
export function parseButtonId(id: string): { action: 'confirm' | 'cancel'; flowId: number } | null {
  const m = /^cod:(confirm|cancel):(\d+)$/.exec(id);
  return m ? { action: m[1] as 'confirm' | 'cancel', flowId: Number(m[2]) } : null;
}

export class WhatsAppClient {
  constructor(
    private readonly cfg: { graphBase: string; phoneNumberId: string; accessToken: string; templateName: string; templateLang: string; allowlist: Set<string> },
    private readonly http: HttpOptions = {},
  ) {}

  private guard(to: string) {
    if (!this.cfg.allowlist.has(to)) throw new RecipientNotAllowedError();
  }

  private async post(payload: Record<string, unknown>): Promise<string | null> {
    const json = await requestJson(`${this.cfg.graphBase}/${this.cfg.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.cfg.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
    }, this.http);
    return json?.messages?.[0]?.id ?? null;
  }

  /** Builds the payload (exported for tests). Template if configured, otherwise interactive buttons. */
  buildCodPayload(m: CodButtonsMessage): Record<string, unknown> {
    if (this.cfg.templateName) {
      return {
        to: m.to,
        type: 'template',
        template: {
          name: this.cfg.templateName,
          language: { code: this.cfg.templateLang },
          components: [
            { type: 'body', parameters: [{ type: 'text', text: m.orderRef }, { type: 'text', text: m.totalText }] },
            { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: buttonId('confirm', m.flowId) }] },
            { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: buttonId('cancel', m.flowId) }] },
          ],
        },
      };
    }
    
    // Fixed garbled Arabic text here
    const hello = m.firstName ? `مرحباً ${m.firstName}،` : 'مرحباً،';
    return {
      to: m.to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: {
          text: `${hello} طلبك رقم ${m.orderRef} بمبلغ ${m.totalText} قيد التأكيد. الرجاء تأكيد الطلب أو إلغاؤه.`,
        },
        action: {
          buttons: [
            { type: 'reply', reply: { id: buttonId('confirm', m.flowId), title: 'تأكيد الطلب' } },
            { type: 'reply', reply: { id: buttonId('cancel', m.flowId), title: 'إلغاء الطلب' } },
          ],
        },
      },
    };
  }

  async sendCodConfirmation(m: CodButtonsMessage): Promise<string | null> {
    this.guard(m.to);
    return this.post(this.buildCodPayload(m));
  }

  async sendText(to: string, text: string): Promise<string | null> {
    this.guard(to);
    return this.post({ to, type: 'text', text: { body: text } });
  }

  // --- NEW M4 FUNCTION ---
  async downloadMedia(mediaId: string): Promise<Buffer> {
    // 1. Get the media URL from Meta Graph API
    const urlRes = await requestJson(`${this.cfg.graphBase}/${mediaId}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${this.cfg.accessToken}` },
    }, this.http);
    
    const mediaUrl = urlRes?.url;
    if (!mediaUrl) throw new Error('Media URL not found in Meta response');

    // 2. Download the actual binary file (Node 18+ native fetch)
    const res = await fetch(mediaUrl, {
      headers: { authorization: `Bearer ${this.cfg.accessToken}` }
    });
    
    if (!res.ok) throw new Error('Failed to download media binary');
    return Buffer.from(await res.arrayBuffer());
  }
}

/** Extracts button replies from a Meta webhook body (template quick-reply or interactive button). */
export function readButtonReplies(body: any): Array<{ messageId: string; from: string; buttonId: string }> {
  const out: Array<{ messageId: string; from: string; buttonId: string }> = [];
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      for (const msg of change?.value?.messages ?? []) {
        const id = msg?.interactive?.button_reply?.id ?? msg?.button?.payload;
        if (msg?.id && msg?.from && typeof id === 'string') out.push({ messageId: msg.id, from: String(msg.from).replace(/\D/g, ''), buttonId: id });
      }
    }
  }
  return out;
}

// --- NEW M4 FUNCTION ---
/** Extracts audio messages (voice notes) from a Meta webhook body. */
export function readAudioMessages(body: any): Array<{ messageId: string; from: string; audioId: string }> {
  const out: Array<{ messageId: string; from: string; audioId: string }> = [];
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      for (const msg of change?.value?.messages ?? []) {
        if (msg?.type === 'audio' && msg?.audio?.id) {
          out.push({ 
            messageId: msg.id, 
            from: String(msg.from).replace(/\D/g, ''), 
            audioId: msg.audio.id 
          });
        }
      }
    }
  }
  return out;
}