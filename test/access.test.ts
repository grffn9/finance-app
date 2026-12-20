import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from 'jose';
import { METHODS, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accessSettings, loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { createAccessCheck } from '../src/http/access.js';
import { type AppOptions, buildApp } from '../src/http/app.js';
import { registerHealthRoutes } from '../src/http/routes/health.js';
import type { Providers } from '../src/providers/registry.js';

const ISSUER = 'https://example-team.cloudflareaccess.com';
const AUDIENCE = 'example-audience-tag';
const base = {
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
};
const accessVars = { CF_ACCESS_TEAM_DOMAIN: ISSUER, CF_ACCESS_AUD: AUDIENCE, ALLOWED_EMAILS: 'alice@example.com, Bob@Example.com' };
const HEADER = 'cf-access-jwt-assertion';
const keyAuth = { authorization: `Bearer ${base.APP_API_KEY}` };

const db = new PrismaClient();
const team = await generateKeyPair('RS256');
const stranger = await generateKeyPair('RS256');
const accessKeys = createLocalJWKSet({ keys: [{ ...(await exportJWK(team.publicKey)), kid: 'team-key' }] });

interface TokenOptions {
  claims?: Record<string, unknown>;
  issuer?: string | null;
  audience?: string | null;
  expiresInSeconds?: number | null;
  key?: CryptoKey | Uint8Array;
  alg?: string;
}
function token({ claims = { email: 'alice@example.com' }, issuer = ISSUER, audience = AUDIENCE, expiresInSeconds = 3600, key = team.privateKey, alg = 'RS256' }: TokenOptions = {}) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT(claims).setProtectedHeader({ alg, kid: 'team-key' }).setIssuedAt(now - 7200);
  if (issuer !== null) jwt.setIssuer(issuer);
  if (audience !== null) jwt.setAudience([audience]);
  if (expiresInSeconds !== null) jwt.setExpirationTime(now + expiresInSeconds);
  return jwt.sign(key);
}

async function build(vars: Record<string, string> = accessVars, options: AppOptions = {}): Promise<FastifyInstance> {
  const env = loadEnv({ ...base, ...vars });
  const services = createServices(env, { info() {}, warn() {}, error() {} }, { db, providers: {} as Providers });
  const app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web'), accessKeys, ...options });
  registerHealthRoutes(app, db);
  return app;
}

let app: FastifyInstance;
let port: number;
beforeAll(async () => {
  app = await build();
  app.post('/healthz', async () => 'not a health check'); // the same path with another method must not be open
  await app.listen({ host: '127.0.0.1', port: 0 });
  port = (app.server.address() as AddressInfo).port;
});
beforeEach(() => db.user.deleteMany());
afterAll(async () => {
  await app.close();
  await db.user.deleteMany();
  await db.$disconnect();
});

/** Sends the path exactly as written, over a real connection: inject() and fetch() tidy URLs first. */
const raw = (method: string, path: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d)).on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject).end();
  });

const me = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/api/auth/me', headers: { ...keyAuth, ...headers } });

describe('tokens Cloudflare Access check', () => {
  it('lets an allowed email in, whatever its case, and still asks for the app\'s own sign-in', async () => {
    for (const email of ['alice@example.com', 'ALICE@example.com', 'bob@example.com']) {
      const headers = { [HEADER]: await token({ claims: { email } }) };
      expect((await me(headers)).statusCode, email).toBe(200);
      const noLogin = await app.inject({ method: 'GET', url: '/api/auth/me', headers });
      expect(noLogin.statusCode).toBe(401);
      expect(noLogin.json()).toEqual({ error: 'Unauthorized' });
    }
  });

  it('signs a person in with their app password once Access has let them through', async () => {
    await createServices(loadEnv(base), { info() {}, warn() {}, error() {} }, { db, providers: {} as Providers })
      .auth.createMember({ username: 'alice', password: 'Alice-pass-123!' });
    const login = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/api/auth/login', headers, payload: { username: 'alice', password: 'Alice-pass-123!' } });
    expect((await login({})).statusCode).toBe(403);
    const access = { [HEADER]: await token() };
    const res = await login(access);
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { ...access, cookie } })).json().user.username).toBe('alice');
    // The app's session alone is not enough.
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(403);
  });

  const now = Math.floor(Date.now() / 1000);
  const unsigned = new UnsecuredJWT({ email: 'alice@example.com' }).setIssuer(ISSUER).setAudience(AUDIENCE).setExpirationTime(now + 3600).encode();
  const refusals: [string, () => Promise<Record<string, string>>][] = [
    ['no token', async () => ({})],
    ['an empty token', async () => ({ [HEADER]: '' })],
    ['text that is not a token', async () => ({ [HEADER]: 'not-a-token' })],
    ['only a plain email header', async () => ({ 'cf-access-authenticated-user-email': 'alice@example.com' })],
    ['the token only in the cookie', async () => ({ cookie: `CF_Authorization=${await token()}` })],
    ['another audience', async () => ({ [HEADER]: await token({ audience: 'another-app' }) })],
    ['no audience', async () => ({ [HEADER]: await token({ audience: null }) })],
    ['another issuer', async () => ({ [HEADER]: await token({ issuer: 'https://other-team.cloudflareaccess.com' }) })],
    ['no issuer', async () => ({ [HEADER]: await token({ issuer: null }) })],
    ['an expired token', async () => ({ [HEADER]: await token({ expiresInSeconds: -120 }) })],
    ['no expiry', async () => ({ [HEADER]: await token({ expiresInSeconds: null }) })],
    ['somebody else\'s key', async () => ({ [HEADER]: await token({ key: stranger.privateKey }) })],
    ['alg none', async () => ({ [HEADER]: unsigned })],
    ['another algorithm', async () => ({ [HEADER]: await token({ alg: 'HS256', key: new Uint8Array(32).fill(7) }) })],
    ['an email that is not allowed', async () => ({ [HEADER]: await token({ claims: { email: 'mallory@example.com' } }) })],
    ['no email (a service token)', async () => ({ [HEADER]: await token({ claims: { common_name: 'alice@example.com' } }) })],
    ['an email that is not text', async () => ({ [HEADER]: await token({ claims: { email: ['alice@example.com'] } }) })],
  ];
  it.each(refusals)('refuses %s, even with the API key', async (_name, headers) => {
    const res = await me(await headers());
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "You can't open this app. Ask the person who runs it to add your email." });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('accepts only RS256, even for a key that could check another algorithm', async () => {
    const other = await generateKeyPair('RS512');
    const check = createAccessCheck(accessSettings(loadEnv({ ...base, ...accessVars }))!, async () => other.publicKey);
    expect(await check(await token({ alg: 'RS512', key: other.privateKey }))).toEqual({ refused: 'ERR_JOSE_ALG_NOT_ALLOWED' });
  });

  it('refuses everyone while Cloudflare\'s keys can\'t be loaded', async () => {
    const check = createAccessCheck(accessSettings(loadEnv({ ...base, ...accessVars }))!, async () => {
      throw new TypeError('fetch failed');
    });
    expect(await check(await token())).toEqual({ refused: "could not load Cloudflare's signing keys" });
  });
});

describe('what Access covers', () => {
  it('leaves only GET and HEAD on the health routes open', async () => {
    for (const path of ['/health', '/healthz', '/healthz?x=1']) {
      expect((await raw('GET', path)).status, path).toBe(200);
      expect((await raw('HEAD', path)).status, path).toBe(200);
      for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) expect((await raw(method, path)).status, `${method} ${path}`).toBe(403);
    }
  });

  it('refuses every other path, however it is written', async () => {
    const paths = [
      '/', '/index.html', '/console.html', '/nope', '/api/users', '/api/nope', '/api/auth/login', '/api/auth/logout', '/webhooks/plaid',
      '/%61pi/users', '/%2561pi/users', '//api/users', '/API/users', '/api/../console.html', '/health/', '/health/../api/users', '/health/..%2fconsole.html',
      '/healthz/x', '/healthz;/api/users', '/nope?/health', '/console.html?x=/healthz', '/%zz', '/api/%', '/api/users/%zz/debts', `/${'a'.repeat(3000)}`,
      'http://127.0.0.1/api/users', '*',
    ];
    for (const path of paths) {
      for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) {
        const res = await raw(method, path);
        expect(res.status, `${method} ${path}`).toBe(403);
        if (method !== 'HEAD') expect(res.body).toContain("You can't open this app.");
      }
    }
  });

  it('refuses every method Node accepts', async () => {
    // CONNECT never reaches the app: Node closes it unless a listener is added.
    for (const method of METHODS.filter((m) => m !== 'CONNECT')) {
      expect((await raw(method, '/api/users')).status, method).toBe(403);
    }
  });

  it('answers as usual once Access lets the person through', async () => {
    const headers = { [HEADER]: await token() };
    expect((await raw('GET', '/', headers)).status).toBe(200);
    expect((await raw('GET', '/console.html', headers)).status).toBe(200);
    expect((await raw('GET', '/%61pi/users', headers)).status).toBe(401);
    expect((await raw('GET', '/nope', headers)).status).toBe(404);
    expect((await raw('GET', '/%zz', headers)).status).toBe(400);
  });

  it('lets no other origin in, while the app without Access still does', async () => {
    const headers = { [HEADER]: await token(), origin: 'https://elsewhere.example', 'access-control-request-method': 'GET' };
    const open = await build({});
    try {
      for (const [method, url] of [['OPTIONS', '/api/users'], ['GET', '/api/users'], ['POST', '/api/auth/logout']] as const) {
        const behind = await app.inject({ method, url, headers });
        expect(Object.keys(behind.headers).filter((h) => h.startsWith('access-control')), `${method} ${url}`).toEqual([]);
        expect((await open.inject({ method, url, headers })).headers['access-control-allow-origin']).toBe('*');
      }
      expect((await open.inject({ method: 'GET', url: '/console.html' })).statusCode).toBe(200);
    } finally {
      await open.close();
    }
  });
});

describe('logs', () => {
  it('say why a request was refused, without any token, cookie or email', async () => {
    const lines: string[] = [];
    const logged = await build({ ...accessVars, NODE_ENV: 'development' }, { logStream: { write: (line) => void lines.push(line) } });
    try {
      const jwt = await token({ audience: 'another-app', claims: { email: 'mallory@example.com' } });
      const headers = { [HEADER]: jwt, authorization: 'Bearer secret-bearer', cookie: `finance_session=secret-session; CF_Authorization=${jwt}` };
      const res = await logged.inject({ method: 'GET', url: '/api/users', headers });
      expect(res.statusCode).toBe(403);
      logged.log.info({ headers }, 'headers on their own');
      logged.log.info({ context: { headers } }, 'headers inside an object');

      const text = lines.join('');
      expect(text).toContain('ERR_JWT_CLAIM_VALIDATION_FAILED (aud)');
      expect(text.match(/"cf-access-jwt-assertion":"\[redacted\]"/g)).toHaveLength(2);
      for (const secret of [jwt, 'secret-bearer', 'secret-session', 'CF_Authorization', 'another-app', 'mallory']) {
        expect(text + res.body, secret).not.toContain(secret);
      }
    } finally {
      await logged.close();
    }
  });
});

describe('settings', () => {
  const load = (vars: Record<string, string>) => loadEnv({ ...base, ...vars });

  it('is off when nothing is set, blank values included', () => {
    expect(accessSettings(load({}))).toBeNull();
    expect(accessSettings(load({ CF_ACCESS_TEAM_DOMAIN: '', CF_ACCESS_AUD: ' ', ALLOWED_EMAILS: ' , ', APP_ENV: '' }))).toBeNull();
    expect(accessSettings(load({ APP_ENV: 'development' }))).toBeNull();
  });

  it('refuses to start with some of the values, and names the missing ones only', () => {
    const names = Object.keys(accessVars) as (keyof typeof accessVars)[];
    for (const missing of names) {
      for (const blank of [undefined, '  ']) {
        const vars = { ...accessVars, [missing]: blank } as Record<string, string>;
        expect(() => load(vars), missing).toThrow(`Cloudflare Access is missing ${missing}.`);
      }
      expect(() => load({ [missing]: accessVars[missing] })).toThrow(`Cloudflare Access is missing ${names.filter((n) => n !== missing).join(', ')}.`);
    }
    expect(() => load({ ...accessVars, ALLOWED_EMAILS: ' , ' })).toThrow('Cloudflare Access is missing ALLOWED_EMAILS.');
  });

  it('refuses to start with none of them when APP_ENV=production', () => {
    for (const APP_ENV of ['production', ' Production ']) {
      expect(() => load({ APP_ENV })).toThrow('Cloudflare Access is missing CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD, ALLOWED_EMAILS.');
    }
    expect(accessSettings(load({ ...accessVars, APP_ENV: 'production' }))).not.toBeNull();
  });

  it('takes the team domain as a name, a host or an address, and refuses anything else', () => {
    for (const domain of ['example-team', 'example-team.cloudflareaccess.com', ISSUER, `${ISSUER}/`]) {
      expect(accessSettings(load({ ...accessVars, CF_ACCESS_TEAM_DOMAIN: domain }))?.issuer, domain).toBe(ISSUER);
    }
    for (const domain of ['http://example-team.cloudflareaccess.com', `${ISSUER}/path`, 'two words']) {
      expect(() => load({ ...accessVars, CF_ACCESS_TEAM_DOMAIN: domain }), domain).toThrow(/CF_ACCESS_TEAM_DOMAIN: must look like/);
    }
  });
});
