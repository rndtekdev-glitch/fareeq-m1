import { z } from 'zod';
import { fieldNames } from '../logger.js';
import type { Locale, ToolContext, ToolDefinition } from '../core/registry.js';

const addTagInputSchema = z.object({
  order_id: z.string().min(1),
  tag_name: z.string().min(1),
});

/** Input payload for adding a tag to a Salla order. */
export type AddTagInput = z.infer<typeof addTagInputSchema>;

/** Response payload returned by Salla order mutation endpoints. */
export interface SallaOrderTagResult {
  status?: number;
  success?: boolean;
  data?: unknown;
}

/**
 * Low-risk reversible tool that attaches a tag to a Salla order via the token-isolated Salla client.
 */
export const addTagTool: ToolDefinition<AddTagInput, SallaOrderTagResult> = {
  name: 'salla.order.add_tag',
  description: 'Adds a tag to a Salla order',
  risk: 'low',
  category: 'salla',
  sallaScopes: ['orders.read_write'],
  inputSchema: addTagInputSchema,
  reversible: true,
  moneyRelated: false,
  summarise: (input: AddTagInput, locale: Locale): string =>
    locale === 'ar'
      ? `إضافة وسم ${input.tag_name} للطلب ${input.order_id}`
      : `Add tag ${input.tag_name} to order ${input.order_id}`,
  execute: async (ctx: ToolContext, input: AddTagInput): Promise<SallaOrderTagResult> => {
    try {
      if (!ctx.sallaClient) {
        throw new Error('SallaClient is not configured in ToolContext');
      }
      ctx.logger?.info(
        {
          storeId: ctx.storeId.toString(),
          tool: 'salla.order.add_tag',
          inputFields: fieldNames(input, 1),
        },
        'executing salla.order.add_tag',
      );

      return await ctx.sallaClient.post<SallaOrderTagResult>(
        `/orders/${encodeURIComponent(input.order_id)}/tags`,
        { tag_name: input.tag_name },
      );
    } catch (err: unknown) {
      ctx.logger?.error(
        {
          storeId: ctx.storeId.toString(),
          tool: 'salla.order.add_tag',
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'salla.order.add_tag failed',
      );
      throw err;
    }
  },
};
