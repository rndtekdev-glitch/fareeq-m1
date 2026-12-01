import { z } from 'zod';
import { ToolDefinition } from '../core/registry.js';

export const sendButtonsTool: ToolDefinition<{ to: string, template: string, variables: string[] }, any> = {
  name: 'whatsapp.send_buttons',
  description: 'Sends an interactive button message via WhatsApp',
  risk: 'low',
  category: 'whatsapp',
  inputSchema: z.object({ to: z.string(), template: z.string(), variables: z.array(z.string()) }),
  reversible: false,
  moneyRelated: false,
  summarise: (input, locale) => locale === 'ar' ? `إرسال أزرار واتساب إلى ${input.to}` : `Send WhatsApp buttons to ${input.to}`,
  execute: async (ctx, input) => {
    // To be connected to existing M1 WhatsApp client in next step
    return { success: true }; 
  }
};