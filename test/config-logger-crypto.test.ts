import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { fieldNames } from '../src/logger.js';
import { FieldCrypto, normalizePhone } from '../src/lib/crypto.js';
import { KEY_A, KEY_B, testEnv } from './helpers.js';

describe('config safety', () => {
  it('refuses APP_MODE=production in R1', () => {
    expect(() => loadConfig(testEnv({ APP_MODE: 'production' }))).toThrow(/disabled in R1/);
  });
  it('reports missing setting NAMES only, never values', () => {
    const env = testEnv({ SALLA_CLIENT_SECRET: '' });
    try { loadConfig(env); expect.unreachable(); } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('SALLA_CLIENT_SECRET');
      expect(msg).not.toContain('whsecret');
    }
  });
  it('builds the WhatsApp allowlist as digits', () => {
    const cfg = loadConfig(testEnv({ WA_TEST_RECIPIENT_ALLOWLIST: '+966 500 000 001, 966511111111' }));
    expect([...cfg.allowlist]).toEqual(['966500000001', '966511111111']);
  });
});

describe('logging rule: field names only', () => {
  it('fieldNames returns keys, never values', () => {
    const names = fieldNames({ customer: { mobile: '0500', first_name: 'Sara' }, id: 5 });
    expect(names).toEqual(['customer', 'customer.mobile', 'customer.first_name', 'id']);
    expect(JSON.stringify(names)).not.toContain('0500');
  });
  it('redacts token/phone keys if logged by mistake', () => {
    let out = '';
    const sink = new Writable({ write(c, _e, cb) { out += c.toString(); cb(); } });
    const log = pino({ redact: { paths: ['*.access_token', '*.mobile'], censor: '[hidden]' } }, sink);
    log.info({ data: { access_token: 'SECRET', mobile: '0500' } }, 'x');
    expect(out).not.toContain('SECRET');
    expect(out).not.toContain('0500');
  });
});

describe('field crypto and phones', () => {
  const c = new FieldCrypto(KEY_A, KEY_B);
  it('round-trips and uses a fresh IV each time', () => {
    const a = c.encrypt('9665'), b = c.encrypt('9665');
    expect(a).not.toEqual(b);
    expect(c.decrypt(a)).toBe('9665');
  });
  it('detects tampering', () => {
    const t = c.encrypt('hello').split('.');
    t[3] = Buffer.from('jello').toString('base64url');
    expect(() => c.decrypt(t.join('.'))).toThrow();
  });
  it('hashes phones deterministically', () => expect(c.hashPhone('966500000001')).toBe(c.hashPhone('966500000001')));
  it('normalises Saudi formats', () => {
    expect(normalizePhone('500000001', '+966')).toBe('966500000001');
    expect(normalizePhone('0500000001', '+966')).toBe('966500000001');
    expect(normalizePhone('0500000001')).toBe('966500000001');
    expect(normalizePhone('+966 50 000 0001')).toBe('966500000001');
    expect(normalizePhone('00966500000001')).toBe('966500000001');
    expect(normalizePhone('')).toBeNull();
    expect(normalizePhone('12')).toBeNull();
  });
});
