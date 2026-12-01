import { z } from 'zod';
import { ToolDefinition } from '../core/registry.js';

export const sendTextTool: ToolDefinition<{ to: string, text: string }, any> = {
  name: 'whatsapp.send_text',
  description: 'Sends a plain text message via WhatsApp',
  risk: 'low',
  category: 'whatsapp',
  inputSchema: z.object({ to: z.string(), text: z.string() }),
  reversible: false,
  moneyRelated: false,
  summarise: (input, locale) => locale === 'ar' ? `إرسال رسالة نصية إلى ${input.to}` : `Send text message to ${input.to}`,
  execute: async (ctx, input) => {
    // To be connected to existing M1 WhatsApp client
    return { success: true };
  }
};