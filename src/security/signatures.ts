// Webhook signature checks. Both read the RAW request body (bytes), never the parsed JSON.
import { createHmac, timingSafeEqual } from 'node:crypto';

function safeEqualHex(expectedHex: string, receivedHex: string): boolean {
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(receivedHex.trim().toLowerCase(), 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Salla "Signature" strategy: X-Salla-Signature = hex(HMAC-SHA256(rawBody, webhookSecret)).
 * VERIFY: confirm encoding (hex) against a real demo-store delivery (see VERIFY_LOG.md).
 */
export function verifySallaSignature(raw: Buffer, signature: string | undefined, secret: string, strategy?: string): boolean {
  if (!signature) return false;
  if (strategy && strategy.toLowerCase() !== 'signature') return false;
  const expected = createHmac('sha256', secret).update(raw).digest('hex');
  return safeEqualHex(expected, signature);
}

/** Meta: X-Hub-Signature-256 = "sha256=" + hex(HMAC-SHA256(rawBody, appSecret)). VERIFY header name. */
export function verifyMetaSignature(raw: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header || !header.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', appSecret).update(raw).digest('hex');
  return safeEqualHex(expected, header.slice('sha256='.length));
}
