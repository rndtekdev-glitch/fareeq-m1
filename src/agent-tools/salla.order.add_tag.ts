import { z } from 'zod';
import { ToolDefinition } from '../core/registry.js';

export const addTagTool: ToolDefinition<{ order_id: string, tag_name: string }, any> = {
  name: 'salla.order.add_tag',
  description: 'Adds a tag to a Salla order',
  risk: 'low',
  category: 'salla',
  sallaScopes: ['orders.read_write'],
  inputSchema: z.object({ order_id: z.string(), tag_name: z.string() }),
  reversible: true,
  moneyRelated: false,
  summarise: (input, locale) => locale === 'ar' ? `إضافة وسم ${input.tag_name} للطلب ${input.order_id}` : `Add tag ${input.tag_name} to order ${input.order_id}`,
  execute: async (ctx, input) => {
    // Note: Exact path from 03-agent-platform-spec Section 4.2
    return ctx.sallaClient.post(`/orders/${input.order_id}/tags`, { tag_name: input.tag_name });
  }
};