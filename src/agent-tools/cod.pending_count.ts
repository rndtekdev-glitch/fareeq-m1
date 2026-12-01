import { z } from 'zod';
import { ToolDefinition } from '../core/registry.js';

export const pendingCountTool: ToolDefinition<{}, { count: number }> = {
  name: 'cod.pending_count',
  description: 'Returns the count of pending COD orders for the store',
  risk: 'read',
  category: 'core',
  inputSchema: z.object({}),
  reversible: true,
  moneyRelated: false,
  summarise: (input, locale) => locale === 'ar' ? `حساب طلبات الدفع المعلقة` : `Count pending COD orders`,
  execute: async (ctx, input) => {
    // From spec: Fareeq's own cod_flows table
    return { count: 0 }; // Will be wired to DB query later
  }
};