import { describe, expect, it } from 'vitest';
import { MemoryRepo } from '../src/db/memoryRepo.js';
import { FieldCrypto } from '../src/lib/crypto.js';
import { TokenManager, expiresToDate } from '../src/salla/tokens.js';
import { fakeFetch, json, KEY_A, KEY_B } from './helpers.js';

function setup(responder: () => Response | Promise<Response>, now = Date.now()) {
  const repo = new MemoryRepo();
  const crypto = new FieldCrypto(KEY_A, KEY_B);
  const ff = fakeFetch([{ match: (u) => u.includes('/oauth2/token'), reply: responder }]);
  const tm = new TokenManager({ repo, crypto, clientId: 'cid', clientSecret: 'cs', tokenUrl: 'https://accounts.salla.test/oauth2/token', http: { fetchFn: ff.fn }, now: () => now });
  return { repo, crypto, ff, tm };
}

describe('Salla token manager (single-use refresh token)', () => {
  it('uses the stored token while it is not close to expiry', async () => {
    const { repo, tm, ff } = setup(() => json({}));
    await repo.upsertStore('1');
    await tm.saveFromAuthorize(1, { access_token: 'A1', refresh_token: 'R1', expires: Math.floor(Date.now() / 1000) + 14 * 86400 });
    expect(await tm.getAccessToken(1)).toBe('A1');
    expect(ff.calls).toHaveLength(0);
  });

  it('refreshes ONCE when many callers ask at the same time, and saves both new tokens', async () => {
    let n = 0;
    const { repo, tm, ff, crypto } = setup(async () => {
      n++;
      await new Promise((r) => setTimeout(r, 20)); // slow network
      return json({ access_token: 'A2', refresh_token: 'R2', expires_in: 14 * 86400 });
    });
    await repo.upsertStore('1');
    await tm.saveFromAuthorize(1, { access_token: 'A1', refresh_token: 'R1', expires: Math.floor(Date.now() / 1000) + 3600 }); // 1 hour left
    const results = await Promise.all(Array.from({ length: 10 }, () => tm.getAccessToken(1)));
    expect(results.every((r) => r === 'A2')).toBe(true);
    expect(n).toBe(1);
    expect(ff.calls[0]!.body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'R1' });
    const saved = await repo.getTokens(1);
    expect(crypto.decrypt(saved!.refreshTokenEnc)).toBe('R2');
    expect(crypto.decrypt(saved!.accessTokenEnc)).toBe('A2');
  });

  it('does not retry a failed refresh (a retry could burn the single-use token)', async () => {
    let n = 0;
    const { repo, tm } = setup(() => { n++; return json({ error: 'invalid_grant' }, 500); });
    await repo.upsertStore('1');
    await tm.saveFromAuthorize(1, { access_token: 'A1', refresh_token: 'R1', expires: Math.floor(Date.now() / 1000) + 60 });
    await expect(tm.getAccessToken(1)).rejects.toThrow(/HTTP 500/);
    expect(n).toBe(1);
    expect((await repo.getTokens(1))!.refreshTokenEnc).toBeTruthy(); // old tokens kept
  });

  it('parses expires in seconds or milliseconds', () => {
    expect(expiresToDate(1_800_000_000).getTime()).toBe(1_800_000_000_000);
    expect(expiresToDate(1_800_000_000_000).getTime()).toBe(1_800_000_000_000);
    expect(() => expiresToDate('x')).toThrow();
  });
});
