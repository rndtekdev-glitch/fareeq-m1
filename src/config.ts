import { FORBIDDEN_STATUS } from './core/actions.js';
import 'dotenv/config';
import { z } from 'zod';

const b64Key32 = z
  .string()
  .min(1)
  .refine((v: string): boolean => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64');

const envSchema = z.object({
  APP_MODE: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.string().default('info'),

  DEMO_STORE_ID: z.string().min(1),
  WA_TEST_RECIPIENT_ALLOWLIST: z.string().default(''),

  DATABASE_URL: z.string().min(1),
  FIELD_ENCRYPTION_KEY: b64Key32,
  PHONE_HASH_KEY: b64Key32,

  SALLA_CLIENT_ID: z.string().min(1),
  SALLA_CLIENT_SECRET: z.string().min(1),
  SALLA_WEBHOOK_SECRET: z.string().min(1),
  SALLA_API_BASE: z.string().url().default('https://api.salla.dev/admin/v2'),
  SALLA_OAUTH_TOKEN_URL: z.string().url().default('https://accounts.salla.sa/oauth2/token'),
  /** App ID from the Partner Portal. Without it, nobody can sign in to the dashboard. */
  SALLA_APP_ID: z.string().trim().default(''),
  /** OAuth2 user-info endpoint for Easy-Mode embedded page tokens. Called with GET + Bearer. */
  SALLA_INTROSPECT_URL: z.string().url().default('https://accounts.salla.sa/oauth2/user/info'),
  COD_CONFIRMED_TAG: z.string().default('COD-confirmed'),
  COD_CANCEL_REQUESTED_TAG: z.string().default('COD-cancel-requested'),
  COD_CONFIRMED_STATUS_SLUG: z
    .string()
    .refine((slug) => !FORBIDDEN_STATUS.test(slug), 'must not cancel, refund or delete an order')
    .default(''),
  /** COD messages we start with one shopper in 24 hours: first message plus reminders. */
  COD_MESSAGES_PER_SHOPPER_PER_DAY: z.coerce.number().int().min(1).max(100).default(3),
  /** Minutes without an answer before the one reminder. */
  COD_REMINDER_AFTER_MINUTES: z.coerce.number().int().min(1).max(720).default(120),
  /** Minutes after the reminder before the order goes to the staff call list. */
  COD_TIMEOUT_AFTER_MINUTES: z.coerce.number().int().min(1).max(1440).default(240),

  META_GRAPH_BASE: z.string().url().default('https://graph.facebook.com/v23.0'),
  META_APP_SECRET: z.string().min(1),
  META_WEBHOOK_VERIFY_TOKEN: z.string().min(1),
  WA_PHONE_NUMBER_ID: z.string().min(1),
  WA_ACCESS_TOKEN: z.string().min(1),
  WA_COD_TEMPLATE_NAME: z.string().default(''),
  WA_COD_TEMPLATE_LANG: z.string().default('ar'),

  /** Global kill switch for R2 cart recovery. When `true`, no cart recovery message is sent. */
  CART_RECOVERY_KILL_SWITCH: z
    .string()
    .default('false')
    .transform((value) => value.trim().toLowerCase() === 'true'),

  /** Groq chat model used for voice replies. The fast model is tried first. */
  GROQ_CHAT_MODEL: z.string().default('llama-3.3-70b-versatile'),
  GROQ_CHAT_MODEL_FAST: z.string().default('llama-3.1-8b-instant'),
  /** Daily cap (tokens in + out) per store on the voice reply LLM. Fallback template is used when exceeded. */
  VOICE_DAILY_TOKEN_BUDGET: z.coerce.number().int().min(0).default(20000),
  /** Groq chat completions base URL. Override for tests. */
  GROQ_CHAT_API_BASE: z.string().url().default('https://api.groq.com/openai/v1'),
});

/** Validated application runtime configuration including the parsed WhatsApp allowlist. */
export type Config = z.infer<typeof envSchema> & { allowlist: Set<string> };

/**
 * Loads and validates environment variables at startup, enforcing R1 safety invariants.
 * Never includes secret values in validation error messages (only variable names).
 *
 * @param env - Environment key-value map (defaults to `process.env`).
 * @returns Validated {@link Config} object.
 * @throws {Error} When required variables are missing/invalid or `APP_MODE=production` in R1.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // Security: report only setting NAMES, never raw values.
    const names = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Invalid or missing settings: ${names}. See .env.example.`);
  }

  const cfg = parsed.data;
  // STOP guard: R1 must never run against live production stores.
  if (cfg.APP_MODE === 'production') {
    throw new Error('APP_MODE=production is disabled in R1 (demo store only).');
  }

  const allowlist = new Set(
    cfg.WA_TEST_RECIPIENT_ALLOWLIST.split(',')
      .map((entry: string): string => entry.replace(/\D/g, ''))
      .filter(Boolean),
  );

  return { ...cfg, allowlist };
}
