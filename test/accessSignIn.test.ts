import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';
import type { Providers } from '../src/providers/registry.js';

const ISSUER = 'https://example-team.cloudflareaccess.com';
const AUDIENCE = 'example-audience-tag';
const base = {
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  CF_ACCESS_TEAM_DOMAIN: ISSUER,
  CF_ACCESS_AUD: AUDIENCE,
  ALLOWED_EMAILS: 'alex@example.com, sam.lee+apps@example.com',
};
const env = loadEnv({ ...base, SIGN_IN_WITH_ACCESS: 'true' });
const silent = { info() {}, warn() {}, error() {} };

const db = new PrismaClient();
const team = await generateKeyPair('RS256');
const accessKeys = createLocalJWKSet({ keys: [{ ...(await exportJWK(team.publicKey)), kid: 'team-key' }] });
const as = async (email: string) => ({
  'cf-access-jwt-assertion': await new SignJWT({ email }).setProtectedHeader({ alg: 'RS256', kid: 'team-key' })
    .setIssuer(ISSUER).setAudience(AUDIENCE).setExpirationTime('1h').sign(team.privateKey),
});
const fromApp = { 'x-requested-with': 'XMLHttpRequest' };
const apiKey = { authorization: `Bearer ${base.APP_API_KEY}` };

const webRoot = mkdtempSync(join(tmpdir(), 'finance-web-'));
writeFileSync(join(webRoot, 'index.html'), '<html><head></head></html>');
const services = createServices(env, silent, { db, providers: {} as Providers });
let app: FastifyInstance;
let alex: Record<string, string>;
let sam: Record<string, string>;
beforeAll(async () => {
  app = await buildApp(env, services, { webRoot, accessKeys });
  [alex, sam] = [await as('Alex@Example.com'), await as('sam.lee+apps@example.com')];
});
beforeEach(() => db.user.deleteMany());
afterAll(async () => {
  await app.close();
  await db.user.deleteMany();
  await db.$disconnect();
  rmSync(webRoot, { recursive: true, force: true });
});

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const call = (method: Method, url: string, headers: Record<string, string>, payload?: object) => app.inject({ method, url, headers, payload });
const me = async (headers: Record<string, string>) => (await call('GET', '/api/auth/me', headers)).json().user;
const loan = { name: 'Car loan', type: 'loan', balanceCents: 500_000 };

describe('signing in with Cloudflare Access', () => {
  it('gives each email its own profile on the first visit and the same one after that', async () => {
    const first = await me(alex);
    expect(first).toEqual({ id: expect.any(String), displayName: 'alex', username: null, isAdmin: false });
    expect((await me(await as('alex@example.com'))).id).toBe(first.id);
    const second = await me(sam);
    expect(second.displayName).toBe('sam.lee');
    expect(second.id).not.toBe(first.id);
    expect(await db.user.count()).toBe(2);
  });

  it('creates one profile when a first visit sends several requests at once', async () => {
    const people = await Promise.all(Array.from({ length: 8 }, () => me(alex)));
    expect(new Set(people.map((p) => p.id)).size).toBe(1);
    expect(await db.user.count()).toBe(1);
  });

  it('lets nobody in without a valid token or with an email that is not allowed, and creates nothing for them', async () => {
    const refused: Record<string, string>[] = [{}, { 'cf-access-authenticated-user-email': 'alex@example.com' }, await as('mallory@example.com')];
    for (const headers of refused) {
      expect((await call('GET', '/api/auth/me', headers)).statusCode).toBe(403);
    }
    expect(await db.user.count()).toBe(0);
  });

  it('goes by the email even when another person\'s session is still in the browser', async () => {
    const other = await services.auth.createMember({ username: 'other', password: 'Other-pass-123!' });
    const { token } = await services.auth.createSession(other.id);
    expect((await me({ ...alex, cookie: `finance_session=${token}` })).displayName).toBe('alex');
    expect((await call('GET', '/api/auth/me', { ...alex, authorization: `Bearer ${token}` })).statusCode).toBe(401);
  });

  it('keeps people apart: no records, no names, until something is shared', async () => {
    const [a, b] = [await me(alex), await me(sam)];
    const added = await call('POST', `/api/users/${a.id}/manual-debts`, { ...alex, ...fromApp }, loan);
    expect(added.statusCode).toBe(201);

    const names = async () => (await call('GET', '/api/users', sam)).json().map((u: { id: string }) => u.id);
    expect(await names()).toEqual([b.id]);
    expect((await call('GET', '/api/debts', sam)).json().debts).toEqual([]);
    expect((await call('GET', '/api/debts', alex)).json().debts).toHaveLength(1);
    expect((await call('POST', `/api/users/${a.id}/manual-debts`, { ...sam, ...fromApp }, loan)).statusCode).toBe(403);

    const account = await db.account.findFirstOrThrow();
    expect((await call('PATCH', `/api/accounts/${account.id}/sharing`, { ...alex, ...fromApp }, { isShared: true })).statusCode).toBe(200);
    expect(await names()).toEqual([a.id, b.id]);
    expect((await call('GET', '/api/debts', sam)).json().debts).toHaveLength(1);
    // Nobody's email is ever sent to someone else.
    expect((await call('GET', '/api/users', sam)).body).not.toContain('@');
    // A script with the API key still sees everyone.
    expect((await call('GET', '/api/users', { ...alex, ...apiKey })).json()).toHaveLength(2);
  });

  it('refuses a change that another website made the browser send', async () => {
    const a = await me(alex);
    expect((await call('POST', `/api/users/${a.id}/manual-debts`, alex, loan)).statusCode).toBe(403);
    expect((await call('DELETE', '/api/accounts/any', alex)).statusCode).toBe(403);
    expect(await db.account.count()).toBe(0);
    // Scripts send the API key, which no other website has.
    expect((await call('POST', `/api/users/${a.id}/manual-debts`, { ...alex, ...apiKey }, loan)).statusCode).toBe(201);
  });

  it('has no password login and adds nobody by hand', async () => {
    await services.auth.createMember({ username: 'boss', password: 'Boss-pass-1234', isAdmin: true });
    expect((await call('POST', '/api/auth/login', { ...alex, ...fromApp }, { username: 'boss', password: 'Boss-pass-1234' })).statusCode).toBe(403);
    expect((await call('POST', '/api/members', { ...alex, ...fromApp }, { username: 'new', password: 'New-pass-12345' })).statusCode).toBe(403);
    expect((await call('POST', '/api/members', { ...alex, ...apiKey }, { username: 'new', password: 'New-pass-12345' })).statusCode).toBe(403);
  });

  it('tells the page how people sign in', async () => {
    expect((await call('GET', '/', alex)).body).toContain('<meta name="finance-app-server" content="cloudflare-access">');
  });
});

describe('SIGN_IN_WITH_ACCESS', () => {
  it('is off unless set, needs the Access settings, and refuses anything but true or false', () => {
    expect(loadEnv(base).SIGN_IN_WITH_ACCESS).toBe(false);
    expect(loadEnv({ ...base, SIGN_IN_WITH_ACCESS: '' }).SIGN_IN_WITH_ACCESS).toBe(false);
    expect(() => loadEnv({ ...base, SIGN_IN_WITH_ACCESS: 'yes' })).toThrow(/true or false/);
    expect(() => loadEnv({ ...base, SIGN_IN_WITH_ACCESS: 'true', CF_ACCESS_TEAM_DOMAIN: '', CF_ACCESS_AUD: '', ALLOWED_EMAILS: '' })).toThrow(/SIGN_IN_WITH_ACCESS=true needs/);
  });
});

describe('npm run user:email', () => {
  const run = (...args: string[]) => {
    try {
      const out = execFileSync(process.execPath, ['--import', 'tsx', 'src/jobs/userEmail.ts', ...args], { env: process.env, encoding: 'utf8', stdio: 'pipe' });
      return { ok: true, text: out };
    } catch (err) {
      return { ok: false, text: (err as { stderr: string }).stderr };
    }
  };

  it('opens the profile someone already has, with its records, instead of a new one', async () => {
    const old = await services.auth.createMember({ username: 'alex', password: 'Alex-pass-123!', displayName: 'Alex' });
    await services.debts.addManualDebt(old.id, { name: 'Car loan', type: 'loan', balanceCents: 500_000 });
    expect(run().ok).toBe(false);
    expect(run('--email', 'nonsense').ok).toBe(false);
    const done = run('--email', 'Alex@Example.com');
    expect(done.ok, done.text).toBe(true);
    expect((await me(alex)).id).toBe(old.id);
    expect((await call('GET', '/api/debts', alex)).json().debts).toHaveLength(1);

    const second = await me(sam);
    const taken = run('--person', second.id, '--email', 'alex@example.com');
    expect(taken.ok).toBe(false);
    expect(taken.text).toMatch(/already opens the profile of "Alex"/);
  }, 30_000);
});
