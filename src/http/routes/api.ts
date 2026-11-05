import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { plaidEnabled, tellerEnabled } from '../../config/env.js';
import type { AppServices } from '../../container.js';
import { providerForInstitution } from '../../providers/registry.js';
import { HttpError } from '../../services/connectionService.js';

const id = z.string().min(1).max(64);
const userBody = z.object({ userId: id });

export function registerApiRoutes(app: FastifyInstance, env: Env, s: AppServices) {
  app.get('/api/config', async () => ({
    plaid: plaidEnabled(env) ? { environment: env.PLAID_ENV } : null,
    teller: tellerEnabled(env) ? { environment: env.TELLER_ENV } : null,
  }));

  app.get('/api/users', async () => s.db.user.findMany({ orderBy: { createdAt: 'asc' } }));

  app.get('/api/institutions/route', async (req) => {
    const { name } = z.object({ name: z.string().min(1) }).parse(req.query);
    return { provider: providerForInstitution(name) };
  });

  // ─── Linking ────────────────────────────────────────────────────────────────

  app.post('/api/link/plaid/token', async (req) => {
    const body = userBody.extend({ connectionId: id.optional() }).parse(req.body);
    return { linkToken: await s.connections.plaidLinkToken(body.userId, body.connectionId) };
  });

  app.post('/api/link/plaid/exchange', async (req) => {
    const body = userBody.extend({ publicToken: z.string().min(1) }).parse(req.body);
    return s.connections.plaidExchange(body.userId, body.publicToken);
  });

  app.post('/api/link/teller/session', async (req) => {
    const body = userBody.extend({ connectionId: id.optional() }).parse(req.body);
    return s.connections.tellerSession(body.userId, body.connectionId);
  });

  app.post('/api/link/teller/enroll', async (req) => {
    const body = userBody
      .extend({
        nonce: z.string().min(1),
        accessToken: z.string().min(1),
        tellerUserId: z.string().min(1),
        enrollmentId: z.string().min(1),
        institutionName: z.string().min(1).max(200),
        signatures: z.array(z.string()).optional(),
      })
      .parse(req.body);
    return s.connections.tellerEnroll(body);
  });

  // ─── Connections ────────────────────────────────────────────────────────────

  app.get('/api/users/:userId/connections', async (req) => {
    const { userId } = z.object({ userId: id }).parse(req.params);
    return s.db.connection.findMany({
      where: { userId },
      // Explicit select: the token ciphertext never leaves the server, even encrypted.
      select: {
        id: true,
        provider: true,
        institutionName: true,
        status: true,
        statusReason: true,
        lastSyncedAt: true,
        lastSyncError: true,
        accounts: {
          select: {
            id: true,
            name: true,
            mask: true,
            type: true,
            subtype: true,
            isClosed: true,
            currentBalanceCents: true,
            availableBalanceCents: true,
            creditLimitCents: true,
            balanceAsOf: true,
          },
        },
      },
    });
  });

  app.post('/api/connections/:connectionId/sync', async (req) => {
    const { connectionId } = z.object({ connectionId: id }).parse(req.params);
    const { userId } = userBody.parse(req.body);
    await requireOwnership(s, connectionId, userId);
    return s.sync.syncConnection(connectionId);
  });

  app.post('/api/connections/:connectionId/reauth-complete', async (req) => {
    const { connectionId } = z.object({ connectionId: id }).parse(req.params);
    const { userId } = userBody.parse(req.body);
    return s.connections.reauthComplete(userId, connectionId);
  });

  app.delete('/api/connections/:connectionId', async (req, reply) => {
    const { connectionId } = z.object({ connectionId: id }).parse(req.params);
    const { userId } = z.object({ userId: id }).parse(req.query);
    await s.connections.remove(userId, connectionId);
    return reply.status(204).send();
  });

  // ─── Data ───────────────────────────────────────────────────────────────────

  app.get('/api/users/:userId/debts', async (req) => {
    const { userId } = z.object({ userId: id }).parse(req.params);
    const debts = await s.debts.listDebts(userId);
    return {
      totalOwedCents: debts.reduce((sum, d) => sum + Math.max(0, d.balanceOwedCents ?? 0), 0),
      debts,
    };
  });

  app.put('/api/accounts/:accountId/debt-terms', async (req) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const body = userBody
      .extend({
        aprBps: z.number().int().min(0).max(10_000).nullable().optional(),
        minimumPaymentCents: z.number().int().min(0).nullable().optional(),
        paymentDueDay: z.number().int().min(1).max(31).nullable().optional(),
        notes: z.string().max(2000).nullable().optional(),
      })
      .parse(req.body);
    const { userId, ...terms } = body;
    const saved = await s.debts.setManualTerms(userId, accountId, terms);
    if (!saved) throw new HttpError(404, 'Account not found');
    return saved;
  });

  app.get('/api/accounts/:accountId/transactions', async (req) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const q = z
      .object({
        userId: id,
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        limit: z.coerce.number().int().min(1).max(1000).default(200),
      })
      .parse(req.query);
    const account = await s.db.account.findFirst({ where: { id: accountId, connection: { userId: q.userId } } });
    if (!account) throw new HttpError(404, 'Account not found');
    return s.db.transaction.findMany({
      where: { accountId, date: { gte: q.from, lte: q.to } },
      orderBy: [{ date: 'desc' }, { id: 'desc' }],
      take: q.limit,
      select: { id: true, amountCents: true, currency: true, date: true, description: true, merchantName: true, category: true, pending: true },
    });
  });

  app.get('/api/accounts/:accountId/balance-history', async (req) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const { userId } = z.object({ userId: id }).parse(req.query);
    const account = await s.db.account.findFirst({ where: { id: accountId, connection: { userId } } });
    if (!account) throw new HttpError(404, 'Account not found');
    return s.db.balanceSnapshot.findMany({
      where: { accountId },
      orderBy: { capturedAt: 'asc' },
      select: { currentCents: true, availableCents: true, limitCents: true, capturedAt: true },
    });
  });
}

async function requireOwnership(s: AppServices, connectionId: string, userId: string) {
  const conn = await s.db.connection.findUnique({ where: { id: connectionId }, select: { userId: true } });
  if (!conn || conn.userId !== userId) throw new HttpError(404, 'Connection not found');
}
