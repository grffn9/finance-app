import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { JWTVerifyGetKey } from 'jose';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { accessSettings, type Env } from '../config/env.js';
import { ProviderError } from '../providers/types.js';
import { HttpError } from '../services/connectionService.js';
import type { AppServices } from '../container.js';
import { ACCESS_HEADER, createAccessCheck } from './access.js';
import { LoginLimiter } from './loginLimiter.js';
import { registerApiRoutes } from './routes/api.js';
import { authenticateRequest, isPublicApiRoute, mayBeForged, registerAuthRoutes } from './routes/auth.js';
import { registerWebhookRoutes } from './routes/webhooks.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
    /** The email Cloudflare Access verified, when the app runs behind it. */
    accessEmail?: string;
  }
}

export interface AppOptions {
  /** Built dashboard (`npm run web:build` output). Served at `/` when it contains index.html. */
  webRoot?: string;
  /** Developer console and other hand-written pages. */
  publicRoot?: string;
  /** Replaces Cloudflare's published Access keys (tests sign with their own). */
  accessKeys?: JWTVerifyGetKey;
  /** The login limiter's clock (tests move it). */
  now?: () => number;
  /** Where log lines go instead of stdout (tests read them). */
  logStream?: { write(line: string): void };
}

/** The only routes open without Cloudflare Access: container and uptime checks. */
const HEALTH_ROUTES = new Set(['/healthz', '/health']);
const isHealthCheck = (req: FastifyRequest) =>
  (req.method === 'GET' || req.method === 'HEAD') && HEALTH_ROUTES.has(req.routeOptions.url ?? '');

// Belt and braces: tokens should never be logged, but if one ends up in a log line, scrub it. The cookie
// header holds both the app's session and Cloudflare's CF_Authorization.
const SECRET_HEADERS = ['authorization', 'cookie', 'set-cookie', ACCESS_HEADER];
const redactPaths = [
  ...['headers', '*.headers'].flatMap((at) => SECRET_HEADERS.map((name) => `${at}["${name}"]`)),
  '*.accessToken', '*.publicToken', '*.access_token', '*.public_token',
];

const defaultWebRoot = fileURLToPath(new URL('../../dist/web', import.meta.url));
const defaultPublicRoot = fileURLToPath(new URL('../../public', import.meta.url));

/**
 * Tells the dashboard that this server sent it, so there is no Server URL to ask for, and how people sign in
 * (web/src/server.ts reads it). The phone app's copy doesn't have it.
 */
const servedMark = (env: Env) => `<meta name="finance-app-server" content="${env.SIGN_IN_WITH_ACCESS ? 'cloudflare-access' : 'password'}">`;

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

export async function buildApp(env: Env, services: AppServices, options: AppOptions = {}): Promise<FastifyInstance> {
  const webRoot = options.webRoot ?? defaultWebRoot;
  const publicRoot = options.publicRoot ?? defaultPublicRoot;

  const access = accessSettings(env);
  const checkAccess = access && createAccessCheck(access, options.accessKeys);
  /** Answers 403 and returns true unless the request carries a valid Access token for an allowed email. */
  async function refusedByAccess(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (!checkAccess) return false;
    const result = await checkAccess(req.headers[ACCESS_HEADER]);
    if ('email' in result) {
      req.accessEmail = result.email;
      return false;
    }
    req.log.warn({ reason: result.refused }, 'refused by the Cloudflare Access check');
    const error = "You can't open this app. Ask the person who runs it to add your email.";
    reply.status(403).header('Cache-Control', 'no-store');
    if (req.routeOptions.url?.startsWith('/api/')) reply.send({ error });
    else reply.type('text/plain; charset=utf-8').send(error);
    return true;
  }

  const app = Fastify({
    logger: {
      level: env.NODE_ENV === 'test' ? 'silent' : 'info',
      redact: { paths: redactPaths, censor: '[redacted]' },
      ...(options.logStream ? { stream: options.logStream } : {}),
    },
    bodyLimit: 2 * 1024 * 1024,
    // Fastify answers a URL it can't decode (/%zz) without running any hook, so the Access check is repeated here.
    ...(checkAccess && {
      frameworkErrors: async (err: { statusCode?: number }, req: FastifyRequest, reply: FastifyReply) => {
        if (!(await refusedByAccess(req, reply))) reply.status(err.statusCode ?? 400).send({ error: 'Bad request' });
      },
    }),
  });

  // Cloudflare Access comes before everything else, for every method and path. The matched route decides
  // what is open, not the raw URL. The app's own sign-in below still applies after it.
  if (checkAccess) {
    app.addHook('onRequest', async (req, reply) => {
      if (!isHealthCheck(req) && (await refusedByAccess(req, reply))) return reply;
    });
  }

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
  // preflight; credentials are deliberately not allowed across origins. That app can't get
  // through Cloudflare Access, so behind it no other origin is let in.
  if (!checkAccess) {
    app.addHook('onRequest', async (req, reply) => {
      if (req.url.startsWith('/api/')) reply.header('Access-Control-Allow-Origin', '*');
    });
    app.options('/api/*', async (_req, reply) => reply
      .header('Access-Control-Allow-Origin', '*')
      .header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
      .header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      .status(204).send());
  }

  // Every /api/* route needs the APP_API_KEY or a signed-in session, except login and logout. Webhooks,
  // /health and the static pages are outside /api and stay open.
  app.addHook('onRequest', async (req, reply) => {
    // Check the matched route, not the raw URL: the router decodes "/%61pi/…" to "/api/…" before matching.
    const route = req.routeOptions.url ?? req.url;
    if (req.method === 'OPTIONS' || !route.startsWith('/api/') || isPublicApiRoute(route)) return;
    const principal = await authenticateRequest(req, env, services);
    if (!principal) return reply.status(401).send({ error: 'Unauthorized' });
    if (mayBeForged(req, env, principal)) return reply.status(403).send({ error: 'This request did not come from the app. Reload the page and try again.' });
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
  const sendDashboard = async (_req: FastifyRequest, reply: FastifyReply) => {
    reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache');
    try {
      const page = await readFile(join(webRoot, 'index.html'), 'utf8');
      return reply.send(page.replace('</head>', `${servedMark(env)}</head>`));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return reply.send(notBuiltPage);
    }
  };
  app.get('/', sendDashboard);
  app.get('/index.html', sendDashboard);

  // Databases from before per-record ownership: give old accounts and transactions their owner.
  // (Optional call: some tests build the app around a partial set of services.)
  app.addHook('onReady', async () => {
    await services.records?.backfillOwnership();
  });

  registerAuthRoutes(app, env, services, new LoginLimiter(options.now));
  registerApiRoutes(app, env, services);
  registerWebhookRoutes(app, services);

  return app;
}
