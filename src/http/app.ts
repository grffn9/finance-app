import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import type { Env } from '../config/env.js';
import { safeEqual } from '../lib/crypto.js';
import { ProviderError } from '../providers/types.js';
import { HttpError } from '../services/connectionService.js';
import type { AppServices } from '../container.js';
import { registerApiRoutes } from './routes/api.js';
import { registerWebhookRoutes } from './routes/webhooks.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export async function buildApp(env: Env, services: AppServices): Promise<FastifyInstance> {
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

  // Keep the exact bytes: both Plaid and Teller sign the raw body, and re-serializing parsed
  // JSON would break signature verification.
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

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token || !safeEqual(token, env.APP_API_KEY)) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }
  });

  app.get('/health', async () => ({ ok: true }));

  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('../../public', import.meta.url)),
    prefix: '/',
  });

  registerApiRoutes(app, env, services);
  registerWebhookRoutes(app, env, services);

  return app;
}
