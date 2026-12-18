import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import type { Env } from '../config/env.js';
import { ProviderError } from '../providers/types.js';
import { HttpError } from '../services/connectionService.js';
import type { AppServices } from '../container.js';
import { registerApiRoutes } from './routes/api.js';
import { authenticateRequest, isPublicApiRoute, registerAuthRoutes } from './routes/auth.js';
import { registerWebhookRoutes } from './routes/webhooks.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export interface StaticOptions {
  /** Built dashboard (`npm run web:build` output). Served at `/` when it contains index.html. */
  webRoot?: string;
  /** Developer console and other hand-written pages. */
  publicRoot?: string;
}

const defaultWebRoot = fileURLToPath(new URL('../../dist/web', import.meta.url));
const defaultPublicRoot = fileURLToPath(new URL('../../public', import.meta.url));

const notBuiltPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dashboard not built</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 16px}code{background:#8882;padding:2px 5px;border-radius:4px}</style>
</head><body>
<h1>The dashboard hasn't been built yet</h1>
<p>Run <code>npm run web:build</code> and reload this page, or run <code>npm run web:dev</code> and open
<a href="http://localhost:5173">localhost:5173</a> while developing.</p>
<p>The developer console is at <a href="/console.html">/console.html</a>.</p>
</body></html>`;

export async function buildApp(env: Env, services: AppServices, staticOptions: StaticOptions = {}): Promise<FastifyInstance> {
  const webRoot = staticOptions.webRoot ?? defaultWebRoot;
  const publicRoot = staticOptions.publicRoot ?? defaultPublicRoot;

  const app = Fastify({
    logger: {
      level: env.NODE_ENV === 'test' ? 'silent' : 'info',
      // Belt and braces: tokens should never be logged, but if one ends up in a body, scrub it.
      redact: {
        paths: ['req.headers.authorization', '*.accessToken', '*.publicToken', '*.access_token', '*.public_token'],
        censor: '[redacted]',
      },
    },
    bodyLimit: 2 * 1024 * 1024,
  });

  // Keep the exact bytes: Plaid signs a hash of the raw body, and re-serializing parsed
  // JSON would break webhook verification.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req: FastifyRequest, body: string, done) => {
    req.rawBody = body;
    try {
      done(null, body.length ? JSON.parse(body) : {});
    } catch (err) {
      (err as { statusCode?: number }).statusCode = 400;
      done(err as Error, undefined);
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.statusCode).send({ error: err.message });
    if (err instanceof ZodError) return reply.status(400).send({ error: 'Invalid request', issues: err.issues });
    if (err instanceof ProviderError) {
      req.log.warn({ code: err.code, kind: err.kind }, 'provider error');
      return reply.status(502).send({ error: err.message, provider: err.provider, code: err.code, kind: err.kind });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: (err as Error).message });
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: 'Internal error' });
  });

  // A Capacitor bundle runs on its own origin. Its bearer-token requests need a CORS
  // preflight; credentials are deliberately not allowed across origins.
  app.addHook('onRequest', async (req, reply) => {
    if (req.url.startsWith('/api/')) reply.header('Access-Control-Allow-Origin', '*');
  });
  app.options('/api/*', async (_req, reply) => reply
    .header('Access-Control-Allow-Origin', '*')
    .header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    .header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    .status(204).send());

  // Every /api/* route needs the APP_API_KEY or a signed-in session, except login and logout. Webhooks,
  // /health and the static pages are outside /api and stay open.
  app.addHook('onRequest', async (req, reply) => {
    // Check the matched route, not the raw URL: the router decodes "/%61pi/…" to "/api/…" before matching.
    const route = req.routeOptions.url ?? req.url;
    if (req.method === 'OPTIONS' || !route.startsWith('/api/') || isPublicApiRoute(route)) return;
    const principal = await authenticateRequest(req, env, services);
    if (!principal) return reply.status(401).send({ error: 'Unauthorized' });
    req.principal = principal;
  });

  app.get('/health', async () => ({ ok: true }));

  // Files are looked up per request, so a dashboard built after startup is served without a
  // restart. The built dashboard wins over public/ for any path both contain. webRoot may not
  // exist until the first build, hence suppressWarning.
  await app.register(fastifyStatic, {
    root: [webRoot, publicRoot],
    prefix: '/',
    index: false,
    suppressWarning: true,
  });
  app.get('/', async (_req, reply) =>
    existsSync(join(webRoot, 'index.html'))
      ? reply.sendFile('index.html', webRoot)
      : reply.type('text/html; charset=utf-8').send(notBuiltPage),
  );

  // Databases from before per-record ownership: give old accounts and transactions their owner.
  // (Optional call: some tests build the app around a partial set of services.)
  app.addHook('onReady', async () => {
    await services.records?.backfillOwnership();
  });

  registerAuthRoutes(app, env, services);
  registerApiRoutes(app, env, services);
  registerWebhookRoutes(app, services);

  return app;
}
