import { z } from 'zod';
import { fieldNames } from '../logger.js';
import type { Locale, ToolContext, ToolDefinition } from '../core/registry.js';

const sendButtonsInputSchema = z.object({
  to: z.string().min(1),
  template: z.string().min(1),
  variables: z.array(z.string()),
});

/** Input payload for sending an interactive WhatsApp button message. */
export type SendButtonsInput = z.infer<typeof sendButtonsInputSchema>;

/** Result returned by WhatsApp messaging tools. */
export interface WhatsAppSendResult {
  success: boolean;
  messageId?: string | null;
}

/**
 * Irreversible messaging tool that dispatches an interactive WhatsApp button message.
 * Note: Step 8 of the policy engine routes irreversible tools through merchant approval
 * unless invoked through a deterministic workflow service.
 */
export const sendButtonsTool: ToolDefinition<SendButtonsInput, WhatsAppSendResult> = {
  name: 'whatsapp.send_buttons',
  description: 'Sends an interactive button message via WhatsApp',
  risk: 'low',
  category: 'whatsapp',
  inputSchema: sendButtonsInputSchema,
  reversible: false,
  moneyRelated: false,
  summarise: (input: SendButtonsInput, locale: Locale): string =>
    locale === 'ar'
      ? `إرسال أزرار واتساب إلى ${input.to}`
      : `Send WhatsApp buttons to ${input.to}`,
  execute: async (ctx: ToolContext, input: SendButtonsInput): Promise<WhatsAppSendResult> => {
    try {
      ctx.logger?.info(
        {
          storeId: ctx.storeId.toString(),
          tool: 'whatsapp.send_buttons',
          inputFields: fieldNames(input, 1),
        },
        'executing whatsapp.send_buttons',
      );

      if (ctx.whatsappClient) {
        return await ctx.whatsappClient.sendButtons(
          input.to,
          input.template,
          input.variables,
        );
      }
      return { success: true };
    } catch (err: unknown) {
      ctx.logger?.error(
        {
          storeId: ctx.storeId.toString(),
          tool: 'whatsapp.send_buttons',
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'whatsapp.send_buttons failed',
      );
      throw err;
    }
  },
};
