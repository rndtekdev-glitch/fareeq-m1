import { z } from 'zod';
import { fieldNames } from '../logger.js';
import type { Locale, ToolContext, ToolDefinition } from '../core/registry.js';

const setStatusInputSchema = z.object({
  order_id: z.string().min(1),
  status_id: z.string().min(1),
});

/** Input payload for updating a Salla order status. */
export type SetStatusInput = z.infer<typeof setStatusInputSchema>;

/** Response payload returned by the Salla order status endpoint. */
export interface SallaOrderStatusResult {
  status?: number;
  success?: boolean;
  data?: unknown;
}

/**
 * Critical, irreversible, money-related tool that updates a Salla order's status.
 * Always gated behind merchant approval by Step 8 of the policy engine.
 */
export const setStatusTool: ToolDefinition<SetStatusInput, SallaOrderStatusResult> = {
  name: 'salla.order.set_status',
  description: 'Updates the status of a Salla order',
  risk: 'critical',
  category: 'salla',
  sallaScopes: ['orders.read_write'],
  inputSchema: setStatusInputSchema,
  reversible: false,
  moneyRelated: true,
  summarise: (input: SetStatusInput, locale: Locale): string =>
    locale === 'ar'
      ? `تغيير حالة الطلب ${input.order_id} إلى ${input.status_id}`
      : `Change order ${input.order_id} status to ${input.status_id}`,
  execute: async (ctx: ToolContext, input: SetStatusInput): Promise<SallaOrderStatusResult> => {
    try {
      if (!ctx.sallaClient) {
        throw new Error('SallaClient is not configured in ToolContext');
      }
      ctx.logger?.info(
        {
          storeId: ctx.storeId.toString(),
          tool: 'salla.order.set_status',
          inputFields: fieldNames(input, 1),
        },
        'executing salla.order.set_status',
      );

      return await ctx.sallaClient.post<SallaOrderStatusResult>(
        `/orders/${encodeURIComponent(input.order_id)}/status`,
        { status_id: input.status_id },
      );
    } catch (err: unknown) {
      ctx.logger?.error(
        {
          storeId: ctx.storeId.toString(),
          tool: 'salla.order.set_status',
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'salla.order.set_status failed',
      );
      throw err;
    }
  },
};
