// Reads and checks all settings from environment variables (.env in development).
// The app refuses to start if a required value is missing or a safety rule is broken.
import 'dotenv/config';
import { z } from 'zod';

const b64Key32 = z
  .string()
  .min(1)
  .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64');

const schema = z.object({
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
  COD_CONFIRMED_TAG: z.string().default('COD-confirmed'),
  COD_CANCEL_REQUESTED_TAG: z.string().default('COD-cancel-requested'),
  COD_CONFIRMED_STATUS_SLUG: z.string().default(''),

  META_GRAPH_BASE: z.string().url().default('https://graph.facebook.com/v23.0'),
  META_APP_SECRET: z.string().min(1),
  META_WEBHOOK_VERIFY_TOKEN: z.string().min(1),
  WA_PHONE_NUMBER_ID: z.string().min(1),
  WA_ACCESS_TOKEN: z.string().min(1),
  WA_COD_TEMPLATE_NAME: z.string().default(''),
  WA_COD_TEMPLATE_LANG: z.string().default('ar'),
});

export type Config = z.infer<typeof schema> & { allowlist: Set<string> };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Print only the NAMES of the bad settings, never their values.
    const names = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid or missing settings: ${names}. See .env.example.`);
  }
  const cfg = parsed.data;
  // STOP: R1 must never run against live stores. Go-live needs CEO approval and a code change.
  if (cfg.APP_MODE === 'production') {
    throw new Error('APP_MODE=production is disabled in R1 (demo store only).');
  }
  const allowlist = new Set(
    cfg.WA_TEST_RECIPIENT_ALLOWLIST.split(',')
      .map((s) => s.replace(/\D/g, ''))
      .filter(Boolean),
  );
  return { ...cfg, allowlist };
}
