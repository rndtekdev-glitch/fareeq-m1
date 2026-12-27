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

export const THANK_YOU_AGENT_ID = 'l1-thank-you';
export const THANK_YOU_AGENT_VERSION = '1.0.0';
export const THANK_YOU_MESSAGE = 'شكراً لطلبك من متجرنا! نتمنى أن تعجبك مشترياتك.';

/** Pre-configured L1 notification templates offered to merchants. */
export const L1_TEMPLATES: readonly AgentTemplate[] = [
  {
    id: THANK_YOU_AGENT_ID,
    name: 'Post-Delivery Thank You',
    description: 'Sends a post-delivery thank-you and includes a review request only when a store link is configured.',
    version: THANK_YOU_AGENT_VERSION,
    kind: 'template',
    triggers: [{ event: 'salla.order.status.updated', filter: { status: 'delivered' } }],
    tools: ['whatsapp.text.send'],
    defaultSettings: { message: THANK_YOU_MESSAGE, reviewLink: '' },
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
