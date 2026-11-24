// Field-level encryption (AES-256-GCM) and phone hashing (HMAC-SHA256).
// R1 uses a key from the environment; production will wrap per-store keys with a KMS (see VERIFY_LOG.md).
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

export class FieldCrypto {
  private readonly key: Buffer;
  private readonly hashKey: Buffer;
  constructor(encKeyB64: string, hashKeyB64: string) {
    this.key = Buffer.from(encKeyB64, 'base64');
    this.hashKey = Buffer.from(hashKeyB64, 'base64');
    if (this.key.length !== 32 || this.hashKey.length !== 32) throw new Error('keys must be 32 bytes');
  }
  /** Returns "v1.<iv>.<tag>.<ciphertext>" (base64url parts). */
  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
  }
  decrypt(token: string): string {
    const [v, iv, tag, ct] = token.split('.');
    if (v !== 'v1' || !iv || !tag || !ct) throw new Error('bad ciphertext');
    const d = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  }
  hashPhone(e164Digits: string): string {
    return createHmac('sha256', this.hashKey).update(e164Digits).digest('hex');
  }
}

/** Normalise a Saudi/GCC phone to international digits only (e.g. "+966 5x" / "05x" -> "9665x"). */
export function normalizePhone(raw: string | number | undefined | null, countryCode?: string | number | null): string | null {
  if (raw === undefined || raw === null) return null;
  let digits = String(raw).replace(/\D/g, '');
  const cc = countryCode === undefined || countryCode === null ? '' : String(countryCode).replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (cc && !digits.startsWith(cc)) {
    digits = cc + digits.replace(/^0+/, '');
  } else if (!cc && digits.startsWith('05') && digits.length === 10) {
    digits = '966' + digits.slice(1); // Saudi local mobile format
  }
  return digits.length >= 9 && digits.length <= 15 ? digits : null;
}
