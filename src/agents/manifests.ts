import { validateManifest, type Manifest } from '../core/manifest.js';
import { codManifest } from '../cod/manifest.js';
import { HUMAN_HANDOFF_AGENT_ID, HUMAN_HANDOFF_AGENT_VERSION } from './handoff.js';
import { THANK_YOU_AGENT_ID, THANK_YOU_AGENT_VERSION } from './templates.js';

export const CART_AGENT_ID = 'r2-cart';

const messagingOnly = {
  kind: 'builtin',
  risk_ceiling: 'low',
  data_access: { customer_fields: ['first_name', 'phone'], retention_days: 90 },
  channels: ['whatsapp'],
} as const;

/**
 * The rules the running app enforces: what each agent may do, and how often.
 * The copies in the `agents` table are only a catalogue.
 */
export function buildManifests(settings: {
  confirmedTag: string;
  cancelRequestedTag: string;
  codMessagesPerShopperPerDay: number;
}): Manifest[] {
  return [
    {
      ...codManifest,
      tools: codManifest.tools.map((tool) =>
        tool.name === 'salla.order.add_tag'
          ? { ...tool, allowed_values: { tag_name: [settings.confirmedTag, settings.cancelRequestedTag] } }
          : tool,
      ),
      limits: { ...codManifest.limits, messages_per_shopper_per_day: settings.codMessagesPerShopperPerDay },
    },
    {
      ...messagingOnly,
      id: THANK_YOU_AGENT_ID,
      version: THANK_YOU_AGENT_VERSION,
      name: { en: 'Post-Delivery Thank You', ar: 'رسالة شكر بعد التوصيل' },
      triggers: [{ event: 'salla.order.status.updated', filter: { status: 'delivered' } }],
      tools: [{ name: 'whatsapp.send_text' }],
      limits: { runs_per_hour: 600, messages_per_shopper_per_day: 3 },
    },
    {
      ...messagingOnly,
      id: HUMAN_HANDOFF_AGENT_ID,
      version: HUMAN_HANDOFF_AGENT_VERSION,
      name: { en: 'Human Handoff', ar: 'التحويل إلى موظف' },
      triggers: [{ event: 'whatsapp.message' }],
      tools: [{ name: 'whatsapp.send_text' }, { name: 'voice.transcribe' }],
      limits: { runs_per_hour: 600 },
    },
    {
      ...messagingOnly,
      id: CART_AGENT_ID,
      version: '1.0.0',
      name: { en: 'Cart recovery', ar: 'استرجاع السلة' },
      triggers: [{ event: 'salla.abandoned.cart' }],
      tools: [{ name: 'whatsapp.send_text' }],
      limits: { runs_per_hour: 200, messages_per_shopper_per_day: 1 },
    },
  ].map(validateManifest);
}
