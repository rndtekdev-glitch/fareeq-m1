// Salla token manager.
// - Easy Mode: tokens arrive in the app.store.authorize webhook; we store them encrypted.
// - Refresh tokens are SINGLE-USE: refresh runs inside a per-store lock, re-reads tokens after
//   getting the lock (another worker may have refreshed already), and saves both new tokens together.
import type { FieldCrypto } from '../lib/crypto.js';
import { requestJson, type HttpOptions } from '../lib/http.js';
import type { Repo } from '../db/types.js';

export interface TokenManagerDeps {
  repo: Repo;
  crypto: FieldCrypto;
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  http?: HttpOptions;
  now?: () => number;
  refreshMarginMs?: number; // refresh when less than this much time is left (default 3 days)
}

/** Salla sends `expires` as a unix timestamp in seconds (VERIFY). Accept seconds or ms. */
export function expiresToDate(expires: number | string): Date {
  const n = Number(expires);
  if (!Number.isFinite(n) || n <= 0) throw new Error('invalid expires value');
  return new Date(n < 1e12 ? n * 1000 : n);
}

export class TokenManager {
  private readonly margin: number;
  private readonly now: () => number;
  constructor(private readonly d: TokenManagerDeps) {
    this.margin = d.refreshMarginMs ?? 3 * 24 * 3600 * 1000;
    this.now = d.now ?? Date.now;
  }

  async saveFromAuthorize(storeId: number, data: { access_token: string; refresh_token: string; expires: number | string }) {
    await this.d.repo.withStoreLock(storeId, (tx) =>
      tx.saveTokens(storeId, {
        accessTokenEnc: this.d.crypto.encrypt(data.access_token),
        refreshTokenEnc: this.d.crypto.encrypt(data.refresh_token),
        expiresAt: expiresToDate(data.expires),
      }));
  }

  /** Returns a valid access token, refreshing first if it is close to expiry. */
  async getAccessToken(storeId: number): Promise<string> {
    const t = await this.d.repo.getTokens(storeId);
    if (!t) throw new Error('no tokens for store (app not authorized yet)');
    if (t.expiresAt.getTime() - this.now() > this.margin) return this.d.crypto.decrypt(t.accessTokenEnc);
    return this.refresh(storeId);
  }

  async refresh(storeId: number, force = false): Promise<string> {
    return this.d.repo.withStoreLock(storeId, async (tx) => {
      const current = await tx.getTokens(storeId);
      if (!current) throw new Error('no tokens for store');
      // Someone else refreshed while we waited for the lock: use their result, do NOT refresh again.
      if (!force && current.expiresAt.getTime() - this.now() > this.margin) return this.d.crypto.decrypt(current.accessTokenEnc);
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.d.crypto.decrypt(current.refreshTokenEnc),
        client_id: this.d.clientId,
        client_secret: this.d.clientSecret,
      });
      const json = await requestJson(this.d.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
      }, { ...this.d.http, maxRetries: 0 }); // never retry a single-use refresh automatically
      const access = json?.access_token ?? json?.data?.access_token;
      const refresh = json?.refresh_token ?? json?.data?.refresh_token;
      const expiresIn = json?.expires_in ?? json?.data?.expires_in;
      const expires = json?.expires ?? json?.data?.expires;
      if (!access || !refresh) throw new Error('refresh response missing tokens');
      const expiresAt = expires ? expiresToDate(expires) : new Date(this.now() + Number(expiresIn ?? 0) * 1000);
      await tx.saveTokens(storeId, {
        accessTokenEnc: this.d.crypto.encrypt(access),
        refreshTokenEnc: this.d.crypto.encrypt(refresh),
        expiresAt,
      });
      return access as string;
    });
  }
}
