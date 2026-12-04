import { z } from 'zod';
import { fieldNames } from '../logger.js';
import type { Locale, ToolContext, ToolDefinition } from '../core/registry.js';

const pendingCountInputSchema = z.object({});

/** Input payload for the `cod.pending_count` tool. */
export type PendingCountInput = z.infer<typeof pendingCountInputSchema>;

/** Output payload returned by the `cod.pending_count` tool. */
export interface PendingCountOutput {
  count: number;
}

/**
 * Read-only agent tool that reports the count of pending COD confirmation flows for a store.
 */
export const pendingCountTool: ToolDefinition<PendingCountInput, PendingCountOutput> = {
  name: 'cod.pending_count',
  description: 'Returns the count of pending COD orders for the store',
  risk: 'read',
  category: 'core',
  inputSchema: pendingCountInputSchema,
  reversible: true,
  moneyRelated: false,
  summarise: (_input: PendingCountInput, locale: Locale): string =>
    locale === 'ar' ? 'حساب طلبات الدفع المعلقة' : 'Count pending COD orders',
  execute: async (ctx: ToolContext, input: PendingCountInput): Promise<PendingCountOutput> => {
    try {
      ctx.logger?.info(
        {
          storeId: ctx.storeId.toString(),
          tool: 'cod.pending_count',
          inputFields: fieldNames(input, 1),
        },
        'executing cod.pending_count',
      );
      // Pending DB query integration against Fareeq's `cod_flows` table.
      return { count: 0 };
    } catch (err: unknown) {
      ctx.logger?.error(
        {
          storeId: ctx.storeId.toString(),
          tool: 'cod.pending_count',
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'cod.pending_count failed',
      );
      throw err;
    }
  },
};
