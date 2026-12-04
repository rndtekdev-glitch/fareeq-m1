import { z } from 'zod';
import type { Logger } from '../logger.js';
import type { RiskLevel } from './manifest.js';
import { pendingCountTool } from '../agent-tools/cod.pending_count.js';
import { addTagTool } from '../agent-tools/salla.order.add_tag.js';
import { setStatusTool } from '../agent-tools/salla.order.set_status.js';
import { sendButtonsTool } from '../agent-tools/whatsapp.send_buttons.js';
import { sendTextTool } from '../agent-tools/whatsapp.send_text.js';

/** Functional domain category of a registered agent tool. */
export type ToolCategory = 'salla' | 'whatsapp' | 'voice' | 'llm' | 'core' | 'external';

/** Supported localization codes for merchant-facing approval summaries. */
export type Locale = 'ar' | 'en';

/**
 * Token-isolated Salla API facade injected into agent tools.
 * Raw OAuth access/refresh tokens must never be exposed through this interface.
 */
export interface ToolSallaClient {
  /**
   * Sends an authenticated POST request to the Salla Admin API on behalf of the context store.
   *
   * @param path - Relative API path (e.g. `/orders/{id}/tags`).
   * @param body - JSON payload to transmit.
   */
  post<TResponse = unknown>(path: string, body: Record<string, unknown>): Promise<TResponse>;
}

/**
 * Token-isolated WhatsApp Cloud API facade injected into agent tools.
 * Meta access tokens and allowlist checks remain encapsulated inside the client implementation.
 */
export interface ToolWhatsAppClient {
  /** Sends an interactive button template or message to a verified recipient. */
  sendButtons(
    to: string,
    template: string,
    variables: string[],
  ): Promise<{ success: boolean; messageId?: string | null }>;
  /** Sends a plain-text WhatsApp message to a verified recipient. */
  sendText(to: string, text: string): Promise<{ success: boolean; messageId?: string | null }>;
}

/**
 * Execution context provided to an agent tool after passing the policy engine.
 */
export interface ToolContext {
  /** Internal store identifier owning the action. */
  storeId: bigint;
  /** Deterministic idempotency key (e.g. `approval:<uuid>`) to prevent duplicate side effects. */
  idempotencyKey: string;
  /**
   * Appends a structured entry to the store's audit log.
   * Callers must only include non-sensitive metadata in `details`.
   */
  audit: (action: string, details: Record<string, unknown>) => Promise<void>;
  /** Scoped Salla client with OAuth tokens injected transparently by the host runtime. */
  sallaClient?: ToolSallaClient;
  /** Scoped WhatsApp client with Meta credentials encapsulated by the host runtime. */
  whatsappClient?: ToolWhatsAppClient;
  /** Optional Pino logger for safe, structured diagnostics. */
  logger?: Logger;
}

/**
 * Declarative contract and executor for an agent-callable tool.
 *
 * @typeParam I - Validated input type produced by `inputSchema`.
 * @typeParam O - Output payload type returned by `execute`.
 */
export interface ToolDefinition<I = unknown, O = unknown> {
  name: string;
  description: string;
  risk: RiskLevel;
  category: ToolCategory;
  sallaScopes?: string[];
  inputSchema: z.ZodType<I>;
  reversible: boolean;
  moneyRelated: boolean;
  bulk?: { countFrom: (input: I) => number };
  summarise: (input: I, locale: Locale) => string;
  execute: (ctx: ToolContext, input: I) => Promise<O>;
}

/**
 * Central registry mapping unique tool names to their validated definitions.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<unknown, unknown>>();

  /**
   * Registers a tool definition, validating its name uniqueness and adapting
   * its typed callbacks so runtime callers can invoke tools uniformly via `unknown` inputs.
   *
   * @param tool - Strongly typed tool definition to register.
   * @throws {Error} When a tool with the same name is already registered.
   */
  register<I, O>(tool: ToolDefinition<I, O>): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool ${tool.name} already registered`);
    }

    const adapted: ToolDefinition<unknown, unknown> = {
      name: tool.name,
      description: tool.description,
      risk: tool.risk,
      category: tool.category,
      sallaScopes: tool.sallaScopes,
      inputSchema: tool.inputSchema,
      reversible: tool.reversible,
      moneyRelated: tool.moneyRelated,
      bulk: tool.bulk
        ? {
            countFrom: (rawInput: unknown): number => {
              const parsed = tool.inputSchema.parse(rawInput);
              return tool.bulk!.countFrom(parsed);
            },
          }
        : undefined,
      summarise: (rawInput: unknown, locale: Locale): string => {
        const parsed = tool.inputSchema.parse(rawInput);
        return tool.summarise(parsed, locale);
      },
      execute: async (ctx: ToolContext, rawInput: unknown): Promise<unknown> => {
        const parsed = tool.inputSchema.parse(rawInput);
        return tool.execute(ctx, parsed);
      },
    };

    this.tools.set(tool.name, adapted);
  }

  /**
   * Retrieves a registered tool by name.
   *
   * @param name - Fully qualified tool identifier (e.g. `salla.order.add_tag`).
   * @returns The tool definition if registered, otherwise `undefined`.
   */
  get(name: string): ToolDefinition<unknown, unknown> | undefined {
    return this.tools.get(name);
  }

  /**
   * Returns all currently registered tool definitions.
   *
   * @returns Array of registered tools.
   */
  getAll(): ToolDefinition<unknown, unknown>[] {
    return Array.from(this.tools.values());
  }
}

/** Singleton tool registry pre-populated with built-in platform tools. */
export const registry = new ToolRegistry();

registry.register(addTagTool);
registry.register(setStatusTool);
registry.register(sendButtonsTool);
registry.register(sendTextTool);
registry.register(pendingCountTool);
