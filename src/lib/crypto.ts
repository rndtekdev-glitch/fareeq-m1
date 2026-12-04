import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const CIPHERTEXT_VERSION = 'v1';
const IV_BYTES = 12;
const KEY_BYTES = 32;

/**
 * Field-level encryption (AES-256-GCM) and deterministic phone hashing (HMAC-SHA256).
 * R1 uses keys sourced from environment configuration; production wraps per-store keys via KMS.
 */
export class FieldCrypto {
  private readonly key: Buffer;
  private readonly hashKey: Buffer;

  /**
   * @param encKeyB64 - Base64-encoded 32-byte AES-256-GCM encryption key.
   * @param hashKeyB64 - Base64-encoded 32-byte HMAC-SHA256 key for phone lookups.
   * @throws {Error} When either decoded key is not exactly 32 bytes.
   */
  constructor(encKeyB64: string, hashKeyB64: string) {
    this.key = Buffer.from(encKeyB64, 'base64');
    this.hashKey = Buffer.from(hashKeyB64, 'base64');
    if (this.key.length !== KEY_BYTES || this.hashKey.length !== KEY_BYTES) {
      throw new Error('keys must be 32 bytes');
    }
  }

  /**
   * Encrypts a UTF-8 plaintext string using a fresh 96-bit random IV per call.
   *
   * @param plain - Plaintext value to encrypt.
   * @returns Serialized token formatted as `v1.<iv>.<tag>.<ciphertext>` (base64url parts).
   */
  encrypt(plain: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return [
      CIPHERTEXT_VERSION,
      iv.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      ciphertext.toString('base64url'),
    ].join('.');
  }

  /**
   * Decrypts and authenticates a token produced by {@link FieldCrypto.encrypt}.
   *
   * @param token - Serialized `v1.<iv>.<tag>.<ciphertext>` string.
   * @returns Decrypted UTF-8 plaintext.
   * @throws {Error} When the token format is malformed or authentication fails.
   */
  decrypt(token: string): string {
    const [version, iv, tag, ciphertext] = token.split('.');
    if (version !== CIPHERTEXT_VERSION || !iv || !tag || !ciphertext) {
      throw new Error('bad ciphertext');
    }
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.key,
      Buffer.from(iv, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  }

  /**
   * Computes a deterministic HMAC-SHA256 hex digest of normalized international phone digits.
   *
   * @param e164Digits - Normalized digits-only phone number (e.g. `966500000001`).
   * @returns Hex-encoded HMAC digest suitable for equality lookups without storing plaintext PII.
   */
  hashPhone(e164Digits: string): string {
    return createHmac('sha256', this.hashKey).update(e164Digits).digest('hex');
  }
}

/**
 * Normalizes a Saudi/GCC phone number into international digits-only form
 * (e.g. `"+966 5x"` or `"05x"` -> `"9665x"`).
 *
 * @param raw - Raw mobile or phone input from Salla or Meta payloads.
 * @param countryCode - Optional dialing code supplied separately by Salla.
 * @returns Normalized 9-to-15-digit phone string, or `null` if invalid.
 */
export function normalizePhone(
  raw: string | number | undefined | null,
  countryCode?: string | number | null,
): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }

  let digits = String(raw).replace(/\D/g, '');
  const cc =
    countryCode === undefined || countryCode === null
      ? ''
      : String(countryCode).replace(/\D/g, '');

  if (!digits) {
    return null;
  }
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  if (cc && !digits.startsWith(cc)) {
    digits = cc + digits.replace(/^0+/, '');
  } else if (!cc && digits.startsWith('05') && digits.length === 10) {
    // Saudi local mobile format (05XXXXXXXX -> 9665XXXXXXXX)
    digits = `966${digits.slice(1)}`;
  }

  return digits.length >= 9 && digits.length <= 15 ? digits : null;
}
