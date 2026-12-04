/** Normalized order metadata extracted from a Salla `order.created` payload. */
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const segment of path.split('.')) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function firstDefined(root: unknown, paths: readonly string[]): unknown {
  for (const path of paths) {
    const value = getPath(root, path);
    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }
  return null;
}

function asOptionalString(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

/**
 * Extracts Cash-on-Delivery (COD) order fields from a Salla `order.created` `data` object.
 * Tries documented Salla field paths first followed by known payload variants,
 * returning `null` rather than guessing when the order ID is absent.
 *
 * @param data - Untrusted `body.data` payload from a Salla webhook.
 * @returns Parsed {@link CodOrderInfo}, or `null` if the payload lacks a valid order ID.
 */
export function readCodOrder(data: unknown): CodOrderInfo | null {
  const orderId = firstDefined(data, ['id']);
  if (orderId === null || (typeof orderId !== 'string' && typeof orderId !== 'number')) {
    return null;
  }

  const method = (asOptionalString(firstDefined(data, ['payment_method', 'payment.method'])) ?? '')
    .toLowerCase();
  const rawAmount = firstDefined(data, ['amounts.total.amount', 'total.amount', 'amounts.total']);
  const numericAmount =
    typeof rawAmount === 'number' || typeof rawAmount === 'string' ? Number(rawAmount) : NaN;

  return {
    orderId: String(orderId),
    orderRef: asOptionalString(firstDefined(data, ['reference_id', 'reference'])),
    isCod: method === 'cod',
    totalAmount: rawAmount === null || Number.isNaN(numericAmount) ? null : numericAmount,
    currency: asOptionalString(
      firstDefined(data, ['amounts.total.currency', 'total.currency', 'currency']),
    ),
    phoneRaw: asOptionalString(
      firstDefined(data, ['customer.mobile', 'customer.phone', 'shipping.receiver.phone']),
    ),
    phoneCountryCode: asOptionalString(
      firstDefined(data, ['customer.mobile_code', 'customer.country_code']),
    ),
    firstName: asOptionalString(firstDefined(data, ['customer.first_name', 'customer.name'])),
  };
}

/**
 * Computes a deterministic idempotency key for an inbound Salla webhook.
 * Uses `event + merchant + resourceId + created_at` when all fields are present,
 * falling back to the SHA-256 hash of the raw request body.
 *
 * @param body - Parsed Salla webhook envelope.
 * @param rawHash - Hex SHA-256 digest of the raw request bytes.
 * @returns Unique idempotency key prefixed with `salla:`.
 */
export function sallaIdempotencyKey(body: unknown, rawHash: string): string {
  if (isRecord(body)) {
    const dataId = isRecord(body.data) ? body.data.id : undefined;
    if (
      typeof body.event === 'string' &&
      body.merchant !== undefined &&
      dataId !== undefined &&
      body.created_at !== undefined
    ) {
      return `salla:${body.event}:${String(body.merchant)}:${String(dataId)}:${String(body.created_at)}`;
    }
  }
  return `salla:raw:${rawHash}`;
}
