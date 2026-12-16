import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { plaidEnabled } from '../../config/env.js';
import type { AppServices } from '../../container.js';
import { publicUserSelect } from '../../services/authService.js';
import { HttpError } from '../../services/connectionService.js';

const id = z.string().min(1).max(64);
const userBody = z.object({ userId: id });
/** Money stored on Account, BalanceSnapshot and ManualDebtTerms: Prisma Int columns, which end at 2,147,483,647 (about $21.4M). */
export const MAX_STORED_CENTS = 2_147_483_647;
const cents = z.number().int().min(0).max(MAX_STORED_CENTS);
/** Blank text means "not entered". */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => s || null)
    .nullable()
    .optional();
/** Debt terms the user types in (ManualDebtTerms). */
const termsFields = {
  aprBps: z.number().int().min(0).max(10_000).nullable().optional(),
  minimumPaymentCents: cents.nullable().optional(),
  paymentDueDay: z.number().int().min(1).max(31).nullable().optional(),
  paymentMatch: optionalText(80),
  notes: optionalText(2000),
};

export function registerApiRoutes(app: FastifyInstance, env: Env, s: AppServices) {
  registerSimulationRoutes(app, s);

  app.get('/api/config', async () => ({
    plaid: plaidEnabled(env) ? { environment: env.PLAID_ENV } : null,
  }));

  // Never the password hash: the select lists what is safe to send.
  app.get('/api/users', async () => s.db.user.findMany({ orderBy: { createdAt: 'asc' }, select: { ...publicUserSelect, createdAt: true } }));

  // ─── Linking ────────────────────────────────────────────────────────────────

  app.post('/api/link/plaid/token', async (req) => {
    const body = userBody.extend({ connectionId: id.optional() }).parse(req.body);
    return { linkToken: await s.connections.plaidLinkToken(body.userId, body.connectionId) };
  });

  app.post('/api/link/plaid/exchange', async (req) => {
    const body = userBody.extend({ publicToken: z.string().min(1) }).parse(req.body);
    return s.connections.plaidExchange(body.userId, body.publicToken);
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
    const { userId, ...terms } = userBody.extend(termsFields).parse(req.body);
    const saved = await s.debts.setManualTerms(userId, accountId, terms);
    if (!saved) throw new HttpError(404, 'Account not found');
    return saved;
  });

  // ─── Debts added by hand (no bank behind them) ─────────────────────────────

  app.post('/api/users/:userId/manual-debts', async (req, reply) => {
    const { userId } = z.object({ userId: id }).parse(req.params);
    const body = z
      .object({
        name: z.string().trim().min(1).max(80),
        type: z.enum(['loan', 'credit']),
        subtype: z.string().trim().min(1).max(40).nullable().optional(),
        balanceCents: cents,
        creditLimitCents: cents.nullable().optional(),
        ...termsFields,
      })
      .parse(req.body);
    const debt = await s.debts.addManualDebt(userId, body);
    if (!debt) throw new HttpError(404, 'User not found');
    return reply.status(201).send(debt);
  });

  app.patch('/api/accounts/:accountId/manual-debt', async (req) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const { userId, ...changes } = userBody
      .extend({ name: z.string().trim().min(1).max(80).optional(), balanceCents: cents.optional(), creditLimitCents: cents.nullable().optional() })
      .parse(req.body);
    const debt = await s.debts.updateManualDebt(userId, accountId, changes);
    if (!debt) throw new HttpError(404, 'Debt not found');
    return debt;
  });

  app.delete('/api/accounts/:accountId', async (req, reply) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const { userId } = userBody.parse(req.query);
    // Only debts added by hand: a bank's accounts come back on the next sync, so remove the bank instead.
    if (!(await s.debts.deleteManualDebt(userId, accountId))) throw new HttpError(404, 'Debt not found');
    return reply.status(204).send();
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

// ─── Simulation (household-wide: every user's accounts) ──────────────────────

export function registerSimulationRoutes(app: FastifyInstance, s: AppServices) {
  app.get('/api/simulation', async () => s.simulation.getForm());

  app.put('/api/simulation/form', async (req) => ({ form: await s.simulation.saveForm(req.body) }));

  app.post('/api/simulation/runs', async (req, reply) => {
    const result = await s.simulation.run(req.body);
    if (!result.ok) return reply.status(422).send({ error: 'Some required answers are missing.', missing: result.missing });
    return reply.status(202).send({ runId: result.runId, status: result.status });
  });

  app.get('/api/simulation/runs/latest', async () => {
    const run = await s.simulation.latestRun();
    if (!run) throw new HttpError(404, 'No simulation has been run yet');
    return run;
  });

  app.get<{ Params: { id: string } }>('/api/simulation/runs/:id', async (req) => {
    const run = await s.simulation.getRun(req.params.id);
    if (!run) throw new HttpError(404, 'Simulation run not found');
    return run;
  });

  app.get<{ Params: { id: string; strategyId: string }; Querystring: { run?: string } }>(
    '/api/simulation/runs/:id/paths/:strategyId',
    async (req) => {
      const raw = req.query.run;
      if (raw !== undefined && !/^\d+$/.test(raw)) throw new HttpError(400, 'run must be a whole number');
      const result = await s.simulation.replay(req.params.id, req.params.strategyId, raw === undefined ? null : Number(raw));
      if (!result.ok) throw new HttpError(result.status, result.error);
      return result.path;
    },
  );

  // Runs run inside this process: any a previous process left unfinished never will finish,
  // and shutting down stops the ones in progress and saves them as failed.
  app.addHook('onReady', () => s.simulation.failInterruptedRuns());
  app.addHook('onClose', () => s.simulation.close());
}

async function requireOwnership(s: AppServices, connectionId: string, userId: string) {
  const conn = await s.db.connection.findUnique({ where: { id: connectionId }, select: { userId: true } });
  if (!conn || conn.userId !== userId) throw new HttpError(404, 'Connection not found');
}
