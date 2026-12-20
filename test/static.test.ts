import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import type { AppServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';

const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'file:unused.db',
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});
// Static routes never touch services; API calls in these tests are rejected before reaching them.
// Only the simulation runs' startup and shutdown hooks are called.
const services = { simulation: { failInterruptedRuns: async () => {}, close: async () => {} } } as unknown as AppServices;

let app: FastifyInstance | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function builtDashboard() {
  const dir = mkdtempSync(join(tmpdir(), 'finance-web-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'index.html'), '<!doctype html><html><head><title>Dashboard build</title></head></html>');
  return dir;
}

describe('static pages', () => {
  it('serves the built dashboard at / and the developer console at /console.html', async () => {
    app = await buildApp(env, services, { webRoot: builtDashboard() });

    const home = await app.inject({ method: 'GET', url: '/' });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('Dashboard build');

    const consolePage = await app.inject({ method: 'GET', url: '/console.html' });
    expect(consolePage.statusCode).toBe(200);
    expect(consolePage.body).toContain('Data layer console');
  });

  it('marks the dashboard it sends, so the login form does not ask for a server address', async () => {
    const webRoot = builtDashboard();
    app = await buildApp(env, services, { webRoot });
    for (const url of ['/', '/index.html']) {
      const page = await app.inject({ method: 'GET', url });
      expect(page.headers['content-type']).toMatch(/text\/html/);
      expect(page.body).toContain('<meta name="finance-app-server"');
    }
    // The phone app ships the built file itself, which has to stay unmarked.
    expect(readFileSync(join(webRoot, 'index.html'), 'utf8')).not.toContain('finance-app-server');
  });

  it('explains how to build the dashboard when it has not been built', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'finance-web-'));
    dirs.push(empty);
    app = await buildApp(env, services, { webRoot: empty });

    const home = await app.inject({ method: 'GET', url: '/' });
    expect(home.statusCode).toBe(200);
    expect(home.headers['content-type']).toMatch(/text\/html/);
    expect(home.body).toContain('npm run web:build');
    expect(home.body).toContain('/console.html');
    expect((await app.inject({ method: 'GET', url: '/console.html' })).statusCode).toBe(200);
  });

  it('picks up a dashboard built after the server started', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'finance-web-'));
    dirs.push(dir);
    const webRoot = join(dir, 'web'); // does not exist yet, like dist/web before the first build
    app = await buildApp(env, services, { webRoot });
    expect((await app.inject({ method: 'GET', url: '/' })).body).toContain('npm run web:build');

    mkdirSync(join(webRoot, 'assets'), { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Late build</title>');
    writeFileSync(join(webRoot, 'assets', 'app.js'), 'console.log("hi")');

    expect((await app.inject({ method: 'GET', url: '/' })).body).toContain('Late build');
    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toContain('console.log');
    expect((await app.inject({ method: 'GET', url: '/console.html' })).statusCode).toBe(200);
  });

  it('still requires the API key for /api routes', async () => {
    app = await buildApp(env, services, { webRoot: builtDashboard() });
    expect((await app.inject({ method: 'GET', url: '/api/users' })).statusCode).toBe(401);
  });

  it('requires the API key however the /api path is encoded', async () => {
    app = await buildApp(env, services, { webRoot: builtDashboard() });
    // The router decodes %61 to "a" before matching, so this reaches GET /api/config.
    expect((await app.inject({ method: 'GET', url: '/%61pi/config' })).statusCode).toBe(401);
  });
});
