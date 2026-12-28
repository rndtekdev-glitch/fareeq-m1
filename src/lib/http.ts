/** Fetch function signature injected into HTTP helpers for unit testing. */
export type FetchFn = typeof fetch;

/** Configuration options for {@link requestJson}. */
export interface HttpOptions {
  fetchFn?: FetchFn;
  maxRetries?: number;
  timeoutMs?: number;
  /**
   * `false`: do not repeat a request after a 5xx answer, because it may already have worked.
   * A 429 is still repeated: the server refused it. Default `true`.
   */
  retryServerErrors?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Error thrown by {@link requestJson} on non-2xx HTTP responses.
 * Stores only response status and top-level JSON key names (never values) to prevent PII/token leaks.
 */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly bodyKeys: string[],
    message: string,
    public readonly bodyPreview: string = '',
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Executes an HTTP request expecting JSON, applying timeouts and exponential backoff retries
 * on HTTP `429` (honoring `Retry-After`) and `5xx` responses.
 *
 * @typeParam TResponse - Expected parsed JSON payload shape.
 * @param url - Target request URL.
 * @param init - Standard `RequestInit` options.
 * @param opts - Optional retry, timeout, and fetch overrides.
 * @returns Parsed JSON body (or `null` for empty responses).
 * @throws {HttpError} On non-2xx responses after exhausting retries.
 */
export async function requestJson<TResponse = unknown>(
  url: string,
  init: RequestInit,
  opts: HttpOptions = {},
): Promise<TResponse> {
  const fetchFn = opts.fetchFn ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const maxRetries = opts.maxRetries ?? 3;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const canRetry = res.status === 429 || (res.status >= 500 && opts.retryServerErrors !== false);
    if (canRetry && attempt < maxRetries) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter, 60) * 1000
          : 500 * 2 ** attempt;
      await sleep(waitMs);
      continue;
    }

    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    if (!res.ok) {
      // Security: expose only JSON key names (never values) to respect the payload logging rule.
      const keys = isObjectRecord(json) ? Object.keys(json) : [];
      throw new HttpError(
        res.status,
        keys,
        `HTTP ${res.status} from ${new URL(url).host}`,
        text.slice(0, 200),
      );
    }

    return json as TResponse;
  }
}
