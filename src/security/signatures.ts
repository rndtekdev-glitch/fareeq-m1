import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyMetaSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!rawBody || rawBody.length === 0) return false;
  if (!signatureHeader || !appSecret) return false;

  const sig = signatureHeader.trim();

  // Meta sends: sha256=<hex>
  if (!sig.startsWith('sha256=')) return false;

  const receivedHex = sig.slice('sha256='.length);
  const expectedHex = createHmac('sha256', appSecret).update(rawBody).digest('hex');

  const a = Buffer.from(receivedHex, 'utf8');
  const b = Buffer.from(expectedHex, 'utf8');

  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function verifySallaSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  webhookSecret: string,
  strategyHeader?: string,
): boolean {
  if (!rawBody || rawBody.length === 0) return false;
  if (!signatureHeader || !webhookSecret) return false;

  const sig = signatureHeader.trim();
  const strategy = (strategyHeader ?? 'signature').trim().toLowerCase();

  if (strategy === 'signature' || strategy === 'hmac' || strategy === 'secret') {
    const expectedHex = createHmac('sha256', webhookSecret).update(rawBody).digest('hex');

    const a = Buffer.from(sig.replace(/^sha256=/i, ''), 'utf8');
    const b = Buffer.from(expectedHex, 'utf8');

    return a.length === b.length && timingSafeEqual(a, b);
  }

  return false;
}
