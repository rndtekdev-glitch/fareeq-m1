import { createHmac, timingSafeEqual } from 'node:crypto';

function safeEqualHex(expectedHex: string, receivedHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'hex');
  const received = Buffer.from(receivedHex.trim().toLowerCase(), 'hex');
  if (expected.length === 0 || expected.length !== received.length) {
    return false;
  }
  return timingSafeEqual(expected, received);
}

/**
 * Verifies a Salla webhook HMAC-SHA256 signature (`X-Salla-Signature`) against the
 * exact raw request bytes before JSON parsing.
 *
 * @param raw - Raw request body buffer.
 * @param signature - Hex-encoded `X-Salla-Signature` header value.
 * @param secret - Store/app webhook secret configured in Salla.
 * @param strategy - Optional `X-Salla-Security-Strategy` header (must be `'Signature'` if present).
 * @returns `true` if the signature is valid and matches in constant time.
 */
export function verifySallaSignature(
  raw: Buffer,
  signature: string | undefined,
  secret: string,
  strategy?: string,
): boolean {
  if (!signature) {
    return false;
  }
  if (strategy && strategy.toLowerCase() !== 'signature') {
    return false;
  }
  const expected = createHmac('sha256', secret).update(raw).digest('hex');
  return safeEqualHex(expected, signature);
}

/**
 * Verifies a Meta WhatsApp webhook HMAC-SHA256 signature (`X-Hub-Signature-256`)
 * formatted as `sha256=<hex>` against the exact raw request bytes.
 *
 * @param raw - Raw request body buffer.
 * @param header - `X-Hub-Signature-256` header value.
 * @param appSecret - Meta App Secret.
 * @returns `true` if the header prefix and constant-time HMAC comparison succeed.
 */
export function verifyMetaSignature(
  raw: Buffer,
  header: string | undefined,
  appSecret: string,
): boolean {
  if (!header || !header.startsWith('sha256=')) {
    return false;
  }
  const expected = createHmac('sha256', appSecret).update(raw).digest('hex');
  return safeEqualHex(expected, header.slice('sha256='.length));
}
