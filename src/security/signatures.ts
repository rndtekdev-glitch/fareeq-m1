import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Safely compares two 64-character hex SHA-256 digests.
 */
function safeEqualHex(expectedHex: string, receivedHex: string): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(receivedHex)) return false;
  if (!/^[0-9a-fA-F]{64}$/.test(expectedHex)) return false;

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(receivedHex, 'hex');

  if (expectedBuf.length !== receivedBuf.length) return false;
  return timingSafeEqual(expectedBuf, receivedBuf);
}

/**
 * Verifies Meta (WhatsApp) webhook signature.
 * Header: X-Hub-Signature-256: sha256=<hex>
 */
export function verifyMetaSignature(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
  appSecret: string,
): boolean {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || !appSecret) return false;

  const header = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (typeof header !== 'string') return false;

  const prefix = 'sha256=';
  if (!header.startsWith(prefix)) return false;

  const receivedHex = header.slice(prefix.length).trim();
  const expectedHex = createHmac('sha256', appSecret.trim())
    .update(rawBody)
    .digest('hex');

  return safeEqualHex(expectedHex, receivedHex);
}

/**
 * Verifies Salla webhook signature.
 * Header: X-Salla-Signature (raw HMAC-SHA256 hex or sha256=<hex>)
 * When X-Salla-Security-Strategy is present it must be "Signature"; other strategies are refused.
 */
export function verifySallaSignature(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
  webhookSecret: string,
  strategyHeader?: string | string[] | undefined,
): boolean {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || !webhookSecret) return false;

  const strategy = Array.isArray(strategyHeader) ? strategyHeader[0] : strategyHeader;
  if (strategy !== undefined && strategy.trim().toLowerCase() !== 'signature') return false;

  const header = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (typeof header !== 'string') return false;

  const receivedHex = header.replace(/^sha256=/i, '').trim();
  const expectedHex = createHmac('sha256', webhookSecret.trim())
    .update(rawBody)
    .digest('hex');

  return safeEqualHex(expectedHex, receivedHex);
}
