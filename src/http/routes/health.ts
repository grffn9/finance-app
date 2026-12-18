import type { FastifyInstance } from 'fastify';
import type { Db } from '../../db.js';

/**
 * Registers the unauthenticated readiness endpoint used by container healthchecks.
 * Registered from `src/server.ts` so `src/http/app.ts` remains unchanged.
 */
export function registerHealthRoutes(app: FastifyInstance, db: Db): void {
  app.get('/healthz', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      await db.$queryRaw`SELECT 1`;
      return { ok: true, db: 'ok' };
    } catch (err) {
      req.log.error({ err }, 'healthcheck database probe failed');
      return reply.status(503).send({ ok: false, db: 'error' });
    }
  });
}
