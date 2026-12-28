import { DEBT_ORDERS, type DebtOrderId, STRATEGY_TEMPLATES } from '../simulation/strategies.js';
import { type AprBalance, splitByApr } from './aprs.js';
import type { NormalizedApr } from './types.js';

/**
 * The Debt Payoff page's payment plan: a deterministic month-by-month schedule over the debts as
 * they stand today, one per payoff strategy. Each month every debt gets its minimum (never more
 * than it owes), and the rest of a fixed monthly budget (the starting minimums plus the extra) goes
 * to the debts in the strategy's order, so a paid-off debt's money rolls on to the next one.
 *
 * A card whose bank reports separate balances (purchases, a transfer, a cash advance) is charged
 * each balance's own APR. Its minimum goes to the lowest APR first and anything above it to the
 * highest, as in the simulation (`pay` in src/simulation/debts.ts). For the part above the minimum
 * that is US law: Regulation Z, 12 CFR 1026.53(a),
 * https://www.consumerfinance.gov/rules-policy/regulations/1026/53. The rule leaves the minimum to
 * the issuer (comment 53(a)-1), so lowest first is an assumption, the cautious one. The bank gives
 * no end date for a promo rate, so a 0% balance stays at 0% for the whole plan.
 *
 * This is not the Monte Carlo engine (src/simulation/engine.ts): it reuses the engine's debt orders
 * (src/simulation/strategies.ts) without changing them, and answers "what do I pay this month?".
 * Pure, with no server imports, so the web fakes compute plans the same way.
 */

/** Strategies a payment plan can follow: the engine's strategies that only rank debts. */
export const PAYOFF_STRATEGY_IDS = ['avalanche', 'snowball', 'minimums-only'] as const;
export type PayoffStrategyId = (typeof PAYOFF_STRATEGY_IDS)[number];
/** Used until the user activates one. */
export const DEFAULT_PAYOFF_STRATEGY: PayoffStrategyId = 'avalanche';

/** How each strategy ranks debts for the money above minimums; null = none goes above minimums. */
const ORDER_OF: Record<PayoffStrategyId, DebtOrderId | null> = {
  avalanche: 'avalanche',
  snowball: 'snowball',
  'minimums-only': null,
};

export const isPayoffStrategyId = (id: string): id is PayoffStrategyId => (PAYOFF_STRATEGY_IDS as readonly string[]).includes(id);

/** Label and description, shared with the simulation's strategy list. */
export function payoffStrategyInfo(id: PayoffStrategyId): { id: PayoffStrategyId; label: string; description: string } {
  const t = STRATEGY_TEMPLATES.find((s) => s.id === id);
  if (!t) throw new Error(`Unknown strategy ${id}`);
  return { id, label: t.label, description: t.description };
}

/** Months simulated at most: 50 years. A plan that isn't done by then never finishes at this rate. */
export const MAX_PLAN_MONTHS = 600;

export interface PlanDebt {
  accountId: string;
  /** Owed today, in cents; 0 or less means nothing to pay. */
  balanceCents: number;
  aprBps: number;
  minimumPaymentCents: number;
  /** The balance split by APR, adding up to `balanceCents`. Omitted: all of it charges `aprBps`. */
  parts?: readonly AprBalance[];
}

const partsOf = (d: PlanDebt): readonly AprBalance[] => d.parts ?? [{ aprBps: d.aprBps, balanceCents: d.balanceCents }];

/** The highest APR any of the debt's remaining balances charges: the one money above the minimum pays down. */
const topAprBps = (d: PlanDebt) => partsOf(d).reduce<number | null>((top, p) => (p.balanceCents > 0 && (top === null || p.aprBps > top) ? p.aprBps : top), null) ?? d.aprBps;

/** The debt after a payment: up to its minimum off the lowest APR first, the rest off the highest. */
export function afterPayment(d: PlanDebt, cents: number): PlanDebt {
  const balanceCents = Math.max(0, d.balanceCents - cents);
  if (!d.parts) return { ...d, balanceCents };
  const parts = [...d.parts].sort((a, b) => a.aprBps - b.aprBps).map((p) => ({ ...p }));
  const take = (from: typeof parts, amount: number) => {
    for (const p of from) {
      const x = Math.min(amount, p.balanceCents);
      p.balanceCents -= x;
      amount -= x;
    }
  };
  const minimum = Math.min(cents, Math.max(0, d.minimumPaymentCents));
  take(parts, minimum);
  take([...parts].reverse(), cents - minimum);
  return { ...d, balanceCents, parts: parts.filter((p) => p.balanceCents > 0) };
}

/** The debt a month later, with interest added to each of its balances. */
export function afterInterest(d: PlanDebt): PlanDebt {
  const parts = partsOf(d).map((p) => ({ ...p, balanceCents: p.balanceCents + monthlyInterest(p.balanceCents, p.aprBps) }));
  return { ...d, balanceCents: parts.reduce((s, p) => s + p.balanceCents, 0), ...(d.parts ? { parts } : {}) };
}

/** Monthly interest on a balance at an APR, rounded to the cent (as the engine does). */
const monthlyInterest = (balanceCents: number, aprBps: number) => Math.round((balanceCents * aprBps) / 120_000);

const byId = (a: { accountId: string }, b: { accountId: string }) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0);

/**
 * One month's payments: each debt's minimum (capped at what it owes), then the rest of
 * `budgetCents` to the debts in the strategy's order, each up to what it owes. Avalanche goes
 * balance by balance: once a card's high-APR part is covered, the money moves to the next highest
 * APR anywhere, not to the same card's 0% transfer. Returns cents per account id. Money no debt can
 * take (everything is paid off) is left over.
 */
export function allocatePayments(debts: readonly PlanDebt[], budgetCents: number, strategy: PayoffStrategyId): Map<string, number> {
  const pay = new Map<string, number>();
  const owing = debts.filter((d) => d.balanceCents > 0);
  let left = Math.max(0, budgetCents);
  for (const d of owing) {
    const p = Math.min(d.balanceCents, Math.max(0, d.minimumPaymentCents), left);
    pay.set(d.accountId, p);
    left -= p;
  }
  for (const { accountId, roomCents } of extraOrder(owing, pay, strategy)) {
    if (left <= 0) break;
    const more = Math.min(left, roomCents);
    pay.set(accountId, (pay.get(accountId) ?? 0) + more);
    left -= more;
  }
  for (const d of debts) if (!pay.has(d.accountId)) pay.set(d.accountId, 0);
  return pay;
}

/** Where money above the minimums goes, in order, and how much each place can take once the minimums are paid. */
function extraOrder(owing: readonly PlanDebt[], minimums: ReadonlyMap<string, number>, strategy: PayoffStrategyId): Array<{ accountId: string; roomCents: number }> {
  if (strategy !== 'avalanche') {
    return (strategyOrder(owing, strategy) ?? []).map((d) => ({ accountId: d.accountId, roomCents: d.balanceCents - (minimums.get(d.accountId) ?? 0) }));
  }
  // One entry per balance. Ties go by the whole debt, as in strategyOrder.
  const balances = owing.flatMap((d) =>
    partsOf(afterPayment(d, minimums.get(d.accountId) ?? 0)).map((p) => ({ accountId: d.accountId, balanceCents: d.balanceCents, aprBps: p.aprBps, minimumPaymentCents: 0, roomCents: p.balanceCents })),
  );
  return strategyOrder(balances, strategy)!;
}

/**
 * The debts still owed, in the order a strategy sends money above the minimums to them (the first is
 * the current target); null for a strategy that pays only minimums.
 * A card ranks at the highest APR it still has a balance on, as in the simulation.
 */
export function strategyOrder<D extends PlanDebt>(debts: readonly D[], strategy: PayoffStrategyId): D[] | null {
  const orderId = ORDER_OF[strategy];
  if (orderId === null) return null;
  const { compare } = DEBT_ORDERS[orderId];
  return debts.filter((d) => d.balanceCents > 0).sort((a, b) => compare(forOrdering(a), forOrdering(b)) || byId(a, b));
}

const forOrdering = (d: PlanDebt) => ({ accountId: d.accountId, balanceCents: d.balanceCents, aprBps: topAprBps(d), isMortgage: false });

/** The monthly budget a plan keeps paying: today's minimums on what is owed, plus the extra. */
export function planBudgetCents(debts: readonly PlanDebt[], extraCents: number): number {
  return debts.reduce((s, d) => s + (d.balanceCents > 0 ? Math.max(0, d.minimumPaymentCents) : 0), 0) + Math.max(0, extraCents);
}

export interface PlanOutcome {
  /** This month's payment per account id. */
  firstMonth: Map<string, number>;
  /** Months until everything is paid (1 = this month); null if not within MAX_PLAN_MONTHS. */
  months: number | null;
  /** Interest paid over the plan; null if it never finishes. */
  totalInterestCents: number | null;
  /** Month (1 = this month) each debt is paid off; null if not within MAX_PLAN_MONTHS. */
  paidOffMonth: Map<string, number | null>;
}

/**
 * Follows a strategy month by month: pay at the start of the month (from today's balances), then
 * interest accrues on what is left. Minimums-only pays only minimums, so nothing rolls over.
 */
export function simulatePlan(debts: readonly PlanDebt[], extraCents: number, strategy: PayoffStrategyId): PlanOutcome {
  const budget = strategy === 'minimums-only' ? Number.POSITIVE_INFINITY : planBudgetCents(debts, extraCents);
  let state = debts.map((d): PlanDebt => ({ ...d, balanceCents: Math.max(0, d.balanceCents) }));
  const paidOffMonth = new Map<string, number | null>(debts.map((d) => [d.accountId, d.balanceCents > 0 ? null : 0]));
  let firstMonth: Map<string, number> | null = null;
  let interest = 0;
  let months: number | null = state.every((d) => d.balanceCents === 0) ? 0 : null;

  for (let m = 1; m <= MAX_PLAN_MONTHS && months === null; m++) {
    const pay = allocatePayments(state, budget, strategy);
    firstMonth ??= pay;
    state = state.map((d) => {
      if (d.balanceCents === 0) return d;
      const paid = afterPayment(d, pay.get(d.accountId) ?? 0);
      if (paid.balanceCents === 0) {
        paidOffMonth.set(d.accountId, m);
        return paid;
      }
      const next = afterInterest(paid);
      interest += next.balanceCents - paid.balanceCents;
      return next;
    });
    if (state.every((d) => d.balanceCents === 0)) months = m;
  }
  return {
    firstMonth: firstMonth ?? allocatePayments(state, budget, strategy),
    months,
    totalInterestCents: months === null ? null : interest,
    paidOffMonth,
  };
}

/** "2026-12" plus `months - 1` months: the calendar month a plan's month `months` falls in. */
export function planMonth(startMonth: string, months: number): string {
  const [y, m] = startMonth.split('-').map(Number) as [number, number];
  const index = y * 12 + (m - 1) + Math.max(0, months - 1);
  return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
}

/** The extra used: the override when one is set, otherwise what the profile leaves (0 when unknown). */
export const effectiveExtraCents = (derivedCents: number | null, overrideCents: number | null) => overrideCents ?? derivedCents ?? 0;

// ─── The plan as the API returns it ───────────────────────────────────────────

/** What a debt's terms need to say to plan its payoff. */
export interface PlanTerms {
  accountId: string;
  balanceOwedCents: number | null;
  aprBps: number | null;
  /** 'manual' when the owner typed the APR: it then replaces every rate the bank reports. */
  aprSource?: 'provider' | 'manual' | null;
  /** The bank's per-balance APRs. */
  aprs?: readonly NormalizedApr[];
  minimumPaymentCents: number | null;
}

/** A debt as the plan pays it off. The bank's APR covers whatever its per-balance APRs don't. */
export function toPlanDebt(d: PlanTerms): PlanDebt {
  const balanceCents = Math.max(0, d.balanceOwedCents ?? 0);
  const aprBps = d.aprBps ?? 0;
  const parts = d.aprSource === 'manual' ? [] : splitByApr(balanceCents, aprBps, d.aprs ?? []);
  return {
    accountId: d.accountId,
    balanceCents,
    aprBps,
    minimumPaymentCents: Math.max(0, d.minimumPaymentCents ?? 0),
    ...(parts.length > 0 ? { parts } : {}),
  };
}

/** What the plan needs from a debt (a DebtView from src/services/debtService.ts fits). */
export interface PlanDebtInput extends PlanTerms {
  userId: string;
  ownerDisplayName: string;
  name: string;
  /** Shared with the household on its own, or through its bank. */
  isShared: boolean;
  connectionShared: boolean;
  missing: ReadonlyArray<'apr' | 'minimumPayment' | 'dueDate'>;
  /** Its balance reached 0 (src/domain/debtPayments.ts): its minimum rolls on to the next target. */
  paidOff?: boolean;
  /** Paid-this-cycle status from payments linked to the debt. */
  paidThisCycle?: boolean;
  paidThisCycleCents?: number;
  cycleStart?: string;
  cycleEnd?: string;
}

/**
 * The minimum to set aside for a debt when working out the extra. A debt at $0 that was never marked
 * paid off needs none: the plan pays nothing on it and rolls nothing over from it. A paid-off debt's
 * minimum still comes off, because `buildPayoffPlan` adds it back as the money that rolls over. An
 * unknown balance may still be owed, so its minimum is kept.
 */
export function reservedMinimumCents(d: Pick<PlanDebtInput, 'balanceOwedCents' | 'minimumPaymentCents' | 'paidOff'>): number {
  const needed = d.paidOff === true || d.balanceOwedCents === null || d.balanceOwedCents > 0;
  return needed ? Math.max(0, d.minimumPaymentCents ?? 0) : 0;
}

/** Where the derived extra comes from (SpendingService's debt-paydown capacity for the plan's owner). */
export interface ExtraSources {
  monthlyGrossIncomeCents: number | null;
  /** The profile income after its estimated taxes: the income the extra is derived from. */
  estimatedMonthlyTakeHomeCents: number | null;
  activeTargetsMonthlyCents: number;
  /** The owner's debts' minimums, without those of $0 debts never marked paid off (`reservedMinimumCents`). */
  minimumDebtPaymentsCents: number;
  /** Income minus targets minus minimums, floored at 0; null without a profile income. */
  remainingDebtPaydownCapacityCents: number | null;
  overCommittedCents: number;
}

export interface PayoffStrategyComparison {
  id: PayoffStrategyId;
  label: string;
  description: string;
  isActive: boolean;
  /** Months until every debt is paid; null if not within MAX_PLAN_MONTHS. */
  monthsToDebtFree: number | null;
  /** YYYY-MM of the last payment; null if never. */
  debtFreeMonth: string | null;
  totalInterestCents: number | null;
}

export interface PayoffPlanDebt {
  accountId: string;
  userId: string;
  ownerDisplayName: string;
  /** The plan owner's own debt (the rest are other members' shared debts). */
  isOwn: boolean;
  /** The owner's sharing switch, and whether its whole bank is shared. */
  isShared: boolean;
  connectionShared: boolean;
  name: string;
  /** Null when the bank never sent one: the plan's totals then count it as 0. */
  balanceOwedCents: number | null;
  aprBps: number | null;
  minimumPaymentCents: number | null;
  /** What to pay this month under the active strategy, from today's balance. */
  recommendedPaymentCents: number;
  /** The part of the recommended payment above the minimum. */
  aboveMinimumCents: number;
  /** YYYY-MM this debt is paid off under the active strategy; null if not within MAX_PLAN_MONTHS. */
  payoffMonth: string | null;
  missing: Array<'apr' | 'minimumPayment' | 'dueDate'>;
  /** Its balance reached 0: its minimum now goes to `minimumRollsTo`. */
  paidOff: boolean;
  /** The debt a paid-off debt's minimum goes to under the active strategy (the current target); null otherwise. */
  minimumRollsTo: { accountId: string; name: string } | null;
  /** Payments linked to it within the payment cycle (`cycleStart`..`cycleEnd`, YYYY-MM-DD). */
  paidThisCycle: boolean;
  paidThisCycleCents: number;
  cycleStart: string | null;
  cycleEnd: string | null;
}

export interface PayoffPlanView {
  userId: string;
  scope: 'personal' | 'household';
  /** The day the plan was computed for (YYYY-MM-DD); its month is plan month 1. */
  asOf: string;
  activeStrategyId: PayoffStrategyId;
  /** False until the user activates a strategy; until then the plan follows DEFAULT_PAYOFF_STRATEGY. */
  strategyChosen: boolean;
  extra: ExtraSources & {
    /** Derived from the profile: `remainingDebtPaydownCapacityCents`. */
    derivedCents: number | null;
    overrideCents: number | null;
    /** What the plan uses: the override if set, else the derived amount, else 0. */
    effectiveCents: number;
  };
  totalOwedCents: number;
  /**
   * Paid-off debts' minimums, which keep going toward debt like the extra does: the active strategy
   * sends them to its current target (`minimumRollsTo` on each paid-off debt).
   */
  rolledOverMinimumsCents: number;
  /**
   * What the plan pays each month: minimums on what is owed, plus paid-off debts' minimums, plus the
   * extra. Minimums-only pays neither of the last two, so there it is `totalRecommendedCents`.
   */
  monthlyBudgetCents: number;
  totalRecommendedCents: number;
  strategies: PayoffStrategyComparison[];
  debts: PayoffPlanDebt[];
}

export interface BuildPlanInput {
  userId: string;
  scope: 'personal' | 'household';
  asOf: string;
  debts: readonly PlanDebtInput[];
  sources: ExtraSources;
  /** Stored strategy; null (or one no longer offered) = not chosen. */
  strategyId: string | null;
  overrideCents: number | null;
}

/** Builds the plan from today's balances. Called on every read, so it always follows the latest balances. */
export function buildPayoffPlan(input: BuildPlanInput): PayoffPlanView {
  const chosen = input.strategyId !== null && isPayoffStrategyId(input.strategyId) ? input.strategyId : null;
  const active = chosen ?? DEFAULT_PAYOFF_STRATEGY;
  const derivedCents = input.sources.remainingDebtPaydownCapacityCents;
  const effectiveCents = effectiveExtraCents(derivedCents, input.overrideCents);
  const planDebts: PlanDebt[] = input.debts.map(toPlanDebt);
  // A paid-off debt's minimum doesn't disappear from the budget: it rolls on to the next target.
  const rolledOverMinimumsCents = input.debts.reduce(
    (s, d) => s + (d.paidOff && Math.max(0, d.balanceOwedCents ?? 0) === 0 ? Math.max(0, d.minimumPaymentCents ?? 0) : 0),
    0,
  );
  const planExtraCents = effectiveCents + rolledOverMinimumsCents;
  const startMonth = input.asOf.slice(0, 7);
  const month = (m: number | null) => (m === null ? null : planMonth(startMonth, m));
  const outcomes = new Map(PAYOFF_STRATEGY_IDS.map((id) => [id, simulatePlan(planDebts, planExtraCents, id)] as const));
  const plan = outcomes.get(active)!;
  const targetId = strategyOrder(planDebts, active)?.[0]?.accountId ?? null;
  const target = input.debts.find((d) => d.accountId === targetId) ?? null;

  const debts = input.debts.map((d): PayoffPlanDebt => {
    const recommended = plan.firstMonth.get(d.accountId) ?? 0;
    const balance = Math.max(0, d.balanceOwedCents ?? 0);
    const minimum = Math.min(balance, Math.max(0, d.minimumPaymentCents ?? 0));
    return {
      accountId: d.accountId,
      userId: d.userId,
      ownerDisplayName: d.ownerDisplayName,
      isOwn: d.userId === input.userId,
      isShared: d.isShared,
      connectionShared: d.connectionShared,
      name: d.name,
      balanceOwedCents: d.balanceOwedCents === null ? null : balance,
      aprBps: d.aprBps,
      minimumPaymentCents: d.minimumPaymentCents,
      recommendedPaymentCents: recommended,
      aboveMinimumCents: Math.max(0, recommended - minimum),
      payoffMonth: month(plan.paidOffMonth.get(d.accountId) ?? null),
      missing: [...d.missing],
      paidOff: d.paidOff === true && balance === 0,
      minimumRollsTo: d.paidOff === true && balance === 0 && target ? { accountId: target.accountId, name: target.name } : null,
      paidThisCycle: d.paidThisCycle ?? false,
      paidThisCycleCents: d.paidThisCycleCents ?? 0,
      cycleStart: d.cycleStart ?? null,
      cycleEnd: d.cycleEnd ?? null,
    };
  });

  const totalRecommendedCents = debts.reduce((s, d) => s + d.recommendedPaymentCents, 0);

  return {
    userId: input.userId,
    scope: input.scope,
    asOf: input.asOf,
    activeStrategyId: active,
    strategyChosen: chosen !== null,
    extra: { ...input.sources, derivedCents, overrideCents: input.overrideCents, effectiveCents },
    totalOwedCents: planDebts.reduce((s, d) => s + d.balanceCents, 0),
    rolledOverMinimumsCents,
    monthlyBudgetCents: active === 'minimums-only' ? totalRecommendedCents : planBudgetCents(planDebts, planExtraCents),
    totalRecommendedCents,
    strategies: PAYOFF_STRATEGY_IDS.map((id) => {
      const o = outcomes.get(id)!;
      return { ...payoffStrategyInfo(id), isActive: id === active, monthsToDebtFree: o.months, debtFreeMonth: o.months === null ? null : month(Math.max(1, o.months)), totalInterestCents: o.totalInterestCents };
    }),
    debts,
  };
}
