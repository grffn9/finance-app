import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';
import { hashPassword, verifyPassword } from '../src/lib/password.js';
import type { Providers } from '../src/providers/registry.js';
import { hashToken, SESSION_DAYS } from '../src/services/authService.js';

const db = new PrismaClient();
const apiKey = 'k'.repeat(32);
const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: apiKey,
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});
const silent = { info() {}, warn() {}, error() {} };
const keyAuth = { authorization: `Bearer ${apiKey}` };

let app: FastifyInstance;
let services: ReturnType<typeof createServices>;

beforeEach(async () => {
  await db.user.deleteMany(); // sessions go with them
  services = createServices(env, silent, { providers: {} as Providers });
  app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web') });
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});
afterAll(async () => {
  await db.user.deleteMany();
  await db.$disconnect();
});

const login = (username: string, password: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
/** The cookie header a browser would send back after this response. */
const cookieFrom = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

async function addAdmin(username = 'admin', password = 'Admin-pass-123!') {
  return services.auth.createMember({ username, password, isAdmin: true });
}

describe('password hashing', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(hash).toMatch(/^scrypt\$\d+\$\d+\$\d+\$[\w-]+\$[\w-]+$/);
    expect(hash).not.toContain('correct horse');
    expect(await verifyPassword('correct horse battery staple', hash)).toBe(true);
    expect(await verifyPassword('correct horse battery stapl', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('salts every hash, so equal passwords do not produce equal hashes', async () => {
    expect(await hashPassword('same-password')).not.toBe(await hashPassword('same-password'));
  });

  it('rejects stored values that are not scrypt hashes instead of throwing', async () => {
    for (const bad of ['', 'plaintext', 'scrypt$x$y$z$a$b', 'scrypt$16384$8$1$$', 'bcrypt$1$2$3$4$5']) {
      expect(await verifyPassword('anything', bad)).toBe(false);
    }
  });
});

describe('login and sessions', () => {
  it('allows a remote bearer client to preflight API requests without cookie credentials', async () => {
    const preflight = await app.inject({ method: 'OPTIONS', url: '/api/auth/login', headers: {
      origin: 'http://localhost:5173',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    } });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('*');
    expect(preflight.headers['access-control-allow-headers']).toContain('Authorization');
    expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();

    const loginResponse = await login('missing', 'wrong');
    expect(loginResponse.headers['access-control-allow-origin']).toBe('*');
  });
  it('logs in, sets an HTTP-only cookie, and the cookie then identifies the user', async () => {
    await addAdmin();
    const res = await login('Admin', 'Admin-pass-123!'); // usernames are not case sensitive
    expect(res.statusCode).toBe(200);
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Path=\//);
    const body = res.json();
    expect(body.user).toMatchObject({ username: 'admin', isAdmin: true });
    expect(JSON.stringify(body)).not.toMatch(/passwordHash|scrypt/);

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieFrom(res) } });
    expect(me.statusCode).toBe(200);
    expect(me.json().user).toMatchObject({ username: 'admin', displayName: 'admin', isAdmin: true });
  });

  it.each([
    ['https://money.example', true],
    ['HTTPS://money.example/', true],
    ['http://localhost:3000', false],
    ['', false],
  ])('with PUBLIC_BASE_URL "%s", marks the session cookie Secure: %s', async (PUBLIC_BASE_URL, secure) => {
    await addAdmin();
    const own = await buildApp(
      loadEnv({ NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL, APP_API_KEY: apiKey, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), PUBLIC_BASE_URL }),
      services,
      { webRoot: join(tmpdir(), 'finance-app-no-web') },
    );
    try {
      const res = await own.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'Admin-pass-123!' } });
      expect(res.statusCode).toBe(200);
      expect(/; Secure(;|$)/.test(String(res.headers['set-cookie']))).toBe(secure);
    } finally {
      await own.close();
    }
  });

  it('also accepts the session token as a bearer token, for the mobile app', async () => {
    await addAdmin();
    const { token } = (await login('admin', 'Admin-pass-123!')).json();
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.username).toBe('admin');
  });

  it('stores only a hash of the token, with an expiry', async () => {
    const admin = await addAdmin();
    const { token } = (await login('admin', 'Admin-pass-123!')).json();
    const rows = await db.session.findMany({ where: { userId: admin.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).toBe(hashToken(token));
    expect(rows[0]!.tokenHash).not.toBe(token);
    const days = (rows[0]!.expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(SESSION_DAYS - 1);
    expect(days).toBeLessThanOrEqual(SESSION_DAYS);
  });

  it('gives each login its own session, so signing out on one device leaves the other signed in', async () => {
    await addAdmin();
    const a = await login('admin', 'Admin-pass-123!');
    const b = await login('admin', 'Admin-pass-123!');
    expect(await db.session.count()).toBe(2);

    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: cookieFrom(a) } });
    expect(out.statusCode).toBe(204);
    expect(String(out.headers['set-cookie'])).toMatch(/Max-Age=0/);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieFrom(a) } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieFrom(b) } })).statusCode).toBe(200);
  });

  it('rejects a wrong password, an unknown user and a user with no login the same way', async () => {
    await addAdmin();
    await db.user.create({ data: { displayName: 'Alex' } }); // added with `npm run user:create -- "Alex"`
    for (const [u, p] of [['admin', 'wrong-password'], ['nobody', 'Admin-pass-123!'], ['alex', 'anything-at-all']] as const) {
      const res = await login(u, p);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'Incorrect username or password' });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(await db.session.count()).toBe(0);
  });

  it('stops accepting a session once it has expired', async () => {
    const admin = await addAdmin();
    const res = await login('admin', 'Admin-pass-123!');
    await db.session.updateMany({ where: { userId: admin.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieFrom(res) } })).statusCode).toBe(401);
    expect(await db.session.count()).toBe(0);
  });

  it('drops a user\'s sessions when the user is deleted', async () => {
    const admin = await addAdmin();
    const res = await login('admin', 'Admin-pass-123!');
    await db.user.delete({ where: { id: admin.id } });
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieFrom(res) } })).statusCode).toBe(401);
  });

  it('ignores a garbage cookie', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: 'finance_session=%E0%A4%A; other=1' } });
    expect(res.statusCode).toBe(401);
  });
});

describe('who can reach what', () => {
  it('rejects /api requests with no credentials, a wrong key or a made-up session', async () => {
    for (const headers of [{}, { authorization: 'Bearer nope' }, { cookie: 'finance_session=made-up' }]) {
      for (const url of ['/api/users', '/api/config', '/api/members', '/api/auth/me', '/api/simulation']) {
        expect((await app.inject({ method: 'GET', url, headers })).statusCode, `${url} ${JSON.stringify(headers)}`).toBe(401);
      }
      expect((await app.inject({ method: 'POST', url: '/api/members', headers, payload: { username: 'x', password: 'password123' } })).statusCode).toBe(401);
    }
  });

  it('still accepts APP_API_KEY on the CLI and console routes', async () => {
    const alex = await db.user.create({ data: { displayName: 'Alex' } });
    const users = await app.inject({ method: 'GET', url: '/api/users', headers: keyAuth });
    expect(users.statusCode).toBe(200);
    expect(users.json().map((u: { id: string }) => u.id)).toEqual([alex.id]);
    expect((await app.inject({ method: 'GET', url: `/api/users/${alex.id}/debts`, headers: keyAuth })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: keyAuth })).json()).toEqual({ user: null, apiKey: true });
  });

  it('lets a signed-in member use the user API with their cookie', async () => {
    await addAdmin();
    const res = await login('admin', 'Admin-pass-123!');
    const users = await app.inject({ method: 'GET', url: '/api/users', headers: { cookie: cookieFrom(res) } });
    expect(users.statusCode).toBe(200);
  });

  it('never sends a password hash from /api/users', async () => {
    await addAdmin();
    const res = await app.inject({ method: 'GET', url: '/api/users', headers: keyAuth });
    expect(res.json()[0]).toMatchObject({ username: 'admin', isAdmin: true });
    expect(res.body).not.toMatch(/passwordHash|scrypt/);
  });

  it('leaves health, static pages and webhooks reachable without a login', async () => {
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/console.html' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/' })).statusCode).toBe(200);
    // Plaid's webhook has its own signature check; without a valid one it says so rather than "Unauthorized".
    const hook = await app.inject({ method: 'POST', url: '/webhooks/plaid', payload: { webhook_type: 'ITEM' } });
    expect(hook.statusCode).toBe(401);
    expect(hook.json()).toEqual({ error: 'Invalid signature' });
  });
});

describe('household members', () => {
  it('lets an admin add a member, who can then log in but is not an admin', async () => {
    await addAdmin();
    const admin = await login('admin', 'Admin-pass-123!');
    const created = await app.inject({
      method: 'POST', url: '/api/members', headers: { cookie: cookieFrom(admin) },
      payload: { username: 'Jamie', password: 'Jamie-pass-123!', displayName: 'Jamie' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ username: 'jamie', displayName: 'Jamie', isAdmin: false });
    expect(created.body).not.toMatch(/passwordHash|scrypt/);

    const jamie = await login('jamie', 'Jamie-pass-123!');
    expect(jamie.statusCode).toBe(200);
    expect(jamie.json().user.isAdmin).toBe(false);

    const list = await app.inject({ method: 'GET', url: '/api/members', headers: { cookie: cookieFrom(admin) } });
    expect(list.json().map((m: { username: string }) => m.username)).toEqual(['admin', 'jamie']);
    expect(list.body).not.toMatch(/passwordHash|scrypt/);
  });

  it('refuses a member who is not an admin', async () => {
    await addAdmin();
    await services.auth.createMember({ username: 'casey', password: 'Casey-pass-123!' });
    const casey = await login('casey', 'Casey-pass-123!');
    const headers = { cookie: cookieFrom(casey) };
    expect((await app.inject({ method: 'GET', url: '/api/members', headers })).statusCode).toBe(403);
    const attempt = await app.inject({ method: 'POST', url: '/api/members', headers, payload: { username: 'sneaky', password: 'Sneaky-pass-123!', isAdmin: true } });
    expect(attempt.statusCode).toBe(403);
    expect(await db.user.count({ where: { username: 'sneaky' } })).toBe(0);
  });

  it('lets APP_API_KEY manage members too (CLI and scripts)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/members', headers: keyAuth, payload: { username: 'sam', password: 'Sam-pass-1234' } });
    expect(res.statusCode).toBe(201);
    expect((await app.inject({ method: 'GET', url: '/api/members', headers: keyAuth })).json()).toHaveLength(1);
  });

  it('rejects a taken username and invalid input', async () => {
    await addAdmin();
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/members', headers: keyAuth, payload });
    expect((await post({ username: 'ADMIN', password: 'Another-pass-123' })).statusCode).toBe(409);
    expect((await post({ username: 'ok-name', password: 'short' })).statusCode).toBe(400);
    expect((await post({ username: 'has space', password: 'Long-enough-pass' })).statusCode).toBe(400);
    expect((await post({ username: 'x', password: 'Long-enough-pass' })).statusCode).toBe(400);
    expect(await db.user.count()).toBe(1);
  });
});

describe('first admin from the environment', () => {
  const source = { ADMIN_USERNAME: 'Boss', ADMIN_PASSWORD: 'Boss-pass-1234' };

  it('creates the admin once; restarting does not duplicate it or reset its password', async () => {
    expect(await services.auth.ensureBootstrapAdmin(source)).toBe('created');
    expect(await services.auth.ensureBootstrapAdmin({ ...source, ADMIN_PASSWORD: 'Different-pass-1' })).toBe('exists');
    expect(await db.user.count()).toBe(1);
    expect((await login('boss', 'Boss-pass-1234')).statusCode).toBe(200);
    expect((await login('boss', 'Different-pass-1')).statusCode).toBe(401);
    expect(await db.user.findFirst({ where: { username: 'boss' } })).toMatchObject({ isAdmin: true });
  });

  it('does nothing when neither variable is set and refuses half a pair', async () => {
    expect(await services.auth.ensureBootstrapAdmin({})).toBe('skipped');
    await expect(services.auth.ensureBootstrapAdmin({ ADMIN_USERNAME: 'boss' })).rejects.toThrow(/both/i);
    await expect(services.auth.ensureBootstrapAdmin({ ADMIN_USERNAME: 'boss', ADMIN_PASSWORD: 'short' })).rejects.toThrow(/8 characters/);
    expect(await db.user.count()).toBe(0);
  });
});
