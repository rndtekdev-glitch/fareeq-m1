import { describe, expect, it } from 'vitest';
import { requestJson } from '../src/lib/http.js';
import { WhatsAppClient, RecipientNotAllowedError, parseButtonId, readButtonReplies } from '../src/whatsapp/client.js';
import { fakeFetch, json, PHONE } from './helpers.js';

describe('HTTP helper', () => {
  it('retries 429 using Retry-After, then succeeds', async () => {
    let n = 0; const waits: number[] = [];
    const ff = fakeFetch([{ match: () => true, reply: () => (++n < 3 ? json({ error: 'rate' }, 429, { 'retry-after': '2' }) : json({ ok: 1 })) }]);
    const out = await requestJson('https://api.salla.test/x', { method: 'GET' }, { fetchFn: ff.fn, sleep: async (ms) => { waits.push(ms); } });
    expect(out).toEqual({ ok: 1 });
    expect(waits).toEqual([2000, 2000]);
  });
  it('throws with status and key names only', async () => {
    const ff = fakeFetch([{ match: () => true, reply: () => json({ error: 'x', detail: 'secret detail' }, 403) }]);
    await expect(requestJson('https://api.salla.test/x', {}, { fetchFn: ff.fn })).rejects.toMatchObject({ status: 403, bodyKeys: ['error', 'detail'] });
  });
});

describe('WhatsApp client', () => {
  const base = { graphBase: 'https://graph.meta.test/v23.0', phoneNumberId: '111', accessToken: 't', templateLang: 'ar', allowlist: new Set([PHONE]) };
  it('refuses numbers that are not on the test allowlist (R1 STOP guard)', async () => {
    const ff = fakeFetch([{ match: () => true, reply: () => json({ messages: [{ id: 'wamid.1' }] }) }]);
    const wa = new WhatsAppClient({ ...base, templateName: '' }, { fetchFn: ff.fn });
    await expect(wa.sendText('966599999999', 'hi')).rejects.toBeInstanceOf(RecipientNotAllowedError);
    expect(ff.calls).toHaveLength(0);
  });
  it('sends interactive buttons with flow-bound ids', async () => {
    const ff = fakeFetch([{ match: () => true, reply: () => json({ messages: [{ id: 'wamid.1' }] }) }]);
    const wa = new WhatsAppClient({ ...base, templateName: '' }, { fetchFn: ff.fn });
    const id = await wa.sendCodConfirmation({ to: PHONE, flowId: 7, orderRef: 'R-1', totalText: '10 SAR', firstName: null });
    expect(id).toBe('wamid.1');
    const b = ff.calls[0]!.body;
    expect(ff.calls[0]!.url).toBe('https://graph.meta.test/v23.0/111/messages');
    expect(b.type).toBe('interactive');
    expect(b.interactive.action.buttons.map((x: any) => x.reply.id)).toEqual(['cod:confirm:7', 'cod:cancel:7']);
    for (const btn of b.interactive.action.buttons) expect([...btn.reply.title].length).toBeLessThanOrEqual(20);
  });
  it('uses the approved template with quick-reply payloads when configured', () => {
    const wa = new WhatsAppClient({ ...base, templateName: 'cod_confirm' });
    const p: any = wa.buildCodPayload({ to: PHONE, flowId: 9, orderRef: 'R-9', totalText: '5 SAR', firstName: null });
    expect(p.template.name).toBe('cod_confirm');
    expect(p.template.components[1].parameters[0].payload).toBe('cod:confirm:9');
  });
  it('parses button ids and inbound replies (interactive and template)', () => {
    expect(parseButtonId('cod:confirm:12')).toEqual({ action: 'confirm', flowId: 12 });
    expect(parseButtonId('cod:delete:12')).toBeNull();
    const body = { entry: [{ changes: [{ value: { messages: [
      { id: 'm1', from: PHONE, type: 'interactive', interactive: { button_reply: { id: 'cod:confirm:1' } } },
      { id: 'm2', from: PHONE, type: 'button', button: { payload: 'cod:cancel:2' } },
      { id: 'm3', from: PHONE, type: 'text', text: { body: 'hi' } },
    ] } }] }] };
    expect(readButtonReplies(body)).toEqual([
      { messageId: 'm1', from: PHONE, buttonId: 'cod:confirm:1' },
      { messageId: 'm2', from: PHONE, buttonId: 'cod:cancel:2' },
    ]);
  });
});
