import { z } from 'zod';
import { ToolDefinition } from '../core/registry.js';

export const setStatusTool: ToolDefinition<{ order_id: string, status_id: string }, any> = {
  name: 'salla.order.set_status',
  description: 'Updates the status of a Salla order',
  risk: 'critical',
  category: 'salla',
  sallaScopes: ['orders.read_write'],
  inputSchema: z.object({ order_id: z.string(), status_id: z.string() }),
  reversible: false,
  moneyRelated: true,
  summarise: (input, locale) => locale === 'ar' ? `تغيير حالة الطلب ${input.order_id} إلى ${input.status_id}` : `Change order ${input.order_id} status to ${input.status_id}`,
  execute: async (ctx, input) => {
    // Path not explicitly given in 4.2, using standard Salla pattern
    return ctx.sallaClient.post(`/orders/${input.order_id}/status`, { status_id: input.status_id });
  }
};