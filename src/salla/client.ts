// Thin Salla Admin API client. Only the calls R1 needs. All need scope orders.read_write (VERIFY for our app).
import { requestJson, type HttpOptions } from '../lib/http.js';
import type { TokenManager } from './tokens.js';

export class SallaClient {
  constructor(private readonly base: string, private readonly tokens: TokenManager, private readonly http: HttpOptions = {}) {}

  private async call(storeId: number, method: string, path: string, body?: unknown) {
    const token = await this.tokens.getAccessToken(storeId);
    return requestJson(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }, this.http);
  }

  /** POST /orders/{order_id}/tags  { tag_name }  — docs: scope orders.read_write. */
  addOrderTag(storeId: number, orderId: string, tagName: string) {
    return this.call(storeId, 'POST', `/orders/${encodeURIComponent(orderId)}/tags`, { tag_name: tagName });
  }

  /** POST /orders/{order_id}/status  { slug } — predefined Salla status. Docs: scope orders.read_write. */
  updateOrderStatus(storeId: number, orderId: string, slug: string) {
    return this.call(storeId, 'POST', `/orders/${encodeURIComponent(orderId)}/status`, { slug });
  }
}
