import type { ToolWhatsAppClient } from '../core/registry.js';
import { requestJson, type HttpOptions } from '../lib/http.js';
import { createLogger, type Logger } from '../logger.js';

/**
 * Error thrown when an outbound WhatsApp recipient is not present on `WA_TEST_RECIPIENT_ALLOWLIST`.
 * Enforces the R1 STOP guard preventing accidental messages to real shoppers during testing.
 */
export class RecipientNotAllowedError extends Error {
  constructor() {
    super('recipient not on WA_TEST_RECIPIENT_ALLOWLIST (R1 safety guard)');
    this.name = 'RecipientNotAllowedError';
  }
}

/** Parameters required to build or send an interactive COD confirmation prompt. */
export interface CodButtonsMessage {
  /** International digits-only recipient phone number (e.g. `966500000001`). */
  to: string;
  flowId: number;
  orderRef: string;
  /** Formatted currency total (e.g. `175.47 SAR`). */
  totalText: string;
  firstName: string | null;
  /** Marks the button message as a reminder. A template keeps its approved text. */
  reminder?: boolean;
}

/** Configuration for {@link WhatsAppClient}. */
export interface WhatsAppClientConfig {
  graphBase: string;
  phoneNumberId: string;
  accessToken: string;
  templateName: string;
  templateLang: string;
  allowlist: Set<string>;
}

/** Parsed interactive button reply extracted from a Meta webhook payload. */
export interface WhatsAppButtonReply {
  messageId: string;
  from: string;
  buttonId: string;
}

/** Parsed inbound voice note metadata extracted from a Meta webhook payload. */
export interface WhatsAppAudioMessage {
  messageId: string;
  from: string;
  audioId: string;
}

/** Parsed inbound WhatsApp text message metadata. */
export interface WhatsAppTextMessage {
  messageId: string;
  from: string;
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractMessageId(json: unknown): string | null {
  if (!isRecord(json) || !Array.isArray(json.messages)) {
    return null;
  }
  const first = json.messages[0];
  return isRecord(first) && typeof first.id === 'string' ? first.id : null;
}

/**
 * Builds a deterministic COD quick-reply payload ID bound to a specific flow ID.
 *
 * @param action - Shopper action (`confirm` or `cancel`).
 * @param flowId - Internal COD flow ID.
 */
export const buttonId = (action: 'confirm' | 'cancel', flowId: number): string =>
  `cod:${action}:${flowId}`;

/**
 * Parses a button payload created by {@link buttonId}.
 *
 * @param id - Raw button ID or quick-reply payload string.
 * @returns Parsed `{ action, flowId }`, or `null` if the string does not match the COD format.
 */
export function parseButtonId(
  id: string,
): { action: 'confirm' | 'cancel'; flowId: number } | null {
  const match = /^cod:(confirm|cancel):(\d+)$/.exec(id);
  return match
    ? { action: match[1] as 'confirm' | 'cancel', flowId: Number(match[2]) }
    : null;
}

/**
 * WhatsApp Cloud API client encapsulating Meta credentials and enforcing the
 * R1 recipient allowlist guard on every outbound message.
 */
export class WhatsAppClient {
  private readonly log: Logger;

  constructor(
    private readonly cfg: WhatsAppClientConfig,
    private readonly http: HttpOptions = {},
    log?: Logger,
  ) {
    this.log = log ?? createLogger();
  }

  private guard(to: string): void {
    if (!this.cfg.allowlist.has(to)) {
      throw new RecipientNotAllowedError();
    }
  }

  private async post(payload: Record<string, unknown>): Promise<string | null> {
    try {
      const json = await requestJson(
        `${this.cfg.graphBase}/${this.cfg.phoneNumberId}/messages`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.cfg.accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
        },
        this.http,
      );
      return extractMessageId(json);
    } catch (err: unknown) {
      this.log.error(
        { errorName: err instanceof Error ? err.name : 'UnknownError' },
        'whatsapp message send failed',
      );
      throw err;
    }
  }

  /**
   * Builds the WhatsApp Cloud API message payload for COD confirmation.
   * Uses an approved Meta template when `templateName` is configured; otherwise falls back
   * to an interactive Arabic button message.
   *
   * @param m - COD message parameters.
   * @returns Serialized payload object ready for the `/messages` endpoint.
   */
  buildCodPayload(m: CodButtonsMessage): Record<string, unknown> {
    if (this.cfg.templateName) {
      return {
        to: m.to,
        type: 'template',
        template: {
          name: this.cfg.templateName,
          language: { code: this.cfg.templateLang },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: m.orderRef },
                { type: 'text', text: m.totalText },
              ],
            },
            {
              type: 'button',
              sub_type: 'quick_reply',
              index: '0',
              parameters: [{ type: 'payload', payload: buttonId('confirm', m.flowId) }],
            },
            {
              type: 'button',
              sub_type: 'quick_reply',
              index: '1',
              parameters: [{ type: 'payload', payload: buttonId('cancel', m.flowId) }],
            },
          ],
        },
      };
    }

    const hello = m.firstName ? `مرحباً ${m.firstName}،` : 'مرحباً،';
    return {
      to: m.to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: {
          text: `${m.reminder ? 'تذكير: ' : ''}${hello} طلبك رقم ${m.orderRef} بمبلغ ${m.totalText} قيد التأكيد. الرجاء تأكيد الطلب أو إلغاؤه.`,
        },
        action: {
          buttons: [
            {
              type: 'reply',
              reply: { id: buttonId('confirm', m.flowId), title: 'تأكيد الطلب' },
            },
            {
              type: 'reply',
              reply: { id: buttonId('cancel', m.flowId), title: 'إلغاء الطلب' },
            },
          ],
        },
      },
    };
  }

  /**
   * Dispatches a COD confirmation prompt after verifying the recipient allowlist.
   *
   * @param m - COD message parameters.
   * @returns Meta WhatsApp message ID (`wamid`), or `null` if omitted by the upstream response.
   * @throws {RecipientNotAllowedError} When `m.to` is not on `WA_TEST_RECIPIENT_ALLOWLIST`.
   */
  async sendCodConfirmation(m: CodButtonsMessage): Promise<string | null> {
    this.guard(m.to);
    return this.post(this.buildCodPayload(m));
  }

  /**
   * Sends a plain-text WhatsApp message after verifying the recipient allowlist.
   *
   * @param to - International digits-only phone number.
   * @param text - UTF-8 message body.
   * @returns Meta WhatsApp message ID (`wamid`), or `null`.
   * @throws {RecipientNotAllowedError} When `to` is not on `WA_TEST_RECIPIENT_ALLOWLIST`.
   */
  async sendText(to: string, text: string): Promise<string | null> {
    this.guard(to);
    return this.post({ to, type: 'text', text: { body: text } });
  }

  /**
   * Downloads an inbound WhatsApp media asset (e.g. voice note audio) from Meta Graph API.
   *
   * @param mediaId - Meta media object identifier from the webhook payload.
   * @returns Raw binary contents of the downloaded media file.
   */
  async downloadMedia(mediaId: string): Promise<Buffer> {
    try {
      const urlRes = await requestJson(
        `${this.cfg.graphBase}/${encodeURIComponent(mediaId)}`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${this.cfg.accessToken}` },
        },
        this.http,
      );

      const mediaUrl = isRecord(urlRes) && typeof urlRes.url === 'string' ? urlRes.url : null;
      if (!mediaUrl) {
        throw new Error('Media URL not found in Meta response');
      }

      const fetchFn = this.http.fetchFn ?? fetch;
      const res = await fetchFn(mediaUrl, {
        headers: { authorization: `Bearer ${this.cfg.accessToken}` },
        signal: AbortSignal.timeout(this.http.timeoutMs ?? 15_000),
      });

      if (!res.ok) {
        throw new Error('Failed to download media binary');
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err: unknown) {
      this.log.error(
        {
          mediaId,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'whatsapp media download failed',
      );
      throw err;
    }
  }

  /**
   * Exposes a token-isolated {@link ToolWhatsAppClient} facade safe for injection into agent tools.
   */
  forTools(): ToolWhatsAppClient {
    return {
      sendButtons: async (
        to: string,
        template: string,
        variables: string[],
      ): Promise<{ success: boolean; messageId?: string | null }> => {
        this.guard(to);
        const messageId = await this.post({
          to,
          type: 'template',
          template: {
            name: template,
            language: { code: this.cfg.templateLang },
            components: [
              {
                type: 'body',
                parameters: variables.map((text) => ({ type: 'text', text })),
              },
            ],
          },
        });
        return { success: true, messageId };
      },
      sendText: async (
        to: string,
        text: string,
      ): Promise<{ success: boolean; messageId?: string | null }> => {
        const messageId = await this.sendText(to, text);
        return { success: true, messageId };
      },
    };
  }
}

/**
 * Extracts interactive or template quick-reply button taps from an untrusted Meta webhook body.
 *
 * @param body - Parsed JSON body from `/webhook/meta`.
 * @returns List of normalized {@link WhatsAppButtonReply} objects.
 */
export function readButtonReplies(body: unknown): WhatsAppButtonReply[] {
  if (!isRecord(body) || !Array.isArray(body.entry)) {
    return [];
  }

  const out: WhatsAppButtonReply[] = [];
  for (const entry of body.entry) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) {
      continue;
    }
    for (const change of entry.changes) {
      if (!isRecord(change) || !isRecord(change.value) || !Array.isArray(change.value.messages)) {
        continue;
      }
      for (const msg of change.value.messages) {
        if (!isRecord(msg)) {
          continue;
        }
        const interactiveReplyId =
          isRecord(msg.interactive) && isRecord(msg.interactive.button_reply)
            ? msg.interactive.button_reply.id
            : undefined;
        const templatePayload = isRecord(msg.button) ? msg.button.payload : undefined;
        const id = interactiveReplyId ?? templatePayload;

        if (
          typeof msg.id === 'string' &&
          (typeof msg.from === 'string' || typeof msg.from === 'number') &&
          typeof id === 'string'
        ) {
          out.push({
            messageId: msg.id,
            from: String(msg.from).replace(/\D/g, ''),
            buttonId: id,
          });
        }
      }
    }
  }
  return out;
}

/**
 * Extracts inbound audio (voice note) message references from an untrusted Meta webhook body.
 *
 * @param body - Parsed JSON body from `/webhook/meta`.
 * @returns List of normalized {@link WhatsAppAudioMessage} objects.
 */
export function readAudioMessages(body: unknown): WhatsAppAudioMessage[] {
  if (!isRecord(body) || !Array.isArray(body.entry)) {
    return [];
  }

  const out: WhatsAppAudioMessage[] = [];
  for (const entry of body.entry) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) {
      continue;
    }
    for (const change of entry.changes) {
      if (!isRecord(change) || !isRecord(change.value) || !Array.isArray(change.value.messages)) {
        continue;
      }
      for (const msg of change.value.messages) {
        if (
          isRecord(msg) &&
          msg.type === 'audio' &&
          typeof msg.id === 'string' &&
          (typeof msg.from === 'string' || typeof msg.from === 'number') &&
          isRecord(msg.audio) &&
          typeof msg.audio.id === 'string'
        ) {
          out.push({
            messageId: msg.id,
            from: String(msg.from).replace(/\D/g, ''),
            audioId: msg.audio.id,
          });
        }
      }
    }
  }
  return out;
}

/** Extracts inbound text messages and normalizes sender numbers to digits only. */
export function readTextMessages(body: unknown): WhatsAppTextMessage[] {
  if (!isRecord(body) || !Array.isArray(body.entry)) {
    return [];
  }

  const out: WhatsAppTextMessage[] = [];
  for (const entry of body.entry) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!isRecord(change) || !isRecord(change.value) || !Array.isArray(change.value.messages)) continue;
      for (const message of change.value.messages) {
        if (
          isRecord(message) &&
          message.type === 'text' &&
          typeof message.id === 'string' &&
          (typeof message.from === 'string' || typeof message.from === 'number') &&
          isRecord(message.text) &&
          typeof message.text.body === 'string'
        ) {
          out.push({
            messageId: message.id,
            from: String(message.from).replace(/\D/g, ''),
            text: message.text.body,
          });
        }
      }
    }
  }
  return out;
}
