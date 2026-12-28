import { randomUUID } from 'node:crypto';
import type { CategoryTarget } from '@prisma/client';
import { z } from 'zod';
import type { Db } from '../db.js';
import { spendingExclusion } from '../domain/categorization.js';
import { usdOnly } from '../domain/currency.js';
import { hasStarted } from '../domain/householdPlan.js';
import type { PlanPayFrequency } from '../domain/householdPlanTypes.js';
import { canModify, canRead, isCategoryTargetVisible, type Scope, userViewer, type Viewer, visibleAccounts, visibleCategoryTargets, visibleTransactions } from '../domain/ownership.js';
import { reservedMinimumCents } from '../domain/payoff.js';
import {
  canIBuy,
  debtPaydownCapacity,
  isIsoCalendarDay,
  isoDayToUtcDate,
  localIsoDay,
  monthlyEquivalentCents,
  paycheckMonthlyCents,
  periodBounds,
  type SpendingTotals,
  spendingTotals,
  TARGET_CADENCES,
  type TargetCadence,
  targetNameKey,
  targetPeriod,
} from '../domain/spending.js';
import { inHandCents, isSpendableDeposit } from '../domain/types.js';
import { estimateMonthlyAfterTaxCents } from '../simulation/tax.js';
import { effectiveStateTaxBps } from '../simulation/taxTables.js';
import { debtPaymentMatches, ownActiveTarget } from './categorizationService.js';
import { unlinkPayment } from './debtPaymentService.js';
import { refreshSeries } from './recurringService.js';
import { HttpError } from './connectionService.js';
import { countsInTotals, type DebtService } from './debtService.js';
import type { TransactionView } from './recordsService.js';

const MAX_STORED_CENTS = 2_147_483_647;
/** Provider categories a purchase is never matched to a target by name for (transfers and debt payments never count at all). */
const NOT_SPENDING = new Set(['TRANSFER_IN', 'TRANSFER_OUT', 'LOAN_PAYMENTS', 'INCOME']);
/** Prisma's error code: P2002 = unique index violated (a second active target with that name); P2025 = no row matched. */
const prismaCode = (err: unknown) => (err as { code?: string } | null)?.code;
/** Attempts at a conditional update before giving up on a target that keeps changing underneath. */
const MAX_UPDATE_ATTEMPTS = 5;
const withOwner = { user: { select: { displayName: true } } } as const;

/** A real calendar day, YYYY-MM-DD. */
export const isoCalendarDay = z.string().refine(isIsoCalendarDay, 'Use a real date written YYYY-MM-DD');

const duplicateName = (name: string) => new HttpError(409, `An active target named "${name.trim()}" already exists`);

export const targetCreateSchema = z.object({
  name: z.string().trim().min(1, 'Category name is required').max(80),
  cadence: z.enum(TARGET_CADENCES),
  amountCents: z.number().int().min(0).max(MAX_STORED_CENTS),
  isShared: z.boolean().optional(),
});
export type TargetCreateInput = z.infer<typeof targetCreateSchema>;

export const targetUpdateSchema = targetCreateSchema.partial().extend({ isArchived: z.boolean().optional() });
export type TargetUpdateInput = z.infer<typeof targetUpdateSchema>;

export const manualTransactionCreateSchema = z.object({
  description: z.string().trim().min(1, 'Description is required').max(200),
  amountCents: z.number().int().min(1, 'Amount must be greater than $0.00').max(MAX_STORED_CENTS),
  date: isoCalendarDay.optional(),
  category: z.string().trim().max(80).transform((s) => s || null).nullable().optional(),
  categoryTargetId: z.string().min(1).max(64).nullable().optional(),
  isShared: z.boolean().optional(),
});
export type ManualTransactionCreateInput = z.infer<typeof manualTransactionCreateSchema>;

export interface CategoryTargetView {
  id: string;
  userId: string;
  ownerDisplayName: string;
  name: string;
  cadence: TargetCadence;
  amountCents: number;
  monthlyEquivalentCents: number;
  isArchived: boolean;
  archivedAt: string | null;
  isShared: boolean;
  createdAt: string;
  updatedAt: string;
}

export type CategoryTargetSummary = CategoryTargetView & ReturnType<typeof targetPeriod>;

export interface SpendingCapacitySummary {
  userId: string | null;
  monthlyGrossIncomeCents: number | null;
  estimatedMonthlyTakeHomeCents: number | null;
  minimumDebtPaymentsCents: number;
  activeTargetsMonthlyCents: number;
  remainingDebtPaydownCapacityCents: number | null;
  overCommittedCents: number;
}

export type { SpendingTotals };

export interface SpendingSummaryResponse extends ReturnType<typeof periodBounds> {
  asOf: string;
  scope: Scope;
  targets: CategoryTargetSummary[];
  archivedTargets: CategoryTargetSummary[];
  totals: SpendingTotals;
  capacity: SpendingCapacitySummary;
}

export interface CanIBuyResponse extends ReturnType<typeof canIBuy> {
  amountCents: number;
  categoryId: string;
  categoryName: string;
  cadence: TargetCadence;
  periodStart: string;
  periodEnd: string;
  scope: Scope;
  /** Null for another member's category, along with `remainingTargetAfterCents`. */
  remainingTargetCents: number | null;
  cashBalanceCents: number;
  minimumCashBufferCents: number;
  availableCashCents: number;
}

function toTargetView({ user, activeNameKey: _key, ...row }: CategoryTarget & { user: { displayName: string } }): CategoryTargetView {
  const cadence = row.cadence as TargetCadence;
  return {
    ...row,
    ownerDisplayName: user.displayName,
    cadence,
    monthlyEquivalentCents: monthlyEquivalentCents(cadence, row.amountCents),
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * False when `viewer` may not see a record owned by `ownerId` (callers answer 404); throws 403 when
 * they may see it but not change it. APP_API_KEY callers must name the owner if they name anyone.
 */
function mayChange(viewer: Viewer, ownerId: string, isShared: boolean, claimedUserId: string | undefined, what: string): boolean {
  if (viewer.kind === 'apiKey') return claimedUserId === undefined || claimedUserId === ownerId;
  if (!canRead(viewer, ownerId, isShared)) return false;
  if (claimedUserId !== undefined && claimedUserId !== viewer.userId) throw new HttpError(403, 'You can only change your own records');
  if (!canModify(viewer, ownerId)) throw new HttpError(403, `Only its owner can ${what}`);
  return true;
}

/**
 * Category targets (weekly and monthly), manual purchase logging, live period spending totals,
 * and remaining debt-paydown capacity derived from profile income and minimum debt payments.
 */
export class SpendingService {
  constructor(
    private readonly db: Db,
    private readonly debts: DebtService,
  ) {}

  /** `asOf`: the buyer's local day, which picks the week or month checked (default the server's today). */
  async canIBuy(viewer: Viewer, amountCents: number, categoryId: string, { scope, asOf, userId }: { scope: Scope; asOf?: string; userId?: string }): Promise<CanIBuyResponse> {
    if (viewer.kind === 'user' && userId !== undefined && userId !== viewer.userId) {
      throw new HttpError(403, 'You can only view your own spending');
    }
    const ownerId = viewer.kind === 'user' ? viewer.userId : userId;
    if (!ownerId) throw new HttpError(400, 'userId is required when using the API key');

    // The summary applies the same category matching and transaction sharing rules as Spending.
    const summary = await this.getSummary(userViewer(ownerId), { scope, asOf });
    const category = summary.targets.find((target) => target.id === categoryId);
    if (!category) throw new HttpError(404, 'Category target not found');
    // Another member's purchases may be private, so their total may be partial. This goes by whose category it is,
    // never by whether purchases were hidden: a mark that came and went would itself reveal private spending.
    const remainingTargetCents = category.userId === ownerId ? category.remainingCents : null;

    const [accounts, manualCash, profile] = await Promise.all([
      this.db.account.findMany({
        where: { AND: [visibleAccounts(userViewer(ownerId), 'household'), { type: 'depository', isClosed: false, ...usdOnly }] },
        select: { type: true, subtype: true, currentBalanceCents: true, availableBalanceCents: true },
      }),
      this.db.manualAssetAccount.findMany({ where: { userId: ownerId, kind: { in: ['checking', 'savings'] } }, select: { balanceCents: true } }),
      this.db.financialProfile.findUnique({ where: { userId: ownerId }, select: { minimumCashBufferCents: true } }),
    ]);
    const cashBalanceCents = accounts.filter(isSpendableDeposit).reduce((sum, account) => sum + inHandCents(account), 0)
      + manualCash.reduce((sum, account) => sum + account.balanceCents, 0);
    const minimumCashBufferCents = profile?.minimumCashBufferCents ?? 0;
    const availableCashCents = cashBalanceCents - minimumCashBufferCents;
    return {
      ...canIBuy(amountCents, remainingTargetCents, availableCashCents),
      amountCents, categoryId, categoryName: category.name, cadence: category.cadence,
      periodStart: category.periodStart, periodEnd: category.periodEnd, scope,
      remainingTargetCents, cashBalanceCents, minimumCashBufferCents, availableCashCents,
    };
  }

  /** Checks `viewer` may change `targetId` and returns its owner's id. */
  private async authorizeChange(viewer: Viewer, targetId: string, claimedUserId?: string): Promise<string> {
    const found = await this.db.categoryTarget.findUnique({ where: { id: targetId }, select: { userId: true, isShared: true } });
    if (!found || !mayChange(viewer, found.userId, found.isShared, claimedUserId, 'change this category target')) {
      throw new HttpError(404, 'Category target not found');
    }
    return found.userId;
  }

  async listTargets(viewer: Viewer, opts: { scope?: Scope; includeArchived?: boolean; ownerId?: string } = {}): Promise<CategoryTargetView[]> {
    const rows = await this.db.categoryTarget.findMany({
      where: { AND: [visibleCategoryTargets(viewer, opts.scope ?? 'household', opts.ownerId), opts.includeArchived ? {} : { isArchived: false }] },
      include: withOwner,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toTargetView);
  }

  async getTarget(viewer: Viewer, targetId: string, claimedUserId?: string): Promise<CategoryTargetView> {
    // Check visibility in the same query that reads the target.
    const owner = viewer.kind === 'apiKey' ? claimedUserId : undefined;
    const row = await this.db.categoryTarget.findFirst({
      where: { AND: [{ id: targetId }, visibleCategoryTargets(viewer, 'household', owner)] },
      include: withOwner,
    });
    if (!row) throw new HttpError(404, 'Category target not found');
    return toTargetView(row);
  }

  async createTarget(userId: string, input: TargetCreateInput): Promise<CategoryTargetView> {
    if (!(await this.db.user.findUnique({ where: { id: userId }, select: { id: true } }))) throw new HttpError(404, 'User not found');
    try {
      const { isShared = false, ...fields } = input;
      const created = await this.db.categoryTarget.create({
        data: { userId, ...fields, isShared, activeNameKey: targetNameKey(input.name) },
        include: withOwner,
      });
      return toTargetView(created);
    } catch (err) {
      // The (userId, activeNameKey) unique index decides, so two racing creates can't both win.
      if (prismaCode(err) === 'P2002') throw duplicateName(input.name);
      throw err;
    }
  }

  async updateTarget(viewer: Viewer, targetId: string, changes: TargetUpdateInput, claimedUserId?: string, now: Date = new Date()): Promise<CategoryTargetView> {
    await this.authorizeChange(viewer, targetId, claimedUserId);
    const { isArchived, ...fields } = changes;

    // Derive the unique key from the name and archive state. Retry if either changed after the read.
    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      const existing = await this.db.categoryTarget.findUnique({ where: { id: targetId } });
      if (!existing) throw new HttpError(404, 'Category target not found');
      const nextName = changes.name ?? existing.name;
      const archived = isArchived === undefined ? {} : { isArchived, archivedAt: isArchived ? (existing.archivedAt ?? now) : null };
      try {
        const updated = await this.db.categoryTarget.update({
          where: { id: targetId, name: existing.name, isArchived: existing.isArchived },
          data: { ...fields, ...archived, activeNameKey: (isArchived ?? existing.isArchived) ? null : targetNameKey(nextName) },
          include: withOwner,
        });
        return toTargetView(updated);
      } catch (err) {
        if (prismaCode(err) === 'P2002') throw duplicateName(nextName);
        if (prismaCode(err) !== 'P2025') throw err;
      }
    }
    throw new HttpError(409, 'This category target was changed by another request; try again');
  }

  async setSharing(viewer: Viewer, targetId: string, isShared: boolean, claimedUserId?: string) {
    const userId = await this.authorizeChange(viewer, targetId, claimedUserId);
    await this.db.categoryTarget.update({ where: { id: targetId }, data: { isShared } });
    return { id: targetId, kind: 'categoryTarget' as const, userId, isShared };
  }

  async createManualTransaction(userId: string, input: ManualTransactionCreateInput, today: Date = new Date()): Promise<TransactionView> {
    if (!(await this.db.user.findUnique({ where: { id: userId }, select: { id: true } }))) throw new HttpError(404, 'User not found');
    // RecordsService resolves the linked name only for viewers who may read the target.
    const target = input.categoryTargetId ? await ownActiveTarget(this.db, userId, input.categoryTargetId) : null;
    const matches = (await debtPaymentMatches(this.db, [userId])).get(userId);

    const row = await this.db.transaction.create({
      data: {
        userId,
        externalId: `manual:${randomUUID()}`,
        amountCents: input.amountCents,
        date: input.date ?? localIsoDay(today),
        description: input.description,
        category: input.category ?? null,
        categoryTargetId: target?.id ?? null,
        categorySource: target ? 'user' : null,
        isShared: input.isShared ?? false,
      },
    });
    // Only the owner gets here, and they may always read their own target.
    const { id, amountCents, currency, date, description, merchantName, category, pending, isShared } = row;
    return {
      id, userId, accountId: null, accountName: null, amountCents, currency, date, description, merchantName, category,
      categoryTargetId: target?.id ?? null, categoryTargetName: target?.name ?? null, splits: [], categorySource: target ? 'user' : null,
      spendingExclusion: spendingExclusion(row, matches), linkedDebtAccountId: null, linkedDebtName: null, debtLinkSource: null, recurringSeriesId: null, recurringCadence: null,
      pending, isShared, accountShared: false, isManual: true,
    };
  }

  async deleteManualTransaction(viewer: Viewer, transactionId: string, claimedUserId?: string): Promise<boolean> {
    const row = await this.db.transaction.findUnique({ where: { id: transactionId }, select: { userId: true, accountId: true, isShared: true } });
    if (!row?.userId || !mayChange(viewer, row.userId, row.isShared, claimedUserId, 'delete this transaction')) return false;
    if (row.accountId !== null) throw new HttpError(400, 'Synced bank transactions cannot be deleted manually');
    // A deleted payment no longer pays its debt: put back what it took off a manual balance first (unless that was typed in since).
    // Nor its recurring bill: that bill's last payment is worked out again without it.
    return this.db.$transaction(async (tx) => {
      await unlinkPayment(tx, transactionId, new Date(), null);
      const bill = await tx.transaction.findUnique({ where: { id: transactionId }, select: { recurringSeriesId: true } });
      const deleted = (await tx.transaction.deleteMany({ where: { id: transactionId, accountId: null } })).count > 0;
      if (bill?.recurringSeriesId) await refreshSeries(tx, [bill.recurringSeriesId]);
      return deleted;
    });
  }

  async getSummary(viewer: Viewer, opts: { scope?: Scope; asOf?: string; userId?: string } = {}, today: Date = new Date()): Promise<SpendingSummaryResponse> {
    const scope: Scope = opts.scope ?? 'household';
    if (viewer.kind === 'user' && opts.userId !== undefined && opts.userId !== viewer.userId) {
      throw new HttpError(403, 'You can only view your own spending summary');
    }
    const asOf = opts.asOf ?? localIsoDay(today);
    const bounds = periodBounds(asOf);
    const minDate = bounds.weekStart < bounds.monthStart ? bounds.weekStart : bounds.monthStart;
    const ownerFilter = viewer.kind === 'apiKey' ? opts.userId : undefined;

    const [ownerTargetRows, txns] = await Promise.all([
      // The cards, category matching and capacity use one snapshot of each visible target owner's rows.
      this.db.categoryTarget.findMany({
        where: { user: { categoryTargets: { some: visibleCategoryTargets(viewer, scope, ownerFilter) } } },
        include: withOwner,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.db.transaction.findMany({
        where: { AND: [visibleTransactions(viewer, scope, ownerFilter), { ...usdOnly, pending: false, date: { gte: minDate, lte: asOf } }] },
        select: {
          userId: true, accountId: true, amountCents: true, date: true, description: true, merchantName: true, category: true, categoryTargetId: true,
          categorySource: true, linkedDebtAccountId: true, splits: { select: { categoryTargetId: true, amountCents: true } },
          account: { select: { userId: true, connection: { select: { userId: true } } } },
        },
      }),
    ]);
    const ownerOf = (t: { userId: string | null; account: { userId: string | null; connection: { userId: string } } | null }) =>
      t.userId ?? t.account?.userId ?? t.account?.connection.userId ?? '';

    // Use each purchase owner's debt-payment rules, including those on their private debts. Transfers
    // and debt payments move money rather than spend it: they never count toward a category.
    const matchesByOwner = await debtPaymentMatches(this.db, [...new Set(txns.map(ownerOf))].filter(Boolean));
    const purchases = txns.flatMap((t) => {
      const ownerId = ownerOf(t);
      return spendingExclusion(t, matchesByOwner.get(ownerId)) === null ? [{ ...t, ownerId }] : [];
    });

    // An active target (including a private one) claims its category name before archived namesakes.
    const claimKey = (userId: string, name: string) => `${userId}\u0000${targetNameKey(name)}`;
    const nameClaims = new Map<string, string>();
    for (const row of [...ownerTargetRows].sort((a, b) => Number(a.isArchived) - Number(b.isArchived))) {
      if (!nameClaims.has(claimKey(row.userId, row.name))) nameClaims.set(claimKey(row.userId, row.name), row.id);
    }

    const summarize = (row: (typeof ownerTargetRows)[number]): CategoryTargetSummary => {
      const view = toTargetView(row);
      const { periodStart } = targetPeriod(bounds, view.cadence, 0, 0);
      const ownsName = nameClaims.get(claimKey(view.userId, view.name)) === view.id;
      let rawSpent = 0;
      for (const tx of purchases) {
        if (tx.date < periodStart) continue; // the query already caps dates at asOf
        // A split counts each line toward its own category.
        if (tx.splits.length > 0) {
          for (const line of tx.splits) if (line.categoryTargetId === view.id) rawSpent += line.amountCents;
          continue;
        }
        // Matching by name only for purchases nobody categorized (a cleared category stays cleared).
        const matchesName =
          tx.categoryTargetId === null && tx.categorySource === null && ownsName && tx.category !== null && !NOT_SPENDING.has(tx.category) &&
          tx.ownerId === view.userId && targetNameKey(tx.category) === targetNameKey(view.name);
        if (tx.categoryTargetId === view.id || matchesName) rawSpent += tx.amountCents;
      }
      return { ...view, ...targetPeriod(bounds, view.cadence, view.amountCents, rawSpent) };
    };

    const all = ownerTargetRows.filter((r) => isCategoryTargetVisible(viewer, scope, ownerFilter, r)).map(summarize);
    const targets = all.filter((t) => !t.isArchived);
    const capacityUserId = viewer.kind === 'user' ? viewer.userId : (opts.userId ?? null);
    // The capacity user's active targets are in the displayed snapshot in either scope.
    const capacityTargets = targets.filter((t) => t.userId === capacityUserId);
    const capacity = await this.computeCapacity(capacityUserId, viewer, asOf, localIsoDay(today), capacityTargets);
    return { asOf, scope, ...bounds, targets, archivedTargets: all.filter((t) => t.isArchived), totals: spendingTotals(targets), capacity };
  }

  /**
   * `userId`'s monthly money left for debt, as the Spending page shows it: their household-plan
   * paychecks already paying (or, with none entered, profile income after its estimated taxes) minus their active category targets' monthly equivalents minus their debts'
   * minimum payments (not those of cosigned debts somebody else pays, debts in another currency, or $0 debts never marked paid off), floored at 0. Read fresh on every call.
   */
  async debtCapacity(userId: string, today: Date = new Date()): Promise<SpendingCapacitySummary> {
    const active = await this.db.categoryTarget.findMany({ where: { userId, isArchived: false }, select: { cadence: true, amountCents: true } });
    const targets = active.map((t) => ({ monthlyEquivalentCents: monthlyEquivalentCents(t.cadence as TargetCadence, t.amountCents) }));
    const day = localIsoDay(today);
    return this.computeCapacity(userId, userViewer(userId), day, day, targets);
  }

  /** `asOf` is the day asked about and `today` the current one, both local calendar days. */
  private async computeCapacity(
    userId: string | null,
    viewer: Viewer,
    asOf: string,
    today: string,
    activeTargets: ReadonlyArray<{ monthlyEquivalentCents: number }>,
  ): Promise<SpendingCapacitySummary> {
    if (!userId) {
      return { userId: null, monthlyGrossIncomeCents: null, estimatedMonthlyTakeHomeCents: null, minimumDebtPaymentsCents: 0, activeTargetsMonthlyCents: 0, ...debtPaydownCapacity(null, 0, 0) };
    }
    const [profile, userDebts, paychecks] = await Promise.all([
      this.db.financialProfile.findUnique({ where: { userId } }),
      this.debts.listDebts(userId, isoDayToUtcDate(asOf, 12), viewer),
      this.db.planIncome.findMany({
        where: { userId, user: { planMembership: { is: { status: 'active' } } } },
        select: { netCents: true, payFrequency: true, anchorPayday: true, endsOn: true },
      }),
    ]);
    const monthlyGrossIncomeCents = profile?.incomeCents ?? null;
    const taxBps = profile ? effectiveStateTaxBps(profile.taxState, profile.taxRateOverrideBps) : null;
    const estimatedFromGross = () =>
      monthlyGrossIncomeCents === null ? null : estimateMonthlyAfterTaxCents(monthlyGrossIncomeCents, taxBps, asOf).monthlyNetCents;
    // Paychecks entered in the household plan are what really lands in the bank, so they beat the tax estimate.
    // With paychecks entered but none paying yet, take-home is 0 rather than that estimate: nobody earns the money yet.
    // The anchor is any payday, not a start date, so a day in the past counts the jobs that have started by today.
    const startedBy = asOf > today ? asOf : today;
    const isPaying = (p: (typeof paychecks)[number]) =>
      (p.endsOn === null || p.endsOn >= asOf) && hasStarted({ ...p, payFrequency: p.payFrequency as PlanPayFrequency }, startedBy);
    const estimatedMonthlyTakeHomeCents =
      paychecks.length === 0
        ? estimatedFromGross()
        : paychecks.filter(isPaying).reduce((sum, p) => sum + paycheckMonthlyCents(p.payFrequency, p.netCents), 0);
    const minimumDebtPaymentsCents = userDebts.filter(countsInTotals).reduce((sum, d) => sum + reservedMinimumCents(d), 0);
    const activeTargetsMonthlyCents = activeTargets.reduce((sum, t) => sum + t.monthlyEquivalentCents, 0);
    return {
      userId,
      monthlyGrossIncomeCents,
      estimatedMonthlyTakeHomeCents,
      minimumDebtPaymentsCents,
      activeTargetsMonthlyCents,
      ...debtPaydownCapacity(estimatedMonthlyTakeHomeCents, minimumDebtPaymentsCents, activeTargetsMonthlyCents),
    };
  }
}
