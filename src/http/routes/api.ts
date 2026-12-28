import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { plaidEnabled } from '../../config/env.js';
import type { AppServices } from '../../container.js';
import { categorizationSchema, ruleCreateSchema, ruleUpdateSchema } from '../../services/categorizationService.js';
import { HttpError } from '../../services/connectionService.js';
import { type DebtView, paidByHousehold } from '../../services/debtService.js';
import { debtLinkRuleCreateSchema, debtLinkRuleUpdateSchema, debtLinkSchema } from '../../services/debtPaymentService.js';
import { seriesCreateSchema, seriesUpdateSchema, suggestionActionSchema } from '../../services/recurringService.js';
import { manualAssetCreateSchema, manualAssetUpdateSchema, profileUpdateSchema } from '../../services/profileService.js';
import { isoCalendarDay, manualTransactionCreateSchema, targetCreateSchema, targetUpdateSchema } from '../../services/spendingService.js';
import { isUsd } from '../../domain/currency.js';
import { API_KEY_VIEWER, userViewer, type Viewer } from '../../domain/ownership.js';
import { localIsoDay } from '../../domain/spending.js';
import { registerHouseholdPlanRoutes } from './householdPlan.js';

const id = z.string().min(1).max(64);
/** Members act as themselves, so `userId` may be left out; APP_API_KEY callers name the user they act for. */
const userBody = z.object({ userId: id.optional() });
/** A real calendar day, YYYY-MM-DD (2027-02-30 is refused, not rolled into March). */
const date = isoCalendarDay;
const scope = z.enum(['personal', 'household']).default('household');
const sharingBody = userBody.extend({ isShared: z.boolean() });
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

/** Who is asking. Every /api route but login and logout has a principal (the onRequest hook in app.ts). */
export function viewerOf(req: FastifyRequest): Viewer {
  const p = req.principal;
  if (!p) throw new HttpError(401, 'Unauthorized');
  return p.kind === 'user' ? userViewer(p.user.id) : API_KEY_VIEWER;
}

/**
 * The user a request creates or changes records for. A member always acts as themselves, and naming
 * anyone else is refused; APP_API_KEY callers (CLI, sync scripts, console.html) must name the user.
 */
export function actingUserId(req: FastifyRequest, named: string | undefined): string {
  const viewer = viewerOf(req);
  if (viewer.kind === 'user') {
    if (named !== undefined && named !== viewer.userId) throw new HttpError(403, "You can only change your own records");
    return viewer.userId;
  }
  if (named === undefined) throw new HttpError(400, 'userId is required when using the API key');
  return named;
}

const owedCents = (debts: readonly DebtView[]) => debts.reduce((sum, d) => sum + Math.max(0, d.balanceOwedCents ?? 0), 0);
/** Totals over debts, counting only what is owed in US dollars. Cosigned debts somebody else pays are totalled apart. */
const debtsResponse = (debts: DebtView[]) => {
  const inUsd = debts.filter(isUsd);
  return {
    totalOwedCents: owedCents(inUsd.filter(paidByHousehold)),
    cosignedCents: owedCents(inUsd.filter((d) => !paidByHousehold(d))),
    debts,
  };
};

export function registerApiRoutes(app: FastifyInstance, env: Env, s: AppServices) {
  registerSimulationRoutes(app, s);
  registerHouseholdPlanRoutes(app, s);

  app.get('/api/config', async () => ({
    plaid: plaidEnabled(env) ? { environment: env.PLAID_ENV } : null,
  }));

  // Never the password hash: the select lists what is safe to send. Names only: what each member
  // owns stays private to them unless shared.
  app.get('/api/users', async (req) => {
    const viewer = viewerOf(req);
    return env.SIGN_IN_WITH_ACCESS && viewer.kind === 'user' ? s.auth.listPeopleSharingWith(viewer.userId) : s.auth.listMembers();
  });

  // ─── Linking (always for the signed-in member) ─────────────────────────────

  app.post('/api/link/plaid/token', async (req) => {
    const body = userBody.extend({ connectionId: id.optional() }).parse(req.body);
    const userId = actingUserId(req, body.userId);
    if (body.connectionId) await s.records.authorize(viewerOf(req), 'connection', body.connectionId, 'modify', userId);
    return { linkToken: await s.connections.plaidLinkToken(userId, body.connectionId) };
  });

  app.post('/api/link/plaid/exchange', async (req) => {
    const body = userBody.extend({ publicToken: z.string().min(1) }).parse(req.body);
    return s.connections.plaidExchange(actingUserId(req, body.userId), body.publicToken);
  });

  // ─── Connections ────────────────────────────────────────────────────────────

  /** One member's banks. Their own come whole; another member's only as far as that member shared them. */
  app.get('/api/users/:userId/connections', async (req) => {
    const { userId } = z.object({ userId: id }).parse(req.params);
    return s.records.listConnections(viewerOf(req), 'household', userId);
  });

  /** Every bank the signed-in member may see: their own, plus (household scope) what others shared. */
  app.get('/api/connections', async (req) => {
    const q = z.object({ scope }).parse(req.query);
    return s.records.listConnections(viewerOf(req), q.scope);
  });

  app.post('/api/connections/:connectionId/sync', async (req) => {
    const { connectionId } = z.object({ connectionId: id }).parse(req.params);
    const { userId } = userBody.parse(req.body ?? {});
    await s.records.authorize(viewerOf(req), 'connection', connectionId, 'modify', userId);
    return s.sync.syncConnection(connectionId);
  });

  app.post('/api/connections/:connectionId/reauth-complete', async (req) => {
    const { connectionId } = z.object({ connectionId: id }).parse(req.params);
    const { userId } = userBody.parse(req.body ?? {});
    const owner = await s.records.authorize(viewerOf(req), 'connection', connectionId, 'modify', userId);
    return s.connections.reauthComplete(owner, connectionId);
  });

  /** Shares (or stops sharing) a whole bank with the household. Owners only. */
  app.patch('/api/connections/:connectionId/sharing', async (req) => {
    const { connectionId } = z.object({ connectionId: id }).parse(req.params);
    const { userId, isShared } = sharingBody.parse(req.body);
    return s.records.setSharing(viewerOf(req), 'connection', connectionId, isShared, userId);
  });

  app.delete('/api/connections/:connectionId', async (req, reply) => {
    const { connectionId } = z.object({ connectionId: id }).parse(req.params);
    const { userId } = userBody.parse(req.query);
    const owner = await s.records.authorize(viewerOf(req), 'connection', connectionId, 'modify', userId);
    await s.connections.remove(owner, connectionId);
    return reply.status(204).send();
  });

  // ─── Debts ──────────────────────────────────────────────────────────────────

  /** One member's debts. Their own come whole; another member's only the ones that member shared. */
  app.get('/api/users/:userId/debts', async (req) => {
    const { userId } = z.object({ userId: id }).parse(req.params);
    return debtsResponse(await s.debts.listDebts(userId, new Date(), viewerOf(req)));
  });

  /** Every debt the signed-in member may see, and their total: own, plus (household scope) what others shared. */
  app.get('/api/debts', async (req) => {
    const q = z.object({ scope }).parse(req.query);
    return debtsResponse(await s.debts.listVisibleDebts(viewerOf(req), q.scope));
  });

  app.put('/api/accounts/:accountId/debt-terms', async (req) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const { userId, ...terms } = userBody.extend(termsFields).parse(req.body);
    const owner = await s.records.authorize(viewerOf(req), 'account', accountId, 'modify', userId);
    const saved = await s.debts.setManualTerms(owner, accountId, terms);
    if (!saved) throw new HttpError(404, 'Account not found');
    return saved;
  });

  /** Records who pays a debt its owner only cosigned, or clears it (`null`). Owners only. */
  app.put('/api/accounts/:accountId/responsibility', async (req) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const { userId, paidBy } = userBody.extend({ paidBy: z.string().trim().min(1).max(80).nullable() }).parse(req.body);
    const owner = await s.records.authorize(viewerOf(req), 'account', accountId, 'modify', userId);
    const debt = await s.debts.setResponsibility(owner, accountId, paidBy);
    if (!debt) throw new HttpError(404, 'Debt not found');
    return debt;
  });

  // ─── Debts added by hand (no bank behind them) ─────────────────────────────

  app.post('/api/users/:userId/manual-debts', async (req, reply) => {
    const params = z.object({ userId: id }).parse(req.params);
    const userId = actingUserId(req, params.userId);
    const body = z
      .object({
        name: z.string().trim().min(1).max(80),
        type: z.enum(['loan', 'credit']),
        subtype: z.string().trim().min(1).max(40).nullable().optional(),
        balanceCents: cents,
        creditLimitCents: cents.nullable().optional(),
        isShared: z.boolean().optional(),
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
    const owner = await s.records.authorize(viewerOf(req), 'account', accountId, 'modify', userId);
    const debt = await s.debts.updateManualDebt(owner, accountId, changes);
    if (!debt) throw new HttpError(404, 'Debt not found');
    return debt;
  });

  app.delete('/api/accounts/:accountId', async (req, reply) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const { userId } = userBody.parse(req.query);
    const owner = await s.records.authorize(viewerOf(req), 'account', accountId, 'modify', userId);
    // Only debts added by hand: a bank's accounts come back on the next sync, so remove the bank instead.
    if (!(await s.debts.deleteManualDebt(owner, accountId))) throw new HttpError(404, 'Debt not found');
    return reply.status(204).send();
  });

  // ─── Accounts and transactions ──────────────────────────────────────────────

  /** Shares (or stops sharing) one account, a bank account or a debt, with the household. Owners only. */
  app.patch('/api/accounts/:accountId/sharing', async (req) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const { userId, isShared } = sharingBody.parse(req.body);
    return s.records.setSharing(viewerOf(req), 'account', accountId, isShared, userId);
  });

  const transactionQuery = z.object({
    userId: id.optional(),
    from: date.optional(),
    to: date.optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(200),
  });

  app.get('/api/accounts/:accountId/transactions', async (req) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const q = transactionQuery.parse(req.query);
    const viewer = viewerOf(req);
    await s.records.authorize(viewer, 'account', accountId, 'read', q.userId);
    const rows = await s.records.listTransactions(viewer, { accountId, from: q.from, to: q.to, limit: q.limit });
    return rows.map((t) => ({
      id: t.id,
      amountCents: t.amountCents,
      currency: t.currency,
      date: t.date,
      description: t.description,
      merchantName: t.merchantName,
      category: t.category,
      pending: t.pending,
      userId: t.userId,
      isShared: t.isShared,
    }));
  });

  /** Transactions the signed-in member may see: own, plus (household scope) shared ones. APP_API_KEY may narrow to one user. */
  app.get('/api/transactions', async (req) => {
    const q = transactionQuery.extend({ scope }).parse(req.query);
    return s.records.listTransactions(viewerOf(req), { ...q, ownerId: q.userId });
  });

  app.get('/api/transactions/:transactionId', async (req) => {
    const { transactionId } = z.object({ transactionId: id }).parse(req.params);
    const viewer = viewerOf(req);
    await s.records.authorize(viewer, 'transaction', transactionId, 'read');
    const [found] = await s.records.listTransactions(viewer, { transactionId, limit: 1 });
    if (!found) throw new HttpError(404, 'Transaction not found');
    return found;
  });

  /** Shares (or stops sharing) one transaction with the household. Owners only. */
  app.patch('/api/transactions/:transactionId/sharing', async (req) => {
    const { transactionId } = z.object({ transactionId: id }).parse(req.params);
    const { userId, isShared } = sharingBody.parse(req.body);
    return s.records.setSharing(viewerOf(req), 'transaction', transactionId, isShared, userId);
  });

  app.post('/api/transactions', async (req, reply) => {
    const { userId, ...body } = userBody.merge(manualTransactionCreateSchema).parse(req.body ?? {});
    const ownerId = actingUserId(req, userId);
    const created = await s.spending.createManualTransaction(ownerId, body);
    // A purchase logged by hand pays a recurring bill like a synced one does.
    const bill = await s.recurring.matchPayment(ownerId, created.id);
    return reply.status(201).send(bill ? { ...created, recurringSeriesId: bill.id, recurringCadence: bill.cadence } : created);
  });

  /**
   * Files a transaction (synced or manual) under one category (`categoryTargetId`, or null to clear),
   * or splits it across several (`splits`: lines of { categoryTargetId, amountCents } adding up to its
   * amount). Owners only, into their own active targets. Transfers and debt payments are refused.
   */
  app.put('/api/transactions/:transactionId/categorization', async (req) => {
    const { transactionId } = z.object({ transactionId: id }).parse(req.params);
    const { userId, ...body } = userBody.and(categorizationSchema).parse(req.body ?? {});
    return s.categorization.categorize(viewerOf(req), transactionId, body, userId);
  });

  /**
   * Links a payment (synced or logged by hand) to one of its owner's debts (`debtAccountId`), or
   * unlinks it (`null`). A linked payment never counts toward a category; on a debt added by hand it
   * lowers the balance through a new balance snapshot, and unlinking puts it back. Owners only.
   * `rule` ({ pattern, field?, amountCents?, amountToleranceCents? }) also saves a payment rule for
   * that debt, in the same transaction as the link.
   */
  app.put('/api/transactions/:transactionId/debt-link', async (req) => {
    const { transactionId } = z.object({ transactionId: id }).parse(req.params);
    const { userId, ...body } = userBody.and(debtLinkSchema).parse(req.body ?? {});
    return s.debtPayments.link(viewerOf(req), transactionId, body, userId);
  });

  app.delete('/api/transactions/:transactionId/debt-link', async (req) => {
    const { transactionId } = z.object({ transactionId: id }).parse(req.params);
    const { userId } = userBody.parse(req.query);
    return s.debtPayments.link(viewerOf(req), transactionId, { debtAccountId: null }, userId);
  });

  app.delete('/api/transactions/:transactionId', async (req, reply) => {
    const { transactionId } = z.object({ transactionId: id }).parse(req.params);
    const { userId } = userBody.parse(req.query);
    if (!(await s.spending.deleteManualTransaction(viewerOf(req), transactionId, userId))) {
      throw new HttpError(404, 'Transaction not found');
    }
    return reply.status(204).send();
  });

  app.get('/api/accounts/:accountId/balance-history', async (req) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const { userId } = userBody.parse(req.query);
    await s.records.authorize(viewerOf(req), 'account', accountId, 'read', userId);
    return s.records.balanceHistory(accountId);
  });

  // ─── Financial profile & accounts added by hand (strictly private to owner) ──

  app.get('/api/profile', async (req) => {
    const { userId } = userBody.parse(req.query);
    return s.profile.getProfile(actingUserId(req, userId));
  });

  const updateProfile = async (req: FastifyRequest) => {
    const { userId, ...body } = userBody.merge(profileUpdateSchema).parse(req.body ?? {});
    return s.profile.updateProfile(actingUserId(req, userId), body);
  };
  app.patch('/api/profile', updateProfile);
  app.put('/api/profile', updateProfile);

  app.post('/api/profile/accounts', async (req, reply) => {
    const { userId, ...body } = userBody.merge(manualAssetCreateSchema).parse(req.body ?? {});
    return reply.status(201).send(await s.profile.addAccount(actingUserId(req, userId), body));
  });

  app.patch('/api/profile/accounts/:accountId', async (req) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const { userId, ...body } = userBody.merge(manualAssetUpdateSchema).parse(req.body ?? {});
    const updated = await s.profile.updateAccount(actingUserId(req, userId), accountId, body);
    if (!updated) throw new HttpError(404, 'Account not found');
    return updated;
  });

  app.delete('/api/profile/accounts/:accountId', async (req, reply) => {
    const { accountId } = z.object({ accountId: id }).parse(req.params);
    const { userId } = userBody.parse(req.query);
    if (!(await s.profile.deleteAccount(actingUserId(req, userId), accountId))) throw new HttpError(404, 'Account not found');
    return reply.status(204).send();
  });

  // ─── Category targets & spending summaries ──────────────────────────────────

  const targetIdOf = (req: FastifyRequest) => z.object({ targetId: id }).parse(req.params).targetId;
  const includeArchived = z.enum(['true', 'false']).transform((v) => v === 'true').optional();

  app.get('/api/category-targets', async (req) => {
    const q = z.object({ scope, includeArchived, userId: id.optional() }).parse(req.query);
    return s.spending.listTargets(viewerOf(req), { scope: q.scope, includeArchived: q.includeArchived, ownerId: q.userId });
  });

  app.get('/api/category-targets/:targetId', async (req) =>
    s.spending.getTarget(viewerOf(req), targetIdOf(req), userBody.parse(req.query).userId),
  );

  app.post('/api/category-targets', async (req, reply) => {
    const { userId, ...body } = userBody.merge(targetCreateSchema).parse(req.body ?? {});
    return reply.status(201).send(await s.spending.createTarget(actingUserId(req, userId), body));
  });

  app.patch('/api/category-targets/:targetId', async (req) => {
    const { userId, ...changes } = userBody.merge(targetUpdateSchema).parse(req.body ?? {});
    return s.spending.updateTarget(viewerOf(req), targetIdOf(req), changes, userId);
  });

  app.patch('/api/category-targets/:targetId/sharing', async (req) => {
    const { userId, isShared } = sharingBody.parse(req.body ?? {});
    return s.spending.setSharing(viewerOf(req), targetIdOf(req), isShared, userId);
  });

  for (const [action, isArchived] of [['archive', true], ['unarchive', false]] as const) {
    app.post(`/api/category-targets/:targetId/${action}`, async (req) =>
      s.spending.updateTarget(viewerOf(req), targetIdOf(req), { isArchived }, userBody.parse(req.body ?? {}).userId),
    );
  }

  // ─── Categorization rules (strictly private to their owner) ────────────────

  /**
   * The signed-in member's merchant/description rules. Sync files each new purchase whose merchant
   * name or description contains a rule's text under that rule's category. APP_API_KEY may name a user.
   */
  app.get('/api/categorization-rules', async (req) => {
    const { userId } = userBody.parse(req.query);
    return s.categorization.listRules(viewerOf(req), userId);
  });

  app.post('/api/categorization-rules', async (req, reply) => {
    const { userId, ...body } = userBody.merge(ruleCreateSchema).parse(req.body ?? {});
    return reply.status(201).send(await s.categorization.createRule(actingUserId(req, userId), body));
  });

  const ruleIdOf = (req: FastifyRequest) => z.object({ ruleId: id }).parse(req.params).ruleId;

  app.patch('/api/categorization-rules/:ruleId', async (req) => {
    const { userId, ...changes } = userBody.merge(ruleUpdateSchema).parse(req.body ?? {});
    return s.categorization.updateRule(viewerOf(req), ruleIdOf(req), changes, userId);
  });

  app.delete('/api/categorization-rules/:ruleId', async (req, reply) => {
    const { userId } = userBody.parse(req.query);
    await s.categorization.deleteRule(viewerOf(req), ruleIdOf(req), userId);
    return reply.status(204).send();
  });

  // ─── Debt payment rules (strictly private to their owner) ───────────────────

  /**
   * The signed-in member's payment rules. Sync links each new payment whose merchant name or
   * description contains a rule's text, and whose amount is within its tolerance (any amount when it
   * has none), to that rule's debt. APP_API_KEY may name a user.
   */
  app.get('/api/debt-link-rules', async (req) => {
    const { userId } = userBody.parse(req.query);
    return s.debtPayments.listRules(viewerOf(req), userId);
  });

  app.post('/api/debt-link-rules', async (req, reply) => {
    const { userId, ...body } = userBody.merge(debtLinkRuleCreateSchema).parse(req.body ?? {});
    return reply.status(201).send(await s.debtPayments.createRule(actingUserId(req, userId), body));
  });

  const debtRuleIdOf = (req: FastifyRequest) => z.object({ ruleId: id }).parse(req.params).ruleId;

  app.patch('/api/debt-link-rules/:ruleId', async (req) => {
    const { userId, ...changes } = userBody.merge(debtLinkRuleUpdateSchema).parse(req.body ?? {});
    return s.debtPayments.updateRule(viewerOf(req), debtRuleIdOf(req), changes, userId);
  });

  app.delete('/api/debt-link-rules/:ruleId', async (req, reply) => {
    const { userId } = userBody.parse(req.query);
    await s.debtPayments.deleteRule(viewerOf(req), debtRuleIdOf(req), userId);
    return reply.status(204).send();
  });

  // ─── Recurring bills (private to their owner until shared) ──────────────────

  const seriesIdOf = (req: FastifyRequest) => z.object({ seriesId: id }).parse(req.params).seriesId;
  const flag = z.enum(['true', 'false']).transform((v) => v === 'true').optional();

  /**
   * Tracked bills the signed-in member may see, soonest due first, each with its paid / upcoming / due /
   * overdue status as of `asOf` (their local day): their own, plus (household scope) what others shared.
   * `includeDismissed=true` adds their own dismissed suggestions. APP_API_KEY may narrow to one user.
   */
  app.get('/api/recurring', async (req) => {
    const q = z.object({ scope, asOf: date.optional(), includeDismissed: flag, userId: id.optional() }).parse(req.query);
    return s.recurring.list(viewerOf(req), { scope: q.scope, asOf: q.asOf, includeDismissed: q.includeDismissed, ownerId: q.userId });
  });

  /**
   * Marks a payee recurring ({ payee, cadence, expectedAmountCents, amountToleranceCents?, nextDueDate? })
   * or one of the member's payments ({ transactionId, cadence, ... }); matching payments are linked to it.
   */
  app.post('/api/recurring', async (req, reply) => {
    const { userId, ...body } = userBody.and(seriesCreateSchema).parse(req.body ?? {});
    return reply.status(201).send(await s.recurring.create(actingUserId(req, userId), body));
  });

  /** The member's probable bills, found by deterministic rules over their own payments (never anyone else's). */
  app.get('/api/recurring/suggestions', async (req) => {
    const q = z.object({ asOf: date.optional(), userId: id.optional() }).parse(req.query);
    return s.recurring.suggestions(actingUserId(req, q.userId), q.asOf ?? localIsoDay());
  });

  /** Confirms a suggestion ({ key, isShared? }): it becomes a tracked bill with the payments it was found in. */
  app.post('/api/recurring/suggestions/confirm', async (req, reply) => {
    const { userId, ...body } = userBody.merge(suggestionActionSchema).parse(req.body ?? {});
    return reply.status(201).send(await s.recurring.confirm(actingUserId(req, userId), body));
  });

  /** Dismisses a suggestion ({ key }): that payee is never suggested again. */
  app.post('/api/recurring/suggestions/dismiss', async (req, reply) => {
    const { userId, ...body } = userBody.merge(suggestionActionSchema).parse(req.body ?? {});
    return reply.status(201).send(await s.recurring.dismiss(actingUserId(req, userId), body));
  });

  app.patch('/api/recurring/:seriesId', async (req) => {
    const { userId, ...changes } = userBody.merge(seriesUpdateSchema).parse(req.body ?? {});
    return s.recurring.update(viewerOf(req), seriesIdOf(req), changes, userId);
  });

  /** Shares (or stops sharing) one bill with the household. Owners only. */
  app.patch('/api/recurring/:seriesId/sharing', async (req) => {
    const { userId, isShared } = sharingBody.parse(req.body ?? {});
    return s.recurring.setSharing(viewerOf(req), seriesIdOf(req), isShared, userId);
  });

  /** Stops tracking a bill (its payments stay), or deletes a dismissal so the payee can be suggested again. */
  app.delete('/api/recurring/:seriesId', async (req, reply) => {
    const { userId } = userBody.parse(req.query);
    await s.recurring.remove(viewerOf(req), seriesIdOf(req), userId);
    return reply.status(204).send();
  });

  app.get('/api/spending/summary', async (req) =>
    s.spending.getSummary(viewerOf(req), z.object({ scope, asOf: date.optional(), userId: id.optional() }).parse(req.query)),
  );

  app.get('/api/spending/can-i-buy', async (req) => {
    const q = z.object({
      amountCents: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().safe().max(MAX_STORED_CENTS)),
      categoryId: id,
      scope,
      asOf: date.optional(),
      userId: id.optional(),
    }).parse(req.query);
    return s.spending.canIBuy(viewerOf(req), q.amountCents, q.categoryId, { scope: q.scope, asOf: q.asOf, userId: q.userId });
  });

  // ─── Debt Payoff (each member's own plan; APP_API_KEY names the member) ─────

  /**
   * The member's payment plan, rebuilt from current balances: every strategy compared, the extra
   * (derived from the profile, or the override) and this month's recommended payment per debt. Over
   * their own debts (personal) or their own plus what others shared (household, the default).
   */
  app.get('/api/payoff-plan', async (req) => {
    const q = z.object({ scope, userId: id.optional() }).parse(req.query);
    return s.payoff.getPlan(actingUserId(req, q.userId), q.scope);
  });

  /** Makes a strategy the member's active one. */
  app.put('/api/payoff-plan/strategy', async (req) => {
    const { userId, strategyId } = userBody.extend({ strategyId: z.string().min(1).max(64) }).parse(req.body ?? {});
    return s.payoff.activateStrategy(actingUserId(req, userId), strategyId);
  });

  /** Overrides the extra money put toward debt each month (cents), or clears the override with `null`. */
  app.put('/api/payoff-plan/extra', async (req) => {
    const { userId, extraOverrideCents } = userBody.extend({ extraOverrideCents: cents.nullable() }).parse(req.body ?? {});
    return s.payoff.setExtraOverride(actingUserId(req, userId), extraOverrideCents);
  });

  /** Clears the override: the extra is derived from the profile again. */
  app.delete('/api/payoff-plan/extra', async (req) => {
    const { userId } = userBody.parse(req.query);
    return s.payoff.setExtraOverride(actingUserId(req, userId), null);
  });
}

// ─── Simulation (a member's own records plus what others shared; APP_API_KEY: everyone's) ─

export function registerSimulationRoutes(app: FastifyInstance, s: AppServices) {
  app.get('/api/simulation', async (req) => s.simulation.getForm(new Date(), viewerOf(req)));

  app.put('/api/simulation/form', async (req) => ({ form: await s.simulation.saveForm(req.body, viewerOf(req)) }));

  app.post('/api/simulation/runs', async (req, reply) => {
    const result = await s.simulation.run(req.body, new Date(), viewerOf(req));
    if (!result.ok) return reply.status(422).send({ error: 'Some required answers are missing.', missing: result.missing });
    return reply.status(202).send({ runId: result.runId, status: result.status });
  });

  app.get('/api/simulation/runs/latest', async (req) => {
    const run = await s.simulation.latestRun(viewerOf(req));
    if (!run) throw new HttpError(404, 'No simulation has been run yet');
    return run;
  });

  app.get<{ Params: { id: string } }>('/api/simulation/runs/:id', async (req) => {
    const run = await s.simulation.getRun(req.params.id, viewerOf(req));
    if (!run) throw new HttpError(404, 'Simulation run not found');
    return run;
  });

  app.get<{ Params: { id: string; strategyId: string }; Querystring: { run?: string } }>(
    '/api/simulation/runs/:id/paths/:strategyId',
    async (req) => {
      const raw = req.query.run;
      if (raw !== undefined && !/^\d+$/.test(raw)) throw new HttpError(400, 'run must be a whole number');
      const result = await s.simulation.replay(req.params.id, req.params.strategyId, raw === undefined ? null : Number(raw), viewerOf(req));
      if (!result.ok) throw new HttpError(result.status, result.error);
      return result.path;
    },
  );

  // Runs run inside this process: any a previous process left unfinished never will finish,
  // and shutting down stops the ones in progress and saves them as failed.
  app.addHook('onReady', () => s.simulation.failInterruptedRuns());
  app.addHook('onClose', () => s.simulation.close());
}
