// fetch wrapper with timeout and 429 / 5xx retry (honours Retry-After). Injectable for tests.
export type FetchFn = typeof fetch;

export interface HttpOptions { fetchFn?: FetchFn; maxRetries?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> }

export class HttpError extends Error {
  constructor(public status: number, public bodyKeys: string[], message: string) { super(message); }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function requestJson(url: string, init: RequestInit, opts: HttpOptions = {}): Promise<any> {
  const fetchFn = opts.fetchFn ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const maxRetries = opts.maxRetries ?? 3;
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(opts.timeoutMs ?? 15000) });
    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 500 * 2 ** attempt);
      continue;
    }
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) {
      // Keep only key names of the error body (no values) to respect the logging rule.
      const keys = json && typeof json === 'object' ? Object.keys(json) : [];
      throw new HttpError(res.status, keys, `HTTP ${res.status} from ${new URL(url).host}`);
    }
    return json;
  }
}
