// Reads the fields we need from a Salla order.created payload.
// Field paths are VERIFY items (see VERIFY_LOG.md); the readers try the documented shape first
// and a few likely alternatives, and return null rather than guessing.
export interface CodOrderInfo {
  orderId: string;
  orderRef: string | null;
  isCod: boolean;
  totalAmount: number | null;
  currency: string | null;
  phoneRaw: string | null;
  phoneCountryCode: string | null;
  firstName: string | null;
}

const get = (o: any, path: string): any => path.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
const first = (o: any, paths: string[]) => { for (const p of paths) { const v = get(o, p); if (v !== undefined && v !== null && v !== '') return v; } return null; };

export function readCodOrder(data: any): CodOrderInfo | null {
  const orderId = first(data, ['id']);
  if (orderId === null) return null;
  const method = String(first(data, ['payment_method', 'payment.method']) ?? '').toLowerCase();
  const amount = first(data, ['amounts.total.amount', 'total.amount', 'amounts.total']);
  return {
    orderId: String(orderId),
    orderRef: first(data, ['reference_id', 'reference']) !== null ? String(first(data, ['reference_id', 'reference'])) : null,
    isCod: method === 'cod',
    totalAmount: amount === null || isNaN(Number(amount)) ? null : Number(amount),
    currency: first(data, ['amounts.total.currency', 'total.currency', 'currency']),
    phoneRaw: first(data, ['customer.mobile', 'customer.phone', 'shipping.receiver.phone']),
    phoneCountryCode: first(data, ['customer.mobile_code', 'customer.country_code']),
    firstName: first(data, ['customer.first_name', 'customer.name']),
  };
}

/** Idempotency key for a Salla webhook: event + merchant + resource id + created_at, else body hash. */
export function sallaIdempotencyKey(body: any, rawHash: string): string {
  const id = body?.data?.id;
  if (body?.event && body?.merchant !== undefined && id !== undefined && body?.created_at) {
    return `salla:${body.event}:${body.merchant}:${id}:${body.created_at}`;
  }
  return `salla:raw:${rawHash}`;
}
