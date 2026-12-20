import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';
import { LOGIN_WINDOW_MS, LoginLimiter, TRIES_PER_CALLER, TRIES_PER_USERNAME } from '../src/http/loginLimiter.js';
import type { Providers } from '../src/providers/registry.js';

const base = {
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
};
const PASSWORD = 'Alice-pass-123!';
const db = new PrismaClient();
let clock = 0;
let app: FastifyInstance;
let passwordChecks: ReturnType<typeof vi.spyOn>;

async function start(vars: Record<string, string> = {}, accessKeys?: ReturnType<typeof createLocalJWKSet>) {
  const env = loadEnv({ ...base, ...vars });
  const services = createServices(env, { info() {}, warn() {}, error() {} }, { db, providers: {} as Providers });
  await services.auth.createMember({ username: 'alice', password: PASSWORD });
  passwordChecks = vi.spyOn(services.auth, 'authenticate');
  app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web'), now: () => clock, accessKeys });
}
beforeEach(async () => {
  clock = 1_000_000;
  await db.user.deleteMany();
});
afterEach(() => app?.close());
afterAll(async () => {
  await db.user.deleteMany();
  await db.$disconnect();
});

const login = (username: string, password: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password }, headers });
async function guess(username: string, times: number, headers?: Record<string, string>) {
  for (let i = 0; i < times; i++) expect((await login(username, 'wrong-password', headers)).statusCode).toBe(401);
}

describe('POST /api/auth/login', () => {
  it('stops after too many wrong passwords, even for the right one, until the window ends', async () => {
    await start();
    await guess('alice', TRIES_PER_USERNAME - 1);
    await guess(' ALICE ', 1); // the same username, typed another way
    clock += 60_000;
    const refused = await login('alice', PASSWORD);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBe('840');
    expect(refused.json()).toEqual({ error: 'Too many tries to sign in. Wait 14 minutes and try again.' });
    expect(passwordChecks).toHaveBeenCalledTimes(TRIES_PER_USERNAME); // a refused try costs no scrypt run

    clock += LOGIN_WINDOW_MS - 60_000 - 1;
    const last = await login('alice', PASSWORD);
    expect(last.headers['retry-after']).toBe('1');
    expect(last.json().error).toContain('Wait 1 minute and');
    clock += 1;
    expect((await login('alice', PASSWORD)).statusCode).toBe(200);
  });

  it('answers the same for a username that does not exist', async () => {
    await start();
    const answers = async (username: string) => {
      const seen = [];
      for (let i = 0; i <= TRIES_PER_USERNAME; i++) {
        const res = await login(username, 'wrong-password');
        seen.push([res.statusCode, res.body, res.headers['retry-after']]);
      }
      return seen;
    };
    const known = await answers('alice');
    expect(await answers('nobody')).toEqual(known);
    expect(known.at(-1)![0]).toBe(429);
  });

  it('clears the count after a correct sign-in, and leaves other people and signed-in sessions alone', async () => {
    await start();
    await guess('alice', TRIES_PER_USERNAME - 1);
    const signedIn = await login('alice', PASSWORD);
    expect(signedIn.statusCode).toBe(200);
    await guess('alice', TRIES_PER_USERNAME);
    expect((await login('alice', PASSWORD)).statusCode).toBe(429);

    const cookie = String(signedIn.headers['set-cookie']).split(';')[0]!;
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(200);
    await guess('sam', 1);
  });

  it('counts guesses sent at the same time', async () => {
    await start();
    const results = await Promise.all(Array.from({ length: TRIES_PER_USERNAME + 5 }, () => login('alice', 'wrong-password')));
    expect(results.filter((r) => r.statusCode === 401)).toHaveLength(TRIES_PER_USERNAME);
    expect(results.filter((r) => r.statusCode === 429)).toHaveLength(5);
  });

  it('counts per person behind Access, so one person cannot lock out another', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const issuer = 'https://example-team.cloudflareaccess.com';
    const header = async (email: string) => ({
      'cf-access-jwt-assertion': await new SignJWT({ email }).setProtectedHeader({ alg: 'RS256' }).setIssuer(issuer).setAudience('aud').setExpirationTime('1h').sign(privateKey),
    });
    await start(
      { CF_ACCESS_TEAM_DOMAIN: issuer, CF_ACCESS_AUD: 'aud', ALLOWED_EMAILS: 'alice@example.com,bob@example.com' },
      createLocalJWKSet({ keys: [await exportJWK(publicKey)] }),
    );
    await guess('alice', TRIES_PER_USERNAME, await header('bob@example.com'));
    expect((await login('alice', PASSWORD, await header('Bob@example.com'))).statusCode).toBe(429);
    expect((await login('alice', PASSWORD, await header('alice@example.com'))).statusCode).toBe(200);
  });
});

describe('LoginLimiter', () => {
  it('caps tries over all usernames, right or wrong, and so its own size', () => {
    const limiter = new LoginLimiter(() => clock);
    let allowed = 0;
    for (let i = 0; i < 10_000; i++) {
      if (limiter.tryLogin('', `name-${i}`) === 0) {
        allowed++;
        if (i % 2) limiter.succeeded('', `name-${i}`);
      }
    }
    expect(allowed).toBe(TRIES_PER_CALLER);
    expect(limiter.size).toBeLessThanOrEqual(TRIES_PER_CALLER + 1);
    expect(limiter.tryLogin('someone-else', 'name-0')).toBe(0);

    clock += LOGIN_WINDOW_MS;
    expect(limiter.tryLogin('', 'alice')).toBe(0);
    expect(limiter.size).toBe(2); // everything that ended is gone
  });
});
