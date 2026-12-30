import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { Db } from '../db.js';
import { type BillInput, buildHouseholdPlan, currentPeriod, householdDebts, type PlanExtras, type PlanInput, whatIf } from '../domain/householdPlan.js';
import type { BonusAllocation, HouseholdPlanResponse, PlanFundKind, PlanPayFrequency, PlanStrategyId, WhatIfResult } from '../domain/householdPlanTypes.js';
import { API_KEY_VIEWER, ownedAccount, sharedAccount } from '../domain/ownership.js';
import { paidDebtId, type StoredDebtLink } from '../domain/categorization.js';
import { isUsd, usdOnly } from '../domain/currency.js';
import { linkedPayments } from '../domain/debtPayments.js';
import { addDays, addMonths, type RecurringCadence } from '../domain/recurring.js';
import { isIsoCalendarDay, localIsoDay, monthlyEquivalentCents, type TargetCadence } from '../domain/spending.js';
import { inHandCents, isSavingsSubtype, isSpendableDeposit } from '../domain/types.js';
import { HttpError } from './connectionService.js';
import type { DebtService } from './debtService.js';

const MAX_STORED_CENTS = 2_147_483_647;
const id = z.string().min(1).max(64);
const cents = z.number().int().min(0).max(MAX_STORED_CENTS);
const positiveCents = cents.min(1, 'Enter an amount above $0.00');
const name = z.string().trim().min(1, 'Enter a name').max(80);
/** A real day in a year the schedules can count through. */
const day = z.string().refine((s) => isIsoCalendarDay(s) && s >= '2000-01-01' && s <= '2199-12-31', 'Use a real date written YYYY-MM-DD');

export const planUpdateSchema = z.object({
  cushionCents: cents.optional(),
  extraDebtMonthlyCents: cents.optional(),
  strategyId: z.enum(['avalanche', 'snowball']).optional(),
  startDate: day.optional(),
});

export const incomeCreateSchema = z.object({
  label: name,
  netCents: positiveCents,
  payFrequency: z.enum(['WEEKLY', 'BIWEEKLY', 'SEMI_MONTHLY', 'MONTHLY']),
  anchorPayday: day,
  endsOn: day.nullable().optional(),
});
export const incomeUpdateSchema = incomeCreateSchema.partial();

export const fundCreateSchema = z.object({
  name,
  kind: z.enum(['tax', 'travel', 'car', 'home', 'emergency', 'other']),
  targetCents: positiveCents,
  dueDate: day.nullable().optional(),
  monthlyCents: cents,
});
export const fundUpdateSchema = fundCreateSchema.partial().extend({ isArchived: z.boolean().optional() });

export const fundEntrySchema = z.object({
  /** Above 0 = put in, below 0 = taken out. */
  amountCents: z.number().int().min(-MAX_STORED_CENTS).max(MAX_STORED_CENTS).refine((c) => c !== 0, 'Enter an amount'),
  /** Defaults to today. */
  date: day.optional(),
  note: z.string().trim().max(200).transform((s) => s || null).nullable().optional(),
});

const allocation = z.object({ kind: z.enum(['tax', 'debt', 'fund', 'fun', 'other']), label: name, amountCents: cents });
export const bonusCreateSchema = z.object({
  label: name,
  expectedNetCents: positiveCents,
  expectedOn: day,
  allocations: z.array(allocation).max(20).optional(),
});
export const bonusUpdateSchema = bonusCreateSchema.partial();

export const paydayCheckSchema = z.object({ periodStart: day, itemKey: z.string().min(1).max(200), done: z.boolean() });

const distinct = (ids: readonly string[]) => new Set(ids).size === ids.length;
export const whatIfSchema = z.object({
  removeDebts: z
    .array(z.object({ accountId: id, cashCostCents: cents }))
    .max(50)
    .refine((list) => distinct(list.map((d) => d.accountId)), 'List each debt once')
    .optional(),
  endIncomeIds: z.array(id).max(50).optional(),
  cutSpendingMonthlyCents: cents.optional(),
  extraDebtMonthlyCents: cents.optional(),
  lumpSumCents: cents.optional(),
});

const PLAN_ID = 'household';
const isDuplicate = (err: unknown) => (err as { code?: string } | null)?.code === 'P2002';
/** How far back a bill's own payments are read: enough for an annual one. */
const BILL_PAYMENT_DAYS = 400;
/** Enough to see whether the payment before the current one was made. */
const DEBT_PAYMENT_DAYS = 100;

const parseAllocations = (json: string) => JSON.parse(json) as BonusAllocation[];
const allocated = (allocations: readonly BonusAllocation[]) => allocations.reduce((s, a) => s + a.amountCents, 0);
const requireFits = (allocations: readonly BonusAllocation[], netCents: number) => {
  if (allocated(allocations) > netCents) throw new HttpError(400, 'The parts add up to more than the bonus');
};
/** Midnight at the end of a local day. */
const endOfLocalDay = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d + 1);
};

/**
 * The household plan (docs/household-plan.md): one plan its active members share, built on every read from the
 * records they shared. Anyone who isn't an active member learns only whether a plan exists.
 */
export class HouseholdPlanService {
  /** The last write queued; see `exclusive`. */
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly debts: DebtService,
  ) {}

  /**
   * Runs one plan write at a time, so what a write checks still holds when it saves. The unique keys on the plan
   * and on each checkmark decide any race between two server processes.
   */
  private exclusive<T>(write: () => Promise<T>): Promise<T> {
    const run = this.writes.then(write);
    this.writes = run.catch(() => undefined);
    return run;
  }

  private async requireActive(userId: string): Promise<void> {
    const member = await this.db.planMember.findUnique({ where: { userId } });
    if (member?.status !== 'active') throw new HttpError(403, 'Only members of the household plan can see or change it');
  }

  /** A write by an active member, answered with the plan as it then stands. */
  private async change(userId: string, now: Date, write: () => Promise<unknown>): Promise<HouseholdPlanResponse> {
    await this.exclusive(async () => {
      await this.requireActive(userId);
      await write();
    });
    return this.get(userId, now);
  }

  // ─── Reading ────────────────────────────────────────────────────────────────

  async get(userId: string, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    const member = await this.db.planMember.findUnique({ where: { userId } });
    if (member?.status !== 'active') {
      const planExists = (await this.db.planMember.count({ where: { status: 'active' } })) > 0;
      return { membership: member ? 'pending' : 'none', planExists, plan: null };
    }
    const { input, extras } = await this.load(userId, now);
    return { membership: 'active', planExists: true, plan: buildHouseholdPlan(input, extras) };
  }

  /** Reads the plan and the active members' shared records. Nothing here depends on `viewerId` but their own unshared count. */
  private async load(viewerId: string, now: Date): Promise<{ input: PlanInput; extras: PlanExtras }> {
    const today = localIsoDay(now);
    const [plan, memberRows] = await Promise.all([
      this.db.householdPlan.findUniqueOrThrow({ where: { id: PLAN_ID } }),
      this.db.planMember.findMany({ include: { user: { select: { displayName: true } } }, orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }] }),
    ]);
    const activeIds = memberRows.filter((m) => m.status === 'active').map((m) => m.userId);
    const byActive = { userId: { in: activeIds } };
    const oldestFirst = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];
    const sharedByActive: Prisma.AccountWhereInput = { AND: [{ isClosed: false }, sharedAccount, { OR: activeIds.map(ownedAccount) }] };

    const [sharedAccounts, debtViews, incomes, funds, bills, targets, checks, bonuses, yourUnsharedAccounts] = await Promise.all([
      this.db.account.findMany({
        where: sharedByActive,
        select: {
          id: true, name: true, type: true, subtype: true, currency: true, currentBalanceCents: true, availableBalanceCents: true, balanceAsOf: true, balanceReadAt: true,
          connection: { select: { institutionName: true, status: true, lastSyncedAt: true, user: { select: { displayName: true } } } },
        },
        orderBy: oldestFirst,
      }),
      this.debts.listVisibleDebts(API_KEY_VIEWER, 'household', now),
      this.db.planIncome.findMany({ where: byActive, include: { user: { select: { displayName: true } } }, orderBy: oldestFirst }),
      this.db.planFund.findMany({ where: { isArchived: false }, include: { entries: true }, orderBy: oldestFirst }),
      this.db.recurringSeries.findMany({ where: { ...byActive, isShared: true, status: 'active', nextDueDate: { not: null } }, orderBy: oldestFirst }),
      this.db.categoryTarget.findMany({ where: { ...byActive, isShared: true, isArchived: false }, orderBy: oldestFirst }),
      this.db.paydayCheck.findMany({ include: { user: { select: { displayName: true } } }, orderBy: oldestFirst }),
      this.db.planBonus.findMany({ orderBy: [{ expectedOn: 'asc' }, { id: 'asc' }] }),
      this.db.account.count({ where: { AND: [ownedAccount(viewerId), { ...usdOnly, isClosed: false, type: { in: ['depository', 'credit', 'loan'] } }, { NOT: sharedAccount }] } }),
    ]);

    const sharedIds = new Set(sharedAccounts.map((a) => a.id));
    // The plan is in US dollars: accounts and debts in another currency stay out of it.
    const accounts = sharedAccounts.filter(isUsd);
    const debts = debtViews.filter((d) => sharedIds.has(d.accountId) && isUsd(d)).sort((a, b) => (b.balanceOwedCents ?? 0) - (a.balanceOwedCents ?? 0) || (a.accountId < b.accountId ? -1 : 1));
    const ours = new Set(householdDebts(debts).map((d) => d.accountId));
    const deposits = accounts.filter(isSpendableDeposit);
    const isSavings = (a: { subtype: string | null }) => isSavingsSubtype(a.subtype);
    const checking = deposits.filter((a) => !isSavings(a));
    const total = (list: typeof accounts) => list.reduce((s, a) => s + inHandCents(a), 0);
    // Cards somebody else pays aren't the household's to watch or pay back.
    const cards = accounts.filter((a) => a.type === 'credit' && ours.has(a.id));
    const cardIds = new Set(cards.map((c) => c.id));
    const spendingIds = [...deposits.map((a) => a.id), ...cardIds];
    const hasFigure = (a: (typeof accounts)[number]) => a.currentBalanceCents !== null || (isSpendableDeposit(a) && a.availableBalanceCents !== null);
    // Accounts whose bank never sent a balance add nothing, so when they were read doesn't matter either.
    const checkingKnown = checking.filter(hasFigure);
    /** Every account whose balance is part of the plan. */
    const counted = accounts.filter((a) => deposits.includes(a) || ours.has(a.id));
    const isOld = (a: (typeof accounts)[number]) =>
      hasFigure(a) && a.balanceAsOf !== null && a.connection.lastSyncedAt !== null && a.balanceAsOf < a.connection.lastSyncedAt;
    /** Checking as last read from the bank, which can be well before the sync: anything ticked later may not be in it yet. */
    const checkingReadAt = checkingKnown.reduce((t, a) => Math.min(t, (a.balanceReadAt ?? a.balanceAsOf)?.getTime() ?? 0), Number.POSITIVE_INFINITY);
    const settled = (at: Date) => at.getTime() < checkingReadAt;

    const incomeInputs = incomes.map((i) => ({
      id: i.id, userId: i.userId, ownerDisplayName: i.user.displayName, label: i.label, netCents: i.netCents,
      payFrequency: i.payFrequency as PlanPayFrequency, anchorPayday: i.anchorPayday, endsOn: i.endsOn,
    }));
    const threeMonthsAgo = addMonths(`${today.slice(0, 7)}-01`, -3);
    const previousStart = currentPeriod(incomeInputs, today)?.previousStart ?? today;
    const since = [threeMonthsAgo, previousStart, plan.startDate < today ? plan.startDate : today].sort()[0]!;

    const [transactions, oldest, billPayments, debtPayments, cardsWithStart] = await Promise.all([
      this.db.transaction.findMany({
        where: { ...usdOnly, accountId: { in: spendingIds }, date: { gte: since, lte: today } },
        select: { accountId: true, amountCents: true, date: true, description: true, merchantName: true, category: true, linkedDebtAccountId: true, pending: true },
      }),
      this.db.transaction.aggregate({ where: { accountId: { in: spendingIds } }, _min: { date: true } }),
      this.db.transaction.findMany({
        where: { recurringSeriesId: { in: bills.map((b) => b.id) }, pending: false, date: { gte: addDays(today, -BILL_PAYMENT_DAYS) } },
        select: { recurringSeriesId: true, accountId: true, amountCents: true, date: true, description: true, merchantName: true, category: true, linkedDebtAccountId: true, categoryTargetId: true },
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
      }),
      this.db.transaction.findMany({
        where: { ...usdOnly, linkedDebtAccountId: { in: [...ours] }, date: { gte: addDays(today, -DEBT_PAYMENT_DAYS) } },
        select: { linkedDebtAccountId: true, accountId: true, amountCents: true, date: true },
      }),
      Promise.all(cards.map(async (c) => ({
        accountId: c.id, name: c.name, ownerDisplayName: c.connection.user.displayName, balanceCents: c.currentBalanceCents ?? 0,
        startBalanceCents: c.currentBalanceCents === null ? null : await this.startBalance(c.id, plan.startDate),
      }))),
    ]);
    // A link to a debt that isn't shared must not show, not even through a total.
    const sharedLink = (t: StoredDebtLink) => {
      const debtId = paidDebtId(t);
      return debtId !== null && sharedIds.has(debtId) ? debtId : null;
    };

    const input: PlanInput = {
      today,
      startDate: plan.startDate,
      cushionCents: plan.cushionCents,
      extraDebtMonthlyCents: plan.extraDebtMonthlyCents,
      strategyId: plan.strategyId as PlanStrategyId,
      incomes: incomeInputs,
      checkingCents: checkingKnown.length === 0 ? null : total(checkingKnown),
      checkingShared: checking.length > 0,
      savingsCents: total(deposits.filter(isSavings)),
      funds: funds.map((f) => {
        const sum = (entries: typeof f.entries) => entries.reduce((s, e) => s + e.amountCents, 0);
        return {
          id: f.id, name: f.name, kind: f.kind as PlanFundKind, targetCents: f.targetCents, dueDate: f.dueDate, monthlyCents: f.monthlyCents,
          savedCents: sum(f.entries),
          // Money put in by hand counts as held at once; ticked and taken-out money once the balance shows it.
          settledSavedCents: sum(f.entries.filter((e) => settled(e.createdAt) || (e.amountCents > 0 && e.paydayCheckId === null))),
        };
      }),
      bills: bills.map((b): BillInput => ({
        id: b.id, payee: b.payee, cadence: b.cadence as RecurringCadence, expectedAmountCents: b.expectedAmountCents, amountToleranceCents: b.amountToleranceCents,
        lastPaidDate: b.lastPaidDate, lastPaidCents: b.lastPaidCents, nextDueDate: b.nextDueDate!,
        payments: billPayments.filter((p) => p.recurringSeriesId === b.id).map(({ recurringSeriesId: _, ...p }) => ({ ...p, linkedDebtAccountId: sharedLink(p) })),
      })),
      debts: debts.map((d) => ({
        ...d,
        payments: linkedPayments(debtPayments.filter((p) => p.linkedDebtAccountId === d.accountId), d.accountId),
      })),
      targets: targets.map((t) => ({ id: t.id, monthlyCents: monthlyEquivalentCents(t.cadence as TargetCadence, t.amountCents) })),
      checks: checks.map((c) => ({
        periodStart: c.periodStart, itemKey: c.itemKey, amountCents: c.amountCents, doneBy: c.user.displayName, day: localIsoDay(c.createdAt), settled: settled(c.createdAt),
      })),
      cards: cardsWithStart,
      transactions: transactions.map((t) => ({ ...t, accountId: t.accountId!, onCard: cardIds.has(t.accountId!), linkedDebtAccountId: sharedLink(t) })),
      dataSince: oldest._min.date,
      staleBanks: [...new Set(accounts.filter((a) => a.connection.status !== 'active').map((a) => a.connection.institutionName))],
      missingBalances: counted.filter((a) => !hasFigure(a)).map((a) => a.name),
      oldBalances: counted.filter(isOld).map((a) => a.name),
    };
    return {
      input,
      extras: {
        members: memberRows.map((m) => ({ userId: m.userId, displayName: m.user.displayName, status: m.status === 'active' ? 'active' : 'pending' })),
        bonuses: bonuses.map((b) => {
          const allocations = parseAllocations(b.allocationsJson);
          return { id: b.id, label: b.label, expectedNetCents: b.expectedNetCents, expectedOn: b.expectedOn, allocations, unallocatedCents: b.expectedNetCents - allocated(allocations) };
        }),
        yourUnsharedAccounts,
      },
    };
  }

  /** A card's balance when the plan started: the last one recorded by the end of that day, else the first after it. */
  private async startBalance(accountId: string, startDate: string): Promise<number | null> {
    const end = endOfLocalDay(startDate);
    const known = { accountId, currentCents: { not: null } };
    const found =
      (await this.db.balanceSnapshot.findFirst({ where: { ...known, capturedAt: { lt: end } }, orderBy: [{ capturedAt: 'desc' }, { id: 'desc' }] })) ??
      (await this.db.balanceSnapshot.findFirst({ where: { ...known, capturedAt: { gte: end } }, orderBy: [{ capturedAt: 'asc' }, { id: 'asc' }] }));
    return found?.currentCents ?? null;
  }

  async whatIf(userId: string, body: z.infer<typeof whatIfSchema>, now: Date = new Date()): Promise<WhatIfResult> {
    await this.requireActive(userId);
    const { input } = await this.load(userId, now);
    const debtIds = new Set(householdDebts(input.debts).map((d) => d.accountId));
    if (body.removeDebts?.some((d) => !debtIds.has(d.accountId))) throw new HttpError(404, 'Debt not found in the plan');
    if (body.endIncomeIds?.some((i) => !input.incomes.some((income) => income.id === i))) throw new HttpError(404, 'Income not found');
    return whatIf(input, body);
  }

  // ─── Members ────────────────────────────────────────────────────────────────

  /** Starts the plan (the first person becomes an active member) or asks to join the one that exists. Asking again changes nothing. */
  async join(userId: string, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    if (!(await this.db.user.findUnique({ where: { id: userId }, select: { id: true } }))) throw new HttpError(404, 'User not found');
    await this.exclusive(async () => {
      // Read before the members: a plan somebody starts in between then has an active member.
      const abandoned = await this.db.householdPlan.findUnique({ where: { id: PLAN_ID }, select: { createdAt: true } });
      if ((await this.db.planMember.count({ where: { status: 'active' } })) === 0) {
        try {
          await this.db.$transaction(async (tx) => {
            // Left over from a plan every member has left. Nobody can approve a newcomer to it, so they don't get to see it.
            if (abandoned) await tx.householdPlan.deleteMany({ where: abandoned });
            // Of two people starting it at once, the row's fixed id lets only one through.
            await tx.householdPlan.create({ data: { id: PLAN_ID, startDate: localIsoDay(now) } });
            await tx.planFund.deleteMany();
            await tx.planBonus.deleteMany();
            await tx.paydayCheck.deleteMany();
            await tx.planMember.upsert({ where: { userId }, create: { userId, status: 'active' }, update: { status: 'active' } });
          });
          return;
        } catch (err) {
          if (!isDuplicate(err)) throw err;
        }
      }
      await this.db.planMember.create({ data: { userId, status: 'pending' } }).catch((err: unknown) => {
        if (!isDuplicate(err)) throw err;
      });
    });
    return this.get(userId, now);
  }

  approve(userId: string, memberId: string, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    return this.change(userId, now, async () => {
      const { count } = await this.db.planMember.updateMany({ where: { userId: memberId }, data: { status: 'active' } });
      if (count === 0) throw new HttpError(404, 'Nobody with that id asked to join');
    });
  }

  /** Leaves the plan or takes back a request; an active member may also refuse someone's pending request. */
  removeMember(userId: string, memberId: string): Promise<void> {
    return this.exclusive(async () => {
      if (memberId !== userId) await this.requireActive(userId);
      const own = memberId === userId;
      const { count } = await this.db.planMember.deleteMany({ where: { userId: memberId, ...(own ? {} : { status: 'pending' }) } });
      if (count > 0) return;
      if (!own && (await this.db.planMember.findUnique({ where: { userId: memberId } }))) throw new HttpError(403, 'Members can only leave the plan themselves');
      throw new HttpError(404, 'Plan member not found');
    });
  }

  // ─── Settings, incomes, funds and bonuses ───────────────────────────────────

  update(userId: string, changes: z.infer<typeof planUpdateSchema>, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    return this.change(userId, now, async () => {
      if (changes.startDate !== undefined && changes.startDate > localIsoDay(now)) throw new HttpError(400, "The start date can't be in the future");
      await this.db.householdPlan.update({ where: { id: PLAN_ID }, data: changes });
    });
  }

  addIncome(userId: string, input: z.infer<typeof incomeCreateSchema>, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    return this.change(userId, now, () => this.db.planIncome.create({ data: { userId, ...input } }));
  }

  /** 404 unless the income is in the plan, 403 unless it is `userId`'s. */
  private async requireOwnIncome(userId: string, incomeId: string) {
    const income = await this.db.planIncome.findUnique({ where: { id: incomeId }, select: { userId: true, user: { select: { planMembership: { select: { status: true } } } } } });
    if (income?.user.planMembership?.status !== 'active') throw new HttpError(404, 'Income not found');
    if (income.userId !== userId) throw new HttpError(403, 'Only its owner can change this income');
  }

  updateIncome(userId: string, incomeId: string, changes: z.infer<typeof incomeUpdateSchema>, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    return this.change(userId, now, async () => {
      await this.requireOwnIncome(userId, incomeId);
      await this.db.planIncome.update({ where: { id: incomeId }, data: changes });
    });
  }

  removeIncome(userId: string, incomeId: string): Promise<void> {
    return this.exclusive(async () => {
      await this.requireActive(userId);
      await this.requireOwnIncome(userId, incomeId);
      await this.db.planIncome.deleteMany({ where: { id: incomeId } });
    });
  }

  addFund(userId: string, input: z.infer<typeof fundCreateSchema>, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    return this.change(userId, now, () => this.db.planFund.create({ data: input }));
  }

  updateFund(userId: string, fundId: string, changes: z.infer<typeof fundUpdateSchema>, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    return this.change(userId, now, async () => {
      const { count } = await this.db.planFund.updateMany({ where: { id: fundId }, data: changes });
      if (count === 0) throw new HttpError(404, 'Fund not found');
    });
  }

  addFundEntry(userId: string, fundId: string, input: z.infer<typeof fundEntrySchema>, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    return this.change(userId, now, async () => {
      const today = localIsoDay(now);
      const { amountCents, date = today, note = null } = input;
      const fund = await this.db.planFund.findUnique({ where: { id: fundId }, include: { entries: { select: { amountCents: true } } } });
      if (!fund) throw new HttpError(404, 'Fund not found');
      if (fund.isArchived) throw new HttpError(400, 'That fund is archived; restore it first');
      if (date > today) throw new HttpError(400, "The date can't be in the future");
      const saved = fund.entries.reduce((s, e) => s + e.amountCents, 0);
      if (amountCents < 0 && saved + amountCents < 0) throw new HttpError(400, "That is more than the fund holds");
      await this.db.planFundEntry.create({ data: { fundId, amountCents, date, note, createdAt: now } });
    });
  }

  addBonus(userId: string, input: z.infer<typeof bonusCreateSchema>, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    return this.change(userId, now, async () => {
      const { allocations = [], ...bonus } = input;
      requireFits(allocations, bonus.expectedNetCents);
      await this.db.planBonus.create({ data: { ...bonus, allocationsJson: JSON.stringify(allocations) } });
    });
  }

  updateBonus(userId: string, bonusId: string, changes: z.infer<typeof bonusUpdateSchema>, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    return this.change(userId, now, async () => {
      const bonus = await this.db.planBonus.findUnique({ where: { id: bonusId } });
      if (!bonus) throw new HttpError(404, 'Bonus not found');
      const { allocations, ...fields } = changes;
      requireFits(allocations ?? parseAllocations(bonus.allocationsJson), fields.expectedNetCents ?? bonus.expectedNetCents);
      await this.db.planBonus.update({ where: { id: bonusId }, data: { ...fields, ...(allocations ? { allocationsJson: JSON.stringify(allocations) } : {}) } });
    });
  }

  removeBonus(userId: string, bonusId: string): Promise<void> {
    return this.exclusive(async () => {
      await this.requireActive(userId);
      const { count } = await this.db.planBonus.deleteMany({ where: { id: bonusId } });
      if (count === 0) throw new HttpError(404, 'Bonus not found');
    });
  }

  // ─── The payday list ────────────────────────────────────────────────────────

  /**
   * Ticks or unticks an item on the current payday list. A fund's tick and its fund entry are saved, and removed,
   * together. Saying what is already so changes nothing.
   */
  setCheck(userId: string, input: z.infer<typeof paydayCheckSchema>, now: Date = new Date()): Promise<HouseholdPlanResponse> {
    const { periodStart, itemKey, done } = input;
    return this.change(userId, now, async () => {
      const loaded = await this.load(userId, now);
      const plan = buildHouseholdPlan(loaded.input, loaded.extras);
      if (plan.period?.start !== periodStart) throw new HttpError(409, 'The pay period has changed; reload to see the current list');
      const item = plan.payday.find((i) => i.key === itemKey);
      if (!item) throw new HttpError(404, "That isn't on the payday list; reload to see the current one");
      if (item.paidByBank) {
        if (done) return;
        throw new HttpError(409, "The bank shows this as paid, so it can't be unticked");
      }
      if (!done) {
        await this.db.$transaction(async (tx) => {
          const check = await tx.paydayCheck.findUnique({ where: { periodStart_itemKey: { periodStart, itemKey } } });
          if (!check) return;
          await tx.paydayCheck.deleteMany({ where: { id: check.id } });
          await tx.planFundEntry.deleteMany({ where: { paydayCheckId: check.id } });
        });
        return;
      }
      if (item.done) return;
      try {
        await this.db.$transaction(async (tx) => {
          const check = await tx.paydayCheck.create({ data: { periodStart, itemKey, amountCents: item.amountCents, userId, createdAt: now } });
          if (item.kind === 'fund') {
            await tx.planFundEntry.create({
              data: { fundId: itemKey.slice('fund:'.length), amountCents: item.amountCents, date: localIsoDay(now), paydayCheckId: check.id, createdAt: now },
            });
          }
        });
      } catch (err) {
        // Somebody else ticked it first.
        if (!isDuplicate(err)) throw err;
      }
    });
  }
}
