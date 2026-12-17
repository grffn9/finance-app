import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import type { AppServices } from '../src/container.js';
import type { Db } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import { registerHealthRoutes } from '../src/http/routes/health.js';

const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'file:unused.db',
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});

const baseServices = {
  simulation: { failInterruptedRuns: async () => {}, close: async () => {} },
} as unknown as AppServices;

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('GET /healthz', () => {
  it('returns 200 without credentials when the database responds', async () => {
    app = await buildApp(env, baseServices);
    const db = { $queryRaw: async () => [{ 1: 1 }] } as unknown as Db;
    registerHealthRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({ ok: true, db: 'ok' });
  });

  it('returns 503 when the database probe fails', async () => {
    app = await buildApp(env, baseServices);
    const db = {
      $queryRaw: async () => {
        throw new Error('database unavailable');
      },
    } as unknown as Db;
    registerHealthRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({ ok: false, db: 'error' });
  });
});
