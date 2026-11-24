import { describe, expect, it } from 'vitest';
import { verifyMetaSignature, verifySallaSignature } from '../src/security/signatures.js';
import { metaSig, sallaSig } from './helpers.js';

describe('Salla signature (raw body HMAC-SHA256)', () => {
  const raw = '{"event":"order.created","merchant":1}';
  it('accepts a correct signature', () => {
    expect(verifySallaSignature(Buffer.from(raw), sallaSig(raw), 'whsecret', 'Signature')).toBe(true);
  });
  it('rejects a wrong secret, a changed body, a missing header and another strategy', () => {
    expect(verifySallaSignature(Buffer.from(raw), sallaSig(raw, 'other'), 'whsecret')).toBe(false);
    expect(verifySallaSignature(Buffer.from(raw + ' '), sallaSig(raw), 'whsecret')).toBe(false);
    expect(verifySallaSignature(Buffer.from(raw), undefined, 'whsecret')).toBe(false);
    expect(verifySallaSignature(Buffer.from(raw), sallaSig(raw), 'whsecret', 'Token')).toBe(false);
    expect(verifySallaSignature(Buffer.from(raw), 'not-hex', 'whsecret')).toBe(false);
  });
  it('is sensitive to whitespace (re-serialised JSON would fail, so raw bytes are required)', () => {
    const reserialised = JSON.stringify(JSON.parse(' { "a" : 1 } '));
    expect(verifySallaSignature(Buffer.from(reserialised), sallaSig(' { "a" : 1 } '), 'whsecret')).toBe(false);
  });
});

describe('Meta signature (X-Hub-Signature-256)', () => {
  const raw = '{"entry":[]}';
  it('accepts sha256=<hex>', () => expect(verifyMetaSignature(Buffer.from(raw), metaSig(raw), 'appsecret')).toBe(true));
  it('rejects without prefix or with wrong secret', () => {
    expect(verifyMetaSignature(Buffer.from(raw), metaSig(raw).slice(7), 'appsecret')).toBe(false);
    expect(verifyMetaSignature(Buffer.from(raw), metaSig(raw, 'x'), 'appsecret')).toBe(false);
  });
});
