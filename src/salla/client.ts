import type { ToolSallaClient } from '../core/registry.js';
import { requestJson, type HttpOptions } from '../lib/http.js';
import { createLogger, type Logger } from '../logger.js';
import type { TokenManager } from './tokens.js';

/**
 * Thin Salla Admin API client for R1 order operations (scope `orders.read_write`).
 * Encapsulates {@link TokenManager} so OAuth tokens never leak to callers or agent tools.
 */
export class SallaClient {
  private readonly log: Logger;

  /**
   * @param base - Base URL for the Salla Admin v2 API.
   * @param tokens - Token manager responsible for encrypted storage and single-use refreshes.
   * @param http - Optional HTTP retry/timeout overrides (used in tests).
   * @param log - Optional Pino logger instance.
   */
  constructor(
    private readonly base: string,
    private readonly tokens: TokenManager,
    private readonly http: HttpOptions = {},
    log?: Logger,
  ) {
    this.log = log ?? createLogger();
  }

  private async call<TResponse = unknown>(
    storeId: number,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<TResponse> {
    try {
      const token = await this.tokens.getAccessToken(storeId);
      return await requestJson<TResponse>(
        `${this.base}${path}`,
        {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        },
        this.http,
      );
    } catch (err: unknown) {
      this.log.error(
        {
          storeId,
          method,
          path,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'salla API request failed',
      );
      throw err;
    }
  }

  /**
   * Creates a store-scoped, token-isolated {@link ToolSallaClient} facade safe for injection
   * into {@link ToolContext} without exposing OAuth credentials or {@link TokenManager}.
   *
   * @param storeId - Internal store ID bound to the tool execution context.
   * @returns A scoped {@link ToolSallaClient} limited to authenticated POST mutations.
   */
  forStore(storeId: number): ToolSallaClient {
    return {
      post: <TResponse = unknown>(
        path: string,
        body: Record<string, unknown>,
      ): Promise<TResponse> => this.call<TResponse>(storeId, 'POST', path, body),
    };
  }

  /**
   * Attaches a tag to a Salla order (`POST /orders/{order_id}/tags`, scope `orders.read_write`).
   *
   * @param storeId - Internal store ID.
   * @param orderId - Salla order identifier.
   * @param tagName - Tag string to apply.
   */
  async addOrderTag(
    storeId: number,
    orderId: string,
    tagName: string,
  ): Promise<unknown> {
    return this.call(
      storeId,
      'POST',
      `/orders/${encodeURIComponent(orderId)}/tags`,
      { tag_name: tagName },
    );
  }

  /**
   * Updates a Salla order's predefined status slug (`POST /orders/{order_id}/status`,
   * scope `orders.read_write`).
   *
   * @param storeId - Internal store ID.
   * @param orderId - Salla order identifier.
   * @param slug - Target Salla status slug.
   */
  async updateOrderStatus(
    storeId: number,
    orderId: string,
    slug: string,
  ): Promise<unknown> {
    return this.call(
      storeId,
      'POST',
      `/orders/${encodeURIComponent(orderId)}/status`,
      { slug },
    );
  }
}
