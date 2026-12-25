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

const emails = z
  .string()
  .optional()
  .transform((v) => (v ?? '').toLowerCase().split(/[\s,;]+/).filter(Boolean));

/** A team domain as people write it (a team name, a host or an https:// address) as the origin that issues its tokens. */
const teamOrigin = optionalString.transform((v, ctx) => {
  if (v === undefined) return undefined;
  const host = v.includes('.') ? v : `${v}.cloudflareaccess.com`;
  try {
    const url = new URL(host.includes('://') ? host : `https://${host}`);
    if (url.protocol === 'https:' && url.href === `${url.origin}/`) return url.origin;
  } catch {
    // Not an address: reported below.
  }
  ctx.addIssue({ code: 'custom', message: 'must look like https://<team>.cloudflareaccess.com' });
  return z.NEVER;
});

/** Node reads TZ itself, and quietly uses UTC for a name it doesn't know. A leading ":" is the POSIX form some systems set. */
const timeZone = optionalString.refine((v) => {
  if (v === undefined || v.startsWith(':')) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}, 'must be a time zone name like America/New_York');

/** An http(s) address without trailing slashes, because paths like /webhooks/plaid are added to its end. */
const baseUrl = optionalString.transform((v, ctx) => {
  if (v === undefined) return undefined;
  if (/^https?:\/\//i.test(v) && !/[?#]/.test(v) && URL.canParse(v)) return new URL(v).href.replace(/\/+$/, '');
  ctx.addIssue({ code: 'custom', message: 'must be an http:// or https:// address like https://money.example.com, without ? or #' });
  return z.NEVER;
});

const ACCESS_VARS = ['CF_ACCESS_TEAM_DOMAIN', 'CF_ACCESS_AUD', 'ALLOWED_EMAILS'] as const;

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().positive().default(3000),
    APP_PORT: z.coerce.number().int().positive().default(3000),
    DATABASE_URL: z.string().min(1),
    TZ: timeZone,
    APP_API_KEY: z.string().min(32, 'APP_API_KEY must be at least 32 chars (npm run keys:generate)'),
    TOKEN_ENCRYPTION_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'TOKEN_ENCRYPTION_KEY must be 32 bytes, base64'),
    PUBLIC_BASE_URL: baseUrl,
    SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(0),

    APP_ENV: optionalString,
    CF_ACCESS_TEAM_DOMAIN: teamOrigin,
    CF_ACCESS_AUD: optionalString,
    ALLOWED_EMAILS: emails,
    SIGN_IN_WITH_ACCESS: z.enum(['true', 'false', ''], 'must be true or false').default('false').transform((v) => v === 'true'),

    PLAID_CLIENT_ID: optionalString,
    PLAID_SECRET: optionalString,
    PLAID_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
    PLAID_PRODUCTS: csv,
    PLAID_REQUIRED_IF_SUPPORTED_PRODUCTS: csv,
    PLAID_REDIRECT_URI: optionalString,
  })
  .superRefine((env, ctx) => {
    if (Boolean(env.PLAID_CLIENT_ID) !== Boolean(env.PLAID_SECRET)) {
      ctx.addIssue({ code: 'custom', message: 'Set both PLAID_CLIENT_ID and PLAID_SECRET, or neither' });
    }
    // All three or none. With APP_ENV=production none is refused too, so a hosted copy that lost its settings never opens up.
    const missing = ACCESS_VARS.filter((name) => !env[name]?.length);
    if (missing.length > 0 && (missing.length < ACCESS_VARS.length || env.APP_ENV?.toLowerCase() === 'production')) {
      ctx.addIssue({
        code: 'custom',
        message: `Cloudflare Access is missing ${missing.join(', ')}. To run without it, leave ${ACCESS_VARS.join(', ')} and APP_ENV empty`,
      });
    }
    if (env.SIGN_IN_WITH_ACCESS && missing.length > 0) {
      ctx.addIssue({ code: 'custom', message: `SIGN_IN_WITH_ACCESS=true needs ${ACCESS_VARS.join(', ')}` });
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

export interface AccessSettings {
  /** https://<team>.cloudflareaccess.com: the tokens' issuer, which also publishes its keys. */
  issuer: string;
  audience: string;
  /** Lower case. */
  allowedEmails: ReadonlySet<string>;
}

/** The Cloudflare Access settings, or null when the app runs without it. loadEnv has already refused a partial set. */
export function accessSettings(env: Env): AccessSettings | null {
  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) return null;
  return { issuer: env.CF_ACCESS_TEAM_DOMAIN, audience: env.CF_ACCESS_AUD, allowedEmails: new Set(env.ALLOWED_EMAILS) };
}
