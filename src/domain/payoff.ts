import { DEBT_ORDERS, type DebtOrderId, STRATEGY_TEMPLATES } from '../simulation/strategies.js';

/**
 * The Debt Payoff page's payment plan: a deterministic month-by-month schedule over the debts as
 * they stand today, one per payoff strategy. Each month every debt gets its minimum (never more
 * than it owes), and the rest of a fixed monthly budget (the starting minimums plus the extra) goes
 * to the debts in the strategy's order, so a paid-off debt's money rolls on to the next one.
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
}

/** Monthly interest on a balance at an APR, rounded to the cent (as the engine does). */
const monthlyInterest = (balanceCents: number, aprBps: number) => Math.round((balanceCents * aprBps) / 120_000);

const byId = (a: { accountId: string }, b: { accountId: string }) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0);

/**
 * One month's payments: each debt's minimum (capped at what it owes), then the rest of
 * `budgetCents` to the debts in the strategy's order, each up to what it owes. Returns cents per
 * account id. Money no debt can take (everything is paid off) is left over.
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
  const orderId = ORDER_OF[strategy];
  if (orderId !== null) {
    const { compare } = DEBT_ORDERS[orderId];
    const ordered = [...owing].sort(
      (a, b) => compare({ ...a, isMortgage: false }, { ...b, isMortgage: false }) || byId(a, b),
    );
    for (const d of ordered) {
      if (left <= 0) break;
      const paid = pay.get(d.accountId) ?? 0;
      const more = Math.min(left, d.balanceCents - paid);
      pay.set(d.accountId, paid + more);
      left -= more;
    }
  }
  for (const d of debts) if (!pay.has(d.accountId)) pay.set(d.accountId, 0);
  return pay;
}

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
  const state = debts.map((d) => ({ ...d, balanceCents: Math.max(0, d.balanceCents) }));
  const paidOffMonth = new Map<string, number | null>(debts.map((d) => [d.accountId, d.balanceCents > 0 ? null : 0]));
  let firstMonth: Map<string, number> | null = null;
  let interest = 0;
  let months: number | null = state.every((d) => d.balanceCents === 0) ? 0 : null;

  for (let m = 1; m <= MAX_PLAN_MONTHS && months === null; m++) {
    const pay = allocatePayments(state, budget, strategy);
    firstMonth ??= pay;
    for (const d of state) {
      if (d.balanceCents === 0) continue;
      d.balanceCents -= pay.get(d.accountId) ?? 0;
      if (d.balanceCents <= 0) {
        d.balanceCents = 0;
        paidOffMonth.set(d.accountId, m);
        continue;
      }
      const i = monthlyInterest(d.balanceCents, d.aprBps);
      d.balanceCents += i;
      interest += i;
    }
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

/** What the plan needs from a debt (a DebtView from src/services/debtService.ts fits). */
export interface PlanDebtInput {
  accountId: string;
  userId: string;
  ownerDisplayName: string;
  name: string;
  balanceOwedCents: number | null;
  aprBps: number | null;
  minimumPaymentCents: number | null;
  /** Shared with the household on its own, or through its bank. */
  isShared: boolean;
  connectionShared: boolean;
  missing: ReadonlyArray<'apr' | 'minimumPayment' | 'dueDate'>;
}

/** Where the derived extra comes from (SpendingService's debt-paydown capacity for the plan's owner). */
export interface ExtraSources {
  monthlyGrossIncomeCents: number | null;
  /** The profile income after its estimated taxes: the income the extra is derived from. */
  estimatedMonthlyTakeHomeCents: number | null;
  activeTargetsMonthlyCents: number;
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
  balanceOwedCents: number;
  aprBps: number | null;
  minimumPaymentCents: number | null;
  /** What to pay this month under the active strategy, from today's balance. */
  recommendedPaymentCents: number;
  /** The part of the recommended payment above the minimum. */
  aboveMinimumCents: number;
  /** YYYY-MM this debt is paid off under the active strategy; null if not within MAX_PLAN_MONTHS. */
  payoffMonth: string | null;
  missing: Array<'apr' | 'minimumPayment' | 'dueDate'>;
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
  /** Minimums on what is owed plus the extra: what the plan pays each month. */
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
  const planDebts: PlanDebt[] = input.debts.map((d) => ({
    accountId: d.accountId,
    balanceCents: Math.max(0, d.balanceOwedCents ?? 0),
    aprBps: d.aprBps ?? 0,
    minimumPaymentCents: d.minimumPaymentCents ?? 0,
  }));
  const startMonth = input.asOf.slice(0, 7);
  const month = (m: number | null) => (m === null ? null : planMonth(startMonth, m));
  const outcomes = new Map(PAYOFF_STRATEGY_IDS.map((id) => [id, simulatePlan(planDebts, effectiveCents, id)] as const));
  const plan = outcomes.get(active)!;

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
      balanceOwedCents: balance,
      aprBps: d.aprBps,
      minimumPaymentCents: d.minimumPaymentCents,
      recommendedPaymentCents: recommended,
      aboveMinimumCents: Math.max(0, recommended - minimum),
      payoffMonth: month(plan.paidOffMonth.get(d.accountId) ?? null),
      missing: [...d.missing],
    };
  });

  return {
    userId: input.userId,
    scope: input.scope,
    asOf: input.asOf,
    activeStrategyId: active,
    strategyChosen: chosen !== null,
    extra: { ...input.sources, derivedCents, overrideCents: input.overrideCents, effectiveCents },
    totalOwedCents: planDebts.reduce((s, d) => s + d.balanceCents, 0),
    monthlyBudgetCents: planBudgetCents(planDebts, effectiveCents),
    totalRecommendedCents: debts.reduce((s, d) => s + d.recommendedPaymentCents, 0),
    strategies: PAYOFF_STRATEGY_IDS.map((id) => {
      const o = outcomes.get(id)!;
      return { ...payoffStrategyInfo(id), isActive: id === active, monthsToDebtFree: o.months, debtFreeMonth: o.months === null ? null : month(Math.max(1, o.months)), totalInterestCents: o.totalInterestCents };
    }),
    debts,
  };
}
