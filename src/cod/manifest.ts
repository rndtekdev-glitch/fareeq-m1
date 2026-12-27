import type { Manifest } from '../core/manifest.js';

/**
 * Built-in declarative manifest for the R1 Cash-on-Delivery (COD) confirmation agent.
 * Restricts tool usage to interactive WhatsApp buttons, bounded Salla order tags,
 * and pending-count lookups under a `low` risk ceiling.
 */
export const codManifest: Manifest = {
  id: 'r1-cod-confirmation',
  version: '1.0.0',
  kind: 'builtin',
  name: {
    en: 'COD confirmation',
    ar: 'تأكيد طلبات الدفع عند الاستلام',
  },
  description: {
    en: 'Asks COD shoppers to confirm on WhatsApp and tags the order.',
    ar: 'يطلب من العميل تأكيد طلب الدفع عند الاستلام عبر واتساب ويضع وسماً على الطلب.',
  },
  triggers: [
    { event: 'salla.order.created', filter: { payment_method: 'cod' } },
    { event: 'whatsapp.button.reply', filter: { template_group: 'cod_confirm' } },
  ],
  tools: [
    { name: 'whatsapp.send_buttons', max_per_run: 1 },
    {
      name: 'salla.order.add_tag',
      allowed_values: { tag_name: ['COD-confirmed', 'COD-cancel-requested'] },
    },
    { name: 'salla.order.mark_confirmed' },
    { name: 'whatsapp.send_text' },
    { name: 'cod.pending_count' },
  ],
  risk_ceiling: 'low',
  data_access: {
    customer_fields: ['first_name', 'phone'],
    retention_days: 90,
  },
  limits: {
    runs_per_hour: 600,
    llm_tokens_per_day: 50_000,
    messages_per_shopper_per_day: 3,
  },
  channels: ['whatsapp'],
  config_schema: {
    reminder_after_minutes: {
      type: 'integer',
      min: 30,
      max: 720,
      default: 120,
    },
  },
};
