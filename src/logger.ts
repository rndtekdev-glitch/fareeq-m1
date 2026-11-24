// Logging rule (from the PoC): log field NAMES, never field VALUES from Salla or WhatsApp payloads.
// Use `fieldNames(obj)` to describe a payload. Safe metadata (event name, internal ids) may be logged.
import pino from 'pino';

export function createLogger(level = process.env.LOG_LEVEL ?? 'info') {
  return pino({
    level,
    base: undefined,
    // Belt and braces: if someone logs these keys by mistake, they are hidden.
    redact: {
      paths: [
        '*.access_token', '*.refresh_token', '*.mobile', '*.phone', '*.email',
        '*.address', '*.text', '*.body', 'authorization', 'headers.authorization',
      ],
      censor: '[hidden]',
    },
  });
}

export type Logger = ReturnType<typeof createLogger>;

/** Returns the key names of an object (one level, plus nested key names for objects), never values. */
export function fieldNames(obj: unknown, depth = 2, prefix = ''): string[] {
  if (obj === null || typeof obj !== 'object' || depth < 1) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const name = prefix ? `${prefix}.${k}` : k;
    out.push(name);
    if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...fieldNames(v, depth - 1, name));
  }
  return out;
}
