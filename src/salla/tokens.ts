import type { Repo } from '../db/types.js';
import type { FieldCrypto } from '../lib/crypto.js';
import { requestJson, type HttpOptions } from '../lib/http.js';
import { createLogger, type Logger } from '../logger.js';

const DEFAULT_REFRESH_MARGIN_MS = 3 * 24 * 3600 * 1000;

/** Dependencies injected into {@link TokenManager}. */
export interface TokenManagerDeps {
  repo: Repo;
  crypto: FieldCrypto;
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  http?: HttpOptions;
  now?: () => number;
  /** Refresh tokens proactively when remaining lifetime falls below this margin (default 3 days). */
  refreshMarginMs?: number;
  log?: Logger;
}

/** OAuth token bundle received in Salla's `app.store.authorize` webhook. */
export interface SallaAuthorizeTokens {
  access_token: string;
  refresh_token: string;
  expires: number | string;
}

interface ExtractedRefreshTokens {
  access: string;
  refresh: string;
  expires: number | string | undefined;
  expiresIn: number | string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function readExpiryField(
  obj: Record<string, unknown>,
  key: string,
): number | string | undefined {
  const val = obj[key];
  return typeof val === 'number' || typeof val === 'string' ? val : undefined;
}

function extractRefreshTokens(json: unknown): ExtractedRefreshTokens | null {
  if (!isRecord(json)) {
    return null;
  }
  const nested = isRecord(json.data) ? json.data : undefined;
  const access =
    readStringField(json, 'access_token') ??
    (nested ? readStringField(nested, 'access_token') : undefined);
  const refresh =
    readStringField(json, 'refresh_token') ??
    (nested ? readStringField(nested, 'refresh_token') : undefined);

  if (!access || !refresh) {
    return null;
  }

  return {
    access,
    refresh,
    expires:
      readExpiryField(json, 'expires') ??
      (nested ? readExpiryField(nested, 'expires') : undefined),
    expiresIn:
      readExpiryField(json, 'expires_in') ??
      (nested ? readExpiryField(nested, 'expires_in') : undefined),
  };
}

/**
 * Converts a Salla OAuth `expires` Unix timestamp (seconds or milliseconds) to a `Date`.
 *
 * @param expires - Unix epoch timestamp in seconds (< `1e12`) or milliseconds.
 * @returns Corresponding `Date` instance.
 * @throws {Error} When `expires` is non-numeric or non-positive.
 */
export function expiresToDate(expires: number | string): Date {
  const numeric = Number(expires);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new Error('invalid expires value');
  }
  return new Date(numeric < 1e12 ? numeric * 1000 : numeric);
}

/**
 * Manages encrypted Salla OAuth access and single-use refresh tokens per store.
 * Coordinates refreshes inside {@link Repo.withStoreLock} so concurrent workers
 * refresh at most once and never burn single-use refresh tokens.
 */
export class TokenManager {
  private readonly margin: number;
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(private readonly d: TokenManagerDeps) {
    this.margin = d.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
    this.now = d.now ?? Date.now;
    this.log = d.log ?? createLogger();
  }

  /**
   * Encrypts and persists initial OAuth tokens delivered via `app.store.authorize`.
   *
   * @param storeId - Internal store ID.
   * @param data - OAuth token fields from the Salla authorize payload.
   */
  async saveFromAuthorize(storeId: number, data: SallaAuthorizeTokens): Promise<void> {
    try {
      await this.d.repo.withStoreLock(storeId, (tx) =>
        tx.saveTokens(storeId, {
          accessTokenEnc: this.d.crypto.encrypt(data.access_token),
          refreshTokenEnc: this.d.crypto.encrypt(data.refresh_token),
          expiresAt: expiresToDate(data.expires),
        }),
      );
    } catch (err: unknown) {
      this.log.error(
        {
          storeId,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'failed to save authorized store tokens',
      );
      throw err;
    }
  }

  /**
   * Returns a valid plaintext access token for `storeId`, proactively refreshing
   * inside a store lock if the stored token is within the expiry margin.
   *
   * @param storeId - Internal store ID.
   * @returns Valid Salla OAuth access token (for internal API client use only).
   * @throws {Error} When no tokens exist for the store or refresh fails.
   */
  async getAccessToken(storeId: number): Promise<string> {
    try {
      const tokens = await this.d.repo.getTokens(storeId);
      if (!tokens) {
        throw new Error('no tokens for store (app not authorized yet)');
      }
      if (tokens.expiresAt.getTime() - this.now() > this.margin) {
        return this.d.crypto.decrypt(tokens.accessTokenEnc);
      }
      return await this.refresh(storeId);
    } catch (err: unknown) {
      this.log.error(
        {
          storeId,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'failed to obtain access token',
      );
      throw err;
    }
  }

  /**
   * Refreshes the store's single-use OAuth refresh token inside a distributed store lock.
   * Re-checks token freshness after acquiring the lock so concurrent callers reuse
   * an already-refreshed token instead of re-sending a consumed refresh token.
   *
   * @param storeId - Internal store ID.
   * @param force - When `true`, forces refresh even if the token is outside the expiry margin.
   * @returns Fresh Salla OAuth access token.
   */
  async refresh(storeId: number, force = false): Promise<string> {
    return this.d.repo.withStoreLock(storeId, async (tx): Promise<string> => {
      const current = await tx.getTokens(storeId);
      if (!current) {
        throw new Error('no tokens for store');
      }
      // Double-checked locking: another worker may have refreshed while we waited for the lock.
      if (!force && current.expiresAt.getTime() - this.now() > this.margin) {
        return this.d.crypto.decrypt(current.accessTokenEnc);
      }

      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.d.crypto.decrypt(current.refreshTokenEnc),
        client_id: this.d.clientId,
        client_secret: this.d.clientSecret,
      });

      // Security/reliability: never retry single-use refresh token requests automatically.
      const json = await requestJson(
        this.d.tokenUrl,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body,
        },
        { ...this.d.http, maxRetries: 0 },
      );

      const extracted = extractRefreshTokens(json);
      if (!extracted) {
        throw new Error('refresh response missing tokens');
      }

      const expiresAt = extracted.expires
        ? expiresToDate(extracted.expires)
        : new Date(this.now() + Number(extracted.expiresIn ?? 0) * 1000);

      await tx.saveTokens(storeId, {
        accessTokenEnc: this.d.crypto.encrypt(extracted.access),
        refreshTokenEnc: this.d.crypto.encrypt(extracted.refresh),
        expiresAt,
      });

      return extracted.access;
    });
  }
}
