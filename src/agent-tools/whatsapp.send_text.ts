import { z } from 'zod';
import { fieldNames } from '../logger.js';
import type { Locale, ToolContext, ToolDefinition } from '../core/registry.js';
import type { WhatsAppSendResult } from './whatsapp.send_buttons.js';

const sendTextInputSchema = z.object({
  to: z.string().min(1),
  text: z.string().min(1),
});

/** Input payload for sending a plain-text WhatsApp message. */
export type SendTextInput = z.infer<typeof sendTextInputSchema>;

/**
 * Irreversible messaging tool that sends a plain-text WhatsApp reply via the
 * token-isolated WhatsApp client.
 */
export const sendTextTool: ToolDefinition<SendTextInput, WhatsAppSendResult> = {
  name: 'whatsapp.send_text',
  description: 'Sends a plain text message via WhatsApp',
  risk: 'low',
  category: 'whatsapp',
  inputSchema: sendTextInputSchema,
  reversible: false,
  moneyRelated: false,
  summarise: (input: SendTextInput, locale: Locale): string =>
    locale === 'ar'
      ? `إرسال رسالة نصية إلى ${input.to}`
      : `Send text message to ${input.to}`,
  execute: async (ctx: ToolContext, input: SendTextInput): Promise<WhatsAppSendResult> => {
    try {
      ctx.logger?.info(
        {
          storeId: ctx.storeId.toString(),
          tool: 'whatsapp.send_text',
          inputFields: fieldNames(input, 1),
        },
        'executing whatsapp.send_text',
      );

      if (ctx.whatsappClient) {
        return await ctx.whatsappClient.sendText(input.to, input.text);
      }
      return { success: true };
    } catch (err: unknown) {
      ctx.logger?.error(
        {
          storeId: ctx.storeId.toString(),
          tool: 'whatsapp.send_text',
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'whatsapp.send_text failed',
      );
      throw err;
    }
  },
};
