import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verifies Meta (WhatsApp) webhook signature.
 * Meta sends header: X-Hub-Signature-256: sha256=<hex>
 * Computed on exact raw request body bytes using META_APP_SECRET.
 */
export function verifyMetaSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!rawBody || rawBody.length === 0) return false;
  if (!signatureHeader || !appSecret) return false;

  const trimmedSig = signatureHeader.trim();
  const expected =
    'sha256=' +
    createHmac('sha256', appSecret).update(rawBody).digest('hex');

  const sigBuf = Buffer.from(trimmedSig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');

  if (sigBuf.length !== expBuf.length) return false;
  return timingSafeEqual(sigBuf, expBuf);
}

/**
 * Verifies Salla webhook signature.
 * Salla sends: X-Salla-Signature and X-Salla-Security-Strategy
 */
export function verifySallaSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  webhookSecret: string,
  strategyHeader?: string,
): boolean {
  if (!rawBody || rawBody.length === 0) return false;
  if (!signatureHeader || !webhookSecret) return false;

  const trimmedSig = signatureHeader.trim();
  const strategy = (strategyHeader ?? 'signature').trim().toLowerCase();

  // Salla supports different security strategies; HMAC-SHA256 hex is standard
  if (strategy === 'signature' || strategy === 'hmac' || strategy === 'secret') {
    const expectedHex = createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    const sigBuf = Buffer.from(trimmedSig, 'utf8');
    const expBuf = Buffer.from(expectedHex, 'utf8');

    if (sigBuf.length === expBuf.length && timingSafeEqual(sigBuf, expBuf)) {
      return true;
    }

    // Fallback: sha256= prefix comparison
    const expectedPrefixed = `sha256=${expectedHex}`;
    const expPrefBuf = Buffer.from(expectedPrefixed, 'utf8');
    return sigBuf.length === expPrefBuf.length && timingSafeEqual(sigBuf, expPrefBuf);
  }

  return false;
}
