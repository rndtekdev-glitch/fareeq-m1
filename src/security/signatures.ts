import { createHmac, timingSafeEqual } from 'node:crypto';

function safeEqualHex(expectedHex: string, receivedHex: string): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(receivedHex)) return false;
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(receivedHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyMetaSignature(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
  appSecret: string,
): boolean {
  if (!Buffer.isBuffer(rawBody) || !appSecret) return false;
  if (typeof signatureHeader !== 'string') return false;
  const prefix = 'sha256=';
  if (!signatureHeader.startsWith(prefix)) return false;
  const expected = createHmac('sha256', appSecret.trim()).update(rawBody).digest('hex');
  return safeEqualHex(expected, signatureHeader.slice(prefix.length).trim());
}

export function verifySallaSignature(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
  webhookSecret: string,
  _strategyHeader?: string,
): boolean {
  if (!Buffer.isBuffer(rawBody) || !webhookSecret) return false;
  if (typeof signatureHeader !== 'string') return false;
  const received = signatureHeader.replace(/^sha256=/i, '').trim();
  const expected = createHmac('sha256', webhookSecret.trim()).update(rawBody).digest('hex');
  return safeEqualHex(expected, received);
}
