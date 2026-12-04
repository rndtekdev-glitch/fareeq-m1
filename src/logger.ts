import pino from 'pino';

/** Structured Pino logger configured with automatic sensitive-field redaction. */
export type Logger = pino.Logger;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/**
 * Creates a Pino logger configured to redact sensitive fields (tokens, phone numbers,
 * emails, addresses, message bodies, and authorization headers) if accidentally passed.
 *
 * Logging rule: always prefer {@link fieldNames} to log payload structure rather than raw values.
 *
 * @param level - Minimum log level (defaults to `process.env.LOG_LEVEL ?? 'info'`).
 * @returns Configured {@link Logger} instance.
 */
export function createLogger(level: string = process.env.LOG_LEVEL ?? 'info'): Logger {
  return pino({
    level,
    base: undefined,
    // Belt-and-braces redaction in case sensitive keys are accidentally included.
    redact: {
      paths: [
        '*.access_token',
        '*.refresh_token',
        '*.mobile',
        '*.phone',
        '*.email',
        '*.address',
        '*.text',
        '*.body',
        'authorization',
        'headers.authorization',
      ],
      censor: '[hidden]',
    },
  });
}

/**
 * Extracts dot-delimited field names from an object up to `depth` levels without
 * exposing any field values. Safe for logging Salla and WhatsApp webhook shapes.
 *
 * @param obj - Unknown payload to inspect.
 * @param depth - Maximum nesting depth to traverse (default `2`).
 * @param prefix - Internal key prefix accumulated during recursion.
 * @returns List of field names present in `obj`.
 */
export function fieldNames(obj: unknown, depth = 2, prefix = ''): string[] {
  if (!isRecord(obj) || depth < 1) {
    return [];
  }

  const out: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const name = prefix ? `${prefix}.${key}` : key;
    out.push(name);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out.push(...fieldNames(value, depth - 1, name));
    }
  }
  return out;
}
