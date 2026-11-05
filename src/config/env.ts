import 'dotenv/config';
import { z } from 'zod';

const csv = z
  .string()
  .optional()
  .transform((v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean));

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().positive().default(3000),
    DATABASE_URL: z.string().min(1),
    APP_API_KEY: z.string().min(32, 'APP_API_KEY must be at least 32 chars (npm run keys:generate)'),
    TOKEN_ENCRYPTION_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'TOKEN_ENCRYPTION_KEY must be 32 bytes, base64'),
    PUBLIC_BASE_URL: optionalString,
    SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(0),

    PLAID_CLIENT_ID: optionalString,
    PLAID_SECRET: optionalString,
    PLAID_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
    PLAID_PRODUCTS: csv,
    PLAID_REQUIRED_IF_SUPPORTED_PRODUCTS: csv,
    PLAID_REDIRECT_URI: optionalString,

    TELLER_APPLICATION_ID: optionalString,
    TELLER_ENV: z.enum(['sandbox', 'development', 'production']).default('sandbox'),
    TELLER_CERT_PATH: optionalString,
    TELLER_KEY_PATH: optionalString,
    TELLER_WEBHOOK_SECRETS: csv,
    TELLER_TOKEN_SIGNING_KEY: optionalString,
    TELLER_CAPITAL_ONE_INSTITUTION_ID: optionalString,
  })
  .superRefine((env, ctx) => {
    if (Boolean(env.PLAID_CLIENT_ID) !== Boolean(env.PLAID_SECRET)) {
      ctx.addIssue({ code: 'custom', message: 'Set both PLAID_CLIENT_ID and PLAID_SECRET, or neither' });
    }
    if (env.TELLER_APPLICATION_ID && env.TELLER_ENV !== 'sandbox' && !(env.TELLER_CERT_PATH && env.TELLER_KEY_PATH)) {
      ctx.addIssue({
        code: 'custom',
        message: `TELLER_ENV=${env.TELLER_ENV} requires mTLS: set TELLER_CERT_PATH and TELLER_KEY_PATH`,
      });
    }
  });

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(env)'}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const env = parsed.data;
  if (env.PLAID_PRODUCTS.length === 0) env.PLAID_PRODUCTS = ['transactions'];
  return env;
}

export const plaidEnabled = (env: Env) => Boolean(env.PLAID_CLIENT_ID && env.PLAID_SECRET);
export const tellerEnabled = (env: Env) => Boolean(env.TELLER_APPLICATION_ID);
