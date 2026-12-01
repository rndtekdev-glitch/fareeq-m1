import { z } from 'zod';
import { addTagTool } from '../agent-tools/salla.order.add_tag.js';
import { setStatusTool } from '../agent-tools/salla.order.set_status.js';
import { sendButtonsTool } from '../agent-tools/whatsapp.send_buttons.js';
import { sendTextTool } from '../agent-tools/whatsapp.send_text.js';
import { pendingCountTool } from '../agent-tools/cod.pending_count.js';

export interface ToolContext {
  storeId: bigint;
  idempotencyKey: string;
  audit: (action: string, details: any) => Promise<void>;
  sallaClient?: any; // Token-injected client
}

export interface ToolDefinition<I, O> {
  name: string;
  description: string;
  risk: 'read' | 'low' | 'medium' | 'high' | 'critical';
  category: 'salla' | 'whatsapp' | 'voice' | 'llm' | 'core' | 'external';
  sallaScopes?: string[];
  inputSchema: z.ZodType<I>;
  reversible: boolean;
  moneyRelated: boolean;
  bulk?: { countFrom: (input: I) => number };
  summarise: (input: I, locale: 'ar' | 'en') => string;
  execute: (ctx: ToolContext, input: I) => Promise<O>;
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition<any, any>>();

  register<I, O>(tool: ToolDefinition<I, O>) {
    if (this.tools.has(tool.name)) throw new Error(`Tool ${tool.name} already registered`);
    this.tools.set(tool.name, tool);
  }

  get(name: string) { return this.tools.get(name); }
  getAll() { return Array.from(this.tools.values()); }
}

export const registry = new ToolRegistry();

// Register all M2 tools
registry.register(addTagTool);
registry.register(setStatusTool);
registry.register(sendButtonsTool);
registry.register(sendTextTool);
registry.register(pendingCountTool);