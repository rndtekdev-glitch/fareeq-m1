/** Declarative trigger matcher inside an L1 agent template. */
export interface AgentTemplateTrigger {
  event: string;
  filter: Record<string, string | number | boolean>;
}

/** Built-in L1 template definition available in the merchant agent catalog. */
export interface AgentTemplate {
  id: string;
  name: string;
  description: string;
  version: string;
  kind: 'template';
  triggers: AgentTemplateTrigger[];
  tools: string[];
  defaultSettings: Record<string, string>;
}

/** Pre-configured L1 notification templates offered to merchants. */
export const L1_TEMPLATES: readonly AgentTemplate[] = [
  {
    id: 'l1-thank-you',
    name: 'Post-Delivery Thank You',
    description: 'Sends a WhatsApp thank you message when an order is delivered.',
    version: '1.0.0',
    kind: 'template',
    triggers: [{ event: 'salla.order.status.updated', filter: { status: 'delivered' } }],
    tools: ['whatsapp.text.send'],
    defaultSettings: { message: 'شكراً لطلبك من متجرنا! نتمنى أن تعجبك مشترياتك.' },
  },
  {
    id: 'l1-low-stock',
    name: 'Low Stock Alert',
    description: 'Notifies the merchant when a product stock falls below 5.',
    version: '1.0.0',
    kind: 'template',
    triggers: [{ event: 'salla.product.updated', filter: { stock_below: 5 } }],
    tools: ['core.notifyMerchant'],
    defaultSettings: {},
  },
];
