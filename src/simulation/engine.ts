import {
  accrue,
  amortizedPayment,
  balanceOf,
  borrow,
  createDebt,
  currentAprBps,
  type DebtState,
  minimumDue,
  missPayment,
  newLoan,
  paidOnTime,
  pay as payDebt,
  rateOf,
  roomOf,
} from './debts.js';
import { deterministicDraws, type Draws, drawPaths, mulberry32 } from './random.js';
import type { SimulationInputs } from './resolve.js';
import { Scorecard, type SimulationResults } from './scorecard.js';
import { orderDebtsForExtra, type Step, type Strategy } from './strategies.js';
import { deferralLimitCents, federalTax, payrollTax, taxYear } from './tax.js';
import type { TaxTable } from './taxTables.js';

/**
 * The simulation engine (spec section 3). `runPath` plays one strategy month by month along one
 * set of random draws; `simulate` runs every strategy over many draws and summarizes them.
 * Money is integer cents throughout; rates are basis points.
 */

type EarnerInput = SimulationInputs['earners'][number];

export interface DebtMonth {
  balanceCents: number;
  /** The balance split by APR (the rate charged this month), in the order the bank reports them. */
  buckets: Array<{ aprBps: number; balanceCents: number }>;
  interestCents: number;
  paidCents: number;
}

export interface MonthRecord {
  /** YYYY-MM */
  month: string;
  debts: Record<string, DebtMonth>;
  totalDebtCents: number;
  /** The part of `totalDebtCents` that is mortgages. */
  mortgageDebtCents: number;
  /** Debts owed to someone else with a balance left. */
  openDebts: number;
  interestCents: number;
  /** Minimums due plus escrow and PMI: what the month requires before any choice. */
  obligationsCents: number;
  /** Card balances over card limits; null with no cards. */
  utilizationBps: number | null;
  grossPayCents: number;
  taxCents: number;
  /** Employee retirement deferrals, Traditional and Roth. */
  contributionsCents: number;
  matchCents: number;
  netPayCents: number;
  spendingCents: number;
  minimumsCents: number;
  leftoverCents: number;
  bonusGrossCents: number;
  bonusNetCents: number;
  cashCents: number;
  /** Cash as months of essential spending; null when essentials are zero. */
  bufferMonths: number | null;
  /** Includes any 401(k) loan still owed back to the account. */
  traditionalCents: number;
  retirementLoanCents: number;
  rothCents: number;
  taxableCents: number;
  hsaCents: number;
  /** Cars and homes securing loans, at today's estimated value. */
  collateralCents: number;
  /** Everything owned (collateral included) less every debt owed to someone else. Nominal dollars. */
  netWorthCents: number;
  events: MonthEvents;
}

export interface MonthEvents {
  /** Debts whose minimum went unpaid this month. */
  missedPayments: string[];
  /** New 401(k) loans, card cash advances and shortfall loans taken to cover the month. */
  shortfallBorrowingCents: number;
  /** A 401(k) loan or withdrawal this month. */
  tapped401k: boolean;
}

export interface PathResult {
  strategyId: string;
  /** Per-debt detail (`debts`) is left out of Monte Carlo runs. */
  months: MonthRecord[];
  /** Each debt owed at the start: the month index it was first paid off, or null. */
  payoffs: Record<string, number | null>;
}

// ─── Setup ────────────────────────────────────────────────────────────────────

const MAX_HORIZON_MONTHS = 600;

/**
 * Assumed 401(k) loan terms (spec tag A; not on the form yet): the usual plan cap of the lesser of
 * $50,000 and half the balance, repaid over five years at about prime + 1%.
 */
export const RETIREMENT_LOAN = { aprBps: 850, termMonths: 60, maxCents: 5_000_000, maxShareBps: 5000 };
const RETIREMENT_LOAN_ID = '401k-loan';
const SHORTFALL_LOAN_ID = 'shortfall-loan';
/** Where a split bonus's debt share goes when the strategy has no debt step of its own. */
const AVALANCHE: Step = { kind: 'debts', order: 'avalanche', minAprBps: null, includeMortgage: false };
const INVEST: Step = { kind: 'invest' };
/** Shortfall loans are repaid like a card: 1% of the balance plus interest, at least $25. */
const SHORTFALL_LOAN_MINIMUM = { rule: 'percent_plus_interest' as const, fixedCents: 0, percentBps: 100, floorCents: 2_500 };
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const share = (cents: number, bps: number) => Math.round((cents * bps) / 10_000);
const grow = (cents: number, bps: number) => cents + share(cents, bps);

/** Calendar facts about the months being simulated, shared by every strategy and run. */
export interface Timeline {
  /** First simulated month: the one after asOf. */
  startYear: number;
  /** 1–12 */
  startMonth: number;
  months: number;
  labels: string[];
  /** YYYY-MM(-DD) → month index; negative before the first simulated month. */
  monthIndexOf: (date: string) => number;
  /** Calendar year and month (1–12) of a month index. */
  calendar: (m: number) => { year: number; month: number };
}

export function timeline(inputs: SimulationInputs): Timeline {
  const [y, mo] = inputs.asOf.split('-').map(Number) as [number, number];
  const startYear = mo === 12 ? y + 1 : y;
  const startMonth = mo === 12 ? 1 : mo + 1;
  // Through the later earner's retirement, so every strategy is judged over the same span.
  const working = inputs.earners.map((e) => Math.max(0, ((e.retirementAge ?? 0) - (e.age ?? 0)) * 12));
  const months = Math.min(MAX_HORIZON_MONTHS, Math.max(12, ...working));
  const calendar = (m: number) => {
    const total = startMonth - 1 + m;
    return { year: startYear + Math.floor(total / 12), month: (total % 12) + 1 };
  };
  const labels = Array.from({ length: months }, (_, i) => {
    const c = calendar(i);
    return `${c.year}-${String(c.month).padStart(2, '0')}`;
  });
  const monthIndexOf = (date: string) => {
    const [dy, dm] = date.split('-').map(Number) as [number, number];
    return (dy - startYear) * 12 + (dm - startMonth);
  };
  return { startYear, startMonth, months, labels, monthIndexOf, calendar };
}

// ─── One strategy along one path ──────────────────────────────────────────────

/** Plays one strategy along one path: deterministic unless `draws` are given. */
export function runPath(inputs: SimulationInputs, strategyId: string, draws?: Draws): PathResult {
  const strategy = inputs.strategies.find((s) => s.id === strategyId);
  if (!strategy) throw new Error(`Unknown strategy "${strategyId}"`);
  const tl = timeline(inputs);
  return new Household(inputs, strategy, tl, draws ?? deterministicDraws(inputs, tl)).play();
}

interface EarnerState {
  input: EarnerInput;
  salaryCents: number;
  /** First month index without a paycheck because of retirement. */
  retiresAt: number;
  /** First month of Social Security: retirement, but not before 62. */
  socialSecurityAt: number;
  /** Out of work last month: a new spell pays severance and starts unemployment benefits. */
  wasOut: boolean;
  unemploymentLeftCents: number;
  ytdWagesCents: number;
  /** Deferrals this year against the 401(k)/403(b) limit, and against a 457(b)'s own limit. */
  ytdDeferralCents: number;
  ytd457Cents: number;
}

/** What one month's paychecks came to, across the household. */
interface Pay {
  grossCents: number;
  taxCents: number;
  contributionsCents: number;
  matchCents: number;
  netCents: number;
  /** Each earner's wages this month, in `earners` order. */
  wagesCents: number[];
  /** Federal bracket plus state and local rate on the next dollar of ordinary income. */
  marginalBps: number;
  bonusGrossCents: number;
  /** The bonus after deferrals and withholding, set aside for the bonus rule. */
  bonusNetCents: number;
}

/** One strategy's household, played month by month (the monthly loop in spec section 3). */
class Household {
  private readonly debts: DebtState[];
  /** Debts with a balance at the start: the ones payoffs count. */
  private readonly startingDebts: DebtState[];
  private readonly earners: EarnerState[];
  private cash: number;
  private traditional: number;
  private roth: number;
  private taxable: number;
  private hsa: number;
  /** Collateral values and the monthly factor each keeps after depreciation. */
  private readonly collateral: Array<{ valueCents: number; factor: number }>;
  private table!: TaxTable;
  /** This month's pay; leftover steps that defer more (the match step) add to it. */
  private pay!: Pay;
  private events!: MonthEvents;
  /** Someone is out of work this month: discretionary spending is cut (spec SPENDING). */
  private shock = false;
  /** Monthly spending as of this year (inflated each January). */
  private essential: number;
  private discretionary: number;
  private seasonal: Map<number, number>;

  constructor(
    private readonly inputs: SimulationInputs,
    private readonly strategy: Strategy,
    private readonly tl: Timeline,
    private readonly draws: Draws,
    /** Per-debt detail in each month's record; Monte Carlo runs skip it. */
    private readonly detail = true,
  ) {
    this.debts = inputs.debts.map((d) => createDebt(d, tl.monthIndexOf));
    this.startingDebts = this.debts.filter((d) => balanceOf(d) > 0);
    this.earners = inputs.earners.map((e) => ({
      input: e,
      salaryCents: e.grossSalaryCents ?? 0,
      retiresAt: Math.max(0, ((e.retirementAge ?? 0) - (e.age ?? 0)) * 12),
      socialSecurityAt: Math.max(0, (Math.max(e.retirementAge ?? 0, 62) - (e.age ?? 0)) * 12),
      wasOut: false,
      unemploymentLeftCents: 0,
      ytdWagesCents: 0,
      ytdDeferralCents: 0,
      ytd457Cents: 0,
    }));
    const a = inputs.assets;
    this.cash = a.cashCents;
    this.traditional = a.traditionalCents;
    this.roth = a.rothCents;
    this.taxable = a.taxableCents;
    this.hsa = a.hsaCents;
    this.collateral = inputs.debts
      .filter((d) => d.secured && d.collateralValueCents)
      .map((d) => ({ valueCents: d.collateralValueCents!, factor: (1 - (d.collateralDepreciationBps ?? 0) / 10_000) ** (1 / 12) }));
    const s = inputs.spending;
    this.essential = s.essentialMonthlyCents ?? 0;
    this.discretionary = s.discretionaryMonthlyCents ?? 0;
    this.seasonal = new Map();
    for (const b of s.seasonalBills) this.seasonal.set(b.month, (this.seasonal.get(b.month) ?? 0) + b.amountCents);
  }

  play(): PathResult {
    const months: MonthRecord[] = [];
    for (let m = 0; m < this.tl.months; m++) months.push(this.month(m));
    return { strategyId: this.strategy.id, months, payoffs: Object.fromEntries(this.startingDebts.map((d) => [d.id, d.paidOffAt])) };
  }

  private month(m: number): MonthRecord {
    const { year, month } = this.tl.calendar(m);
    if (m === 0 || month === 1) this.newYear(year, m);

    const pay = this.income(m, year, month);
    this.pay = pay;
    const spending = this.spending(m, month);

    this.events = { missedPayments: [], shortfallBorrowingCents: 0, tapped401k: false };

    // ACCRUE
    const interest = new Map<string, number>();
    for (const d of this.debts) interest.set(d.id, accrue(d, m));
    this.grow(m);

    // MINIMUMS: cover any shortfall in the strategy's order, then spending, then each minimum.
    const dues = new Map(this.debts.map((d) => [d.id, minimumDue(d, interest.get(d.id)!)]));
    let available = pay.netCents;
    const need = spending + sum([...dues.values()]) - available;
    if (need > 0) available += this.coverShortfall(need, m);
    if (available < spending) {
      this.shortfallLoan(spending - available);
      available = 0;
    } else available -= spending;

    const paid = new Map<string, number>();
    let minimums = 0;
    // Secured debts first: missing a mortgage payment is the last thing a household lets happen.
    for (const d of [...this.debts].sort((a, b) => Number(b.isMortgage) - Number(a.isMortgage))) {
      const due = dues.get(d.id) ?? 0;
      paid.set(d.id, 0);
      if (!due) continue;
      if (available < due) {
        missPayment(d);
        this.events.missedPayments.push(d.id);
        continue;
      }
      payDebt(d, due, 'minimum', m);
      if (d.internal) this.traditional += due;
      paidOnTime(d);
      paid.set(d.id, due);
      available -= due;
      minimums += due;
    }

    // LEFTOVER, then the bonus by the bonus rule
    const leftover = available;
    let rest = leftover;
    for (const step of this.strategy.steps) {
      if (rest <= 0) break;
      rest = this.allocate(step, rest, m, year, paid);
    }
    if (pay.bonusNetCents > 0) this.allocateLumpSum(this.strategy.bonus, pay.bonusNetCents, m, year, paid);

    for (const d of this.debts) if (d.paidOffAt === null && balanceOf(d) === 0) d.paidOffAt = m;

    return {
      month: this.tl.labels[m]!,
      debts: Object.fromEntries(
        (this.detail ? this.debts : []).map((d) => [
          d.id,
          {
            balanceCents: balanceOf(d),
            buckets: d.buckets.map((b) => ({ aprBps: rateOf(d, b, m), balanceCents: b.balanceCents })),
            interestCents: interest.get(d.id)!,
            paidCents: paid.get(d.id)!,
          },
        ]),
      ),
      totalDebtCents: sum(this.external().map(balanceOf)),
      mortgageDebtCents: sum(this.debts.filter((d) => d.isMortgage).map(balanceOf)),
      openDebts: this.external().filter((d) => balanceOf(d) > 0).length,
      interestCents: sum(this.external().map((d) => interest.get(d.id) ?? 0)),
      obligationsCents: sum([...dues.values()]) + sum(this.debts.map((d) => d.escrowCents + (balanceOf(d) > 0 ? d.pmiCents : 0))),
      utilizationBps: this.utilization(),
      grossPayCents: pay.grossCents,
      taxCents: pay.taxCents,
      contributionsCents: this.pay.contributionsCents,
      matchCents: this.pay.matchCents,
      netPayCents: pay.netCents,
      spendingCents: spending,
      minimumsCents: minimums,
      leftoverCents: leftover,
      bonusGrossCents: pay.bonusGrossCents,
      bonusNetCents: pay.bonusNetCents,
      cashCents: this.cash,
      bufferMonths: this.essential > 0 ? this.cash / this.essential : null,
      traditionalCents: this.traditional + this.retirementLoanBalance(),
      retirementLoanCents: this.retirementLoanBalance(),
      rothCents: this.roth,
      taxableCents: this.taxable,
      hsaCents: this.hsa,
      collateralCents: sum(this.collateral.map((c) => c.valueCents)),
      netWorthCents: this.netWorth(),
      events: this.events,
    };
  }

  /** ACCRUE, for what the household owns: market returns, savings interest, collateral value. */
  private grow(m: number) {
    const r = this.draws.marketReturns[m]!;
    const apy = this.inputs.assets.savingsApyBps;
    const market = (cents: number) => Math.round(cents * (1 + r));
    const savings = (cents: number) => (cents > 0 ? cents + Math.round((cents * apy) / 120_000) : cents);
    this.cash = savings(this.cash);
    this.traditional = market(this.traditional);
    this.roth = market(this.roth);
    this.taxable = market(this.taxable);
    this.hsa = this.inputs.assets.hsaInvested ? market(this.hsa) : savings(this.hsa);
    for (const c of this.collateral) c.valueCents = Math.round(c.valueCents * c.factor);
  }

  /** A 401(k) loan is owed to the account itself, so it nets out: the account counts it as an asset. */
  private netWorth() {
    const owned = this.cash + this.traditional + this.roth + this.taxable + this.hsa + sum(this.collateral.map((c) => c.valueCents));
    return owned - sum(this.external().map(balanceOf));
  }

  private utilization(): number | null {
    const cards = this.debts.filter((d) => d.isCard && d.creditLimitCents);
    const limit = sum(cards.map((d) => d.creditLimitCents!));
    return limit ? Math.round((sum(cards.map(balanceOf)) * 10_000) / limit) : null;
  }

  /** Debts owed to someone else (not a 401(k) loan). */
  private external() {
    return this.debts.filter((d) => !d.internal);
  }

  private retirementLoanBalance() {
    const loan = this.debts.find((d) => d.id === RETIREMENT_LOAN_ID);
    return loan ? balanceOf(loan) : 0;
  }

  /** Covers up to `need` from the strategy's shortfall sources, in order. Returns what it found. */
  private coverShortfall(need: number, m: number): number {
    const floor = this.inputs.assets.minimumCheckingCents;
    let rest = need;
    for (const source of this.strategy.shortfallOrder) {
      if (rest <= 0) break;
      let x = 0;
      switch (source) {
        case 'cash_above_floor':
          x = Math.min(rest, Math.max(0, this.cash - floor));
          this.cash -= x;
          break;
        case 'cash': {
          // Taxable investments count as cash here: a household sells them before borrowing or
          // raiding a 401(k). (Capital-gains tax on the sale is not modelled.)
          x = Math.min(rest, Math.max(0, this.cash));
          this.cash -= x;
          const sold = Math.min(rest - x, Math.max(0, this.taxable));
          this.taxable -= sold;
          x += sold;
          break;
        }
        case '401k_loan':
          x = this.retirementLoan(rest);
          break;
        case 'emergency_card':
          x = this.cardAdvance(rest);
          break;
        case '401k_withdrawal':
          x = this.withdraw(rest, m);
          break;
      }
      rest -= x;
    }
    return need - rest;
  }

  /** Borrows from the 401(k), up to the plan cap. The loan is re-amortized over the full term on each top-up. */
  private retirementLoan(need: number): number {
    let loan = this.debts.find((d) => d.id === RETIREMENT_LOAN_ID);
    const owed = loan ? balanceOf(loan) : 0;
    const cap = Math.min(RETIREMENT_LOAN.maxCents, share(this.traditional + owed, RETIREMENT_LOAN.maxShareBps)) - owed;
    const x = Math.max(0, Math.min(need, cap, this.traditional));
    if (!x) return 0;
    if (!loan) {
      loan = newLoan(RETIREMENT_LOAN_ID, '401(k) loan', RETIREMENT_LOAN.aprBps, { rule: 'fixed', fixedCents: 0, percentBps: 0, floorCents: 0 }, true);
      this.debts.push(loan);
    }
    borrow(loan, x, RETIREMENT_LOAN.aprBps);
    loan.minimum.fixedCents = amortizedPayment(balanceOf(loan), RETIREMENT_LOAN.aprBps, RETIREMENT_LOAN.termMonths);
    this.traditional -= x;
    this.events.shortfallBorrowingCents += x;
    this.events.tapped401k = true;
    return x;
  }

  /** Cash advances at the shortfall APR on the cards with the most unused credit. */
  private cardAdvance(need: number): number {
    let rest = need;
    const cards = this.debts.filter((d) => roomOf(d) > 0).sort((a, b) => roomOf(b) - roomOf(a));
    for (const c of cards) {
      if (rest <= 0) break;
      const x = Math.min(rest, roomOf(c));
      borrow(c, x, this.inputs.simulation.shortfallAprBps);
      rest -= x;
    }
    this.events.shortfallBorrowingCents += need - rest;
    return need - rest;
  }

  /**
   * Withdraws from Traditional, then Roth, enough to net `need` after income tax at the marginal
   * rate and, before 59 1/2, the early-withdrawal penalty. Returns what it netted.
   */
  private withdraw(need: number, m: number): number {
    const oldest = Math.max(...this.earners.map((e) => (e.input.age ?? 0) + m / 12));
    const penalty = oldest < 59.5 ? this.table.retirement.earlyWithdrawalPenaltyBps : 0;
    const keepBps = Math.max(1, 10_000 - penalty - this.pay.marginalBps);
    const gross = Math.ceil((need * 10_000) / keepBps);
    const fromTrad = Math.min(gross, Math.max(0, this.traditional));
    const fromRoth = Math.min(gross - fromTrad, Math.max(0, this.roth));
    if (!fromTrad && !fromRoth) return 0;
    this.traditional -= fromTrad;
    this.roth -= fromRoth;
    this.events.tapped401k = true;
    return fromTrad + fromRoth === gross ? need : Math.floor(((fromTrad + fromRoth) * keepBps) / 10_000);
  }

  /** The last resort for spending nothing else covers. */
  private shortfallLoan(cents: number) {
    let loan = this.debts.find((d) => d.id === SHORTFALL_LOAN_ID);
    if (!loan) {
      loan = newLoan(SHORTFALL_LOAN_ID, 'Shortfall loan', this.inputs.simulation.shortfallAprBps, { ...SHORTFALL_LOAN_MINIMUM }, false);
      this.debts.push(loan);
    }
    borrow(loan, cents, this.inputs.simulation.shortfallAprBps);
    this.events.shortfallBorrowingCents += cents;
  }

  /**
   * YEARLY, in January (and the first month): this year's tax table and fresh year-to-date
   * counters. After the first year, raises and spending inflation too.
   */
  private newYear(year: number, m: number) {
    this.table = taxYear(year, this.inputs.simulation.inflationBps);
    for (const e of this.earners) Object.assign(e, { ytdWagesCents: 0, ytdDeferralCents: 0, ytd457Cents: 0 });
    if (m === 0) return;
    for (const e of this.earners) e.salaryCents = grow(e.salaryCents, e.input.annualRaiseBps);
    const inflation = this.inputs.spending.expenseInflationBps;
    this.essential = grow(this.essential, inflation);
    this.discretionary = grow(this.discretionary, inflation);
    for (const [k, v] of this.seasonal) this.seasonal.set(k, grow(v, inflation));
  }

  /**
   * SPENDING: essentials, discretionary (cut during a shock), this month's seasonal bills, planned
   * and recurring expenses (as typed, not inflated), and mortgage escrow and PMI.
   */
  private spending(m: number, calendarMonth: number): number {
    const s = this.inputs.spending;
    const cut = (cents: number) => (this.shock ? cents - share(cents, s.cuttableBps) : cents);
    let total = this.essential + cut(this.discretionary) + (this.seasonal.get(calendarMonth) ?? 0);
    for (const p of s.plannedExpenses) if (this.tl.monthIndexOf(p.month) === m) total += p.amountCents;
    for (const r of s.recurringExpenses) {
      if (this.tl.monthIndexOf(r.startMonth) > m || (r.endMonth && this.tl.monthIndexOf(r.endMonth) < m)) continue;
      total += r.kind === 'discretionary' ? cut(r.monthlyCents) : r.monthlyCents;
    }
    for (const d of this.debts) total += d.escrowCents + (balanceOf(d) > 0 ? d.pmiCents : 0);
    return total;
  }

  private ageIn(e: EarnerState, year: number) {
    return (e.input.age ?? 0) + (year - this.tl.startYear);
  }

  /**
   * INCOME: each earner's gross pay, less retirement deferrals (Traditional ones before income tax),
   * less withholding. Federal tax is the household's annual tax on this month's pay annualized,
   * a twelfth at a time; state and local tax are flat rates. A bonus is paid in its months as
   * target × rating × company factor, withheld at the flat supplemental rate, and kept apart from
   * the monthly budget (spec pitfall: bonuses are lump-sum events).
   */
  private income(m: number, year: number, calendarMonth: number): Pay {
    const t = this.table;
    const tx = this.inputs.taxes;
    const local = (cents: number) => share(cents, tx.stateTaxBps) + share(cents, tx.localTaxBps);
    let gross = 0;
    let ordinary = 0;
    let payroll = 0;
    let contributions = 0;
    let wageDeferrals = 0;
    let match = 0;
    let bonusGross = 0;
    let bonusTax = 0;
    let bonusNet = 0;
    let supplemental = 0;
    const wagesCents: number[] = [];
    this.shock = false;
    this.earners.forEach((e, i) => {
      const retired = m >= e.retiresAt;
      const out = !retired && this.draws.outOfWork[i]![m]!;
      const wages = retired || out ? 0 : Math.round(e.salaryCents / 12);
      wagesCents.push(wages);
      if (retired && m >= e.socialSecurityAt && e.input.socialSecurityMonthlyCents) {
        // Up to 85% of benefits are federally taxable; states mostly don't tax them.
        gross += e.input.socialSecurityMonthlyCents;
        ordinary += share(e.input.socialSecurityMonthlyCents, 8500);
      }
      if (out) {
        this.shock = true;
        const weekly = e.input.unemploymentWeeklyCents ?? 0;
        if (!e.wasOut) {
          e.unemploymentLeftCents = weekly * (e.input.unemploymentMaxWeeks ?? 0);
          const severance = Math.round(((e.input.severanceWeeks ?? 0) * e.salaryCents) / 52);
          if (severance) {
            const tax = share(severance, t.supplementalRateBps) + payrollTax(severance, e.ytdWagesCents, t) + local(severance);
            e.ytdWagesCents += severance;
            gross += severance;
            supplemental += tax;
          }
        }
        // Benefits are federally and state taxable, without payroll tax.
        const benefits = Math.min(e.unemploymentLeftCents, Math.round((weekly * 52) / 12));
        e.unemploymentLeftCents -= benefits;
        gross += benefits;
        ordinary += benefits;
      }
      e.wasOut = out;
      if (!wages) return;
      const d = this.defer(e, wages, year, true);
      contributions += d.deferredCents;
      wageDeferrals += d.deferredCents;
      match += d.matchCents;
      gross += wages;
      ordinary += wages - d.traditionalCents;
      payroll += payrollTax(wages, e.ytdWagesCents, t);
      e.ytdWagesCents += wages;

      const { bonusTargetCents, bonusMonths, matchOnBonus } = e.input;
      if (!bonusTargetCents || !bonusMonths.includes(calendarMonth)) return;
      const multiplier = this.draws.bonusMultiplierBps[i]![year - this.tl.startYear] ?? 10_000;
      const bonus = Math.round((bonusTargetCents * multiplier) / 10_000 / bonusMonths.length);
      const b = this.defer(e, bonus, year, matchOnBonus);
      const taxed = bonus - b.traditionalCents;
      const tax = share(taxed, t.supplementalRateBps) + payrollTax(bonus, e.ytdWagesCents, t) + local(taxed);
      e.ytdWagesCents += bonus;
      contributions += b.deferredCents;
      match += b.matchCents;
      bonusGross += bonus;
      bonusTax += tax;
      bonusNet += bonus - b.deferredCents - tax;
    });
    const fed = federalTax(ordinary * 12, tx.filingStatus ?? 'single', t);
    const tax = Math.round(fed.taxCents / 12) + payroll + local(ordinary) + supplemental;
    return {
      grossCents: gross,
      taxCents: tax + bonusTax,
      contributionsCents: contributions,
      matchCents: match,
      netCents: gross - wageDeferrals - tax,
      bonusGrossCents: bonusGross,
      bonusNetCents: bonusNet,
      wagesCents,
      marginalBps: fed.marginalBps + tx.stateTaxBps + tx.localTaxBps,
    };
  }

  /**
   * Retirement deferrals from one paycheck into every plan the earner has, each within its yearly
   * limit (a 457(b) has its own), plus the employer match on them when `matchable`.
   */
  private defer(e: EarnerState, payCents: number, year: number, matchable: boolean) {
    const limit = deferralLimitCents(this.ageIn(e, year), this.table);
    const { contributionBps, traditionalShareBps, matchBps, matchCapBps } = e.input;
    const plans = [{ kind: 'main' as const, contributionBps, traditionalShareBps, matchBps, matchCapBps }, ...e.input.additionalPlans];
    let traditionalCents = 0;
    let deferredCents = 0;
    let matchCents = 0;
    for (const plan of plans) {
      const own457 = plan.kind === '457b';
      const room = limit - (own457 ? e.ytd457Cents : e.ytdDeferralCents);
      const deferral = Math.max(0, Math.min(share(payCents, plan.contributionBps), room));
      if (own457) e.ytd457Cents += deferral;
      else e.ytdDeferralCents += deferral;
      const trad = share(deferral, plan.traditionalShareBps);
      const matched = matchable ? share(Math.min(deferral, share(payCents, plan.matchCapBps)), plan.matchBps) : 0;
      this.traditional += trad + matched;
      this.roth += deferral - trad;
      traditionalCents += trad;
      deferredCents += deferral;
      matchCents += matched;
    }
    return { traditionalCents, deferredCents, matchCents };
  }

  /**
   * The match step: raise each working earner's main-plan deferral to the match cap, within the
   * year's limit. A Traditional dollar costs only (1 − marginal rate) of take-home pay (spec tax
   * notes), so that's what it takes from leftover. Returns what's left.
   */
  private raiseToMatch(cents: number, year: number): number {
    let rest = cents;
    this.earners.forEach((e, i) => {
      const wages = this.pay.wagesCents[i]!;
      const { contributionBps, matchCapBps, matchBps, traditionalShareBps } = e.input;
      if (!wages || !matchBps || matchCapBps <= contributionBps || rest <= 0) return;
      const room = deferralLimitCents(this.ageIn(e, year), this.table) - e.ytdDeferralCents;
      const wanted = Math.max(0, Math.min(share(wages, matchCapBps) - share(wages, contributionBps), room));
      // Take-home cost per dollar deferred, in basis points.
      const costBps = 10_000 - Math.round((this.pay.marginalBps * traditionalShareBps) / 10_000);
      const deferral = Math.min(wanted, Math.floor((rest * 10_000) / costBps));
      if (!deferral) return;
      const trad = share(deferral, traditionalShareBps);
      const matched = share(deferral, matchBps);
      e.ytdDeferralCents += deferral;
      this.traditional += trad + matched;
      this.roth += deferral - trad;
      this.pay.contributionsCents += deferral;
      this.pay.matchCents += matched;
      rest -= Math.min(rest, share(deferral, costBps));
    });
    return rest;
  }

  /**
   * A bonus (or, later, a tax refund): through the leftover steps, skipping the match step (a lump
   * sum can't raise payroll deferrals), or split between debt, the emergency fund and spending.
   */
  private allocateLumpSum(rule: Strategy['bonus'], cents: number, m: number, year: number, paid: Map<string, number>) {
    if (rule.rule === 'leftover') {
      let rest = cents;
      for (const step of this.strategy.steps) if (step.kind !== 'match' && rest > 0) rest = this.allocate(step, rest, m, year, paid);
      return;
    }
    const debtStep = this.strategy.steps.find((s) => s.kind === 'debts') ?? AVALANCHE;
    const toDebt = share(cents, rule.split.debtBps);
    const toCash = share(cents, rule.split.emergencyBps);
    // Debt money left once every debt is paid is invested; the spending share is simply spent.
    this.allocate(INVEST, this.allocate(debtStep, toDebt, m, year, paid), m, year, paid);
    this.cash += toCash;
  }

  /** LEFTOVER: runs `cents` through one strategy step; returns what's left for the next. */
  private allocate(step: Step, cents: number, m: number, year: number, paid: Map<string, number>): number {
    let rest = cents;
    switch (step.kind) {
      case 'debts': {
        const byId = new Map(this.debts.map((d) => [d.id, d]));
        const order = orderDebtsForExtra(
          this.external().map((d) => ({ accountId: d.id, balanceCents: balanceOf(d), aprBps: currentAprBps(d, m), isMortgage: d.isMortgage })),
          step,
        );
        for (const id of order) {
          const x = payDebt(byId.get(id)!, rest, 'extra', m);
          paid.set(id, (paid.get(id) ?? 0) + x);
          rest -= x;
          if (rest === 0) break;
        }
        return rest;
      }
      case 'emergency': {
        const target = this.inputs.assets.minimumCheckingCents + step.months * this.essential;
        const x = Math.min(rest, Math.max(0, target - this.cash));
        this.cash += x;
        return rest - x;
      }
      case 'match':
        return this.raiseToMatch(rest, year);
      case 'invest':
        this.taxable += rest;
        return 0;
      default:
        return rest;
    }
  }
}


// ─── Every strategy over many runs ────────────────────────────────────────────

export interface SimulateOptions {
  /** Defaults to the inputs' run count. */
  runs?: number;
  /** Defaults to the inputs' seed. */
  seed?: number;
  /** One run along the deterministic path instead of random draws. */
  deterministic?: boolean;
}

/**
 * Runs every strategy over the same Monte Carlo paths (so differences come only from the
 * strategy), yielding after each run, and returns the scorecard.
 */
function* runAll(inputs: SimulationInputs, opts: SimulateOptions): Generator<void, SimulationResults> {
  const tl = timeline(inputs);
  const deterministic = opts.deterministic ?? false;
  const runs = deterministic ? 1 : (opts.runs ?? inputs.simulation.runs);
  const seed = opts.seed ?? inputs.simulation.seed;
  const rng = mulberry32(seed);
  const card = new Scorecard(inputs, tl.labels, runs);
  for (let run = 0; run < runs; run++) {
    const draws = deterministic ? deterministicDraws(inputs, tl) : drawPaths(inputs, tl, rng);
    inputs.strategies.forEach((s, i) => card.add(i, run, new Household(inputs, s, tl, draws, false).play()));
    yield;
  }
  return card.results({ seed, deterministic });
}

export function simulate(inputs: SimulationInputs, opts: SimulateOptions = {}): SimulationResults {
  const it = runAll(inputs, opts);
  for (;;) {
    const step = it.next();
    if (step.done) return step.value;
  }
}

/**
 * `simulate`, handing the event loop back every `yieldEvery` runs so a server stays responsive,
 * and giving up (rejecting with the signal's reason) once `signal` aborts.
 */
export async function simulateAsync(
  inputs: SimulationInputs,
  opts: SimulateOptions & { yieldEvery?: number; signal?: AbortSignal } = {},
): Promise<SimulationResults> {
  const it = runAll(inputs, opts);
  for (let n = 1; ; n++) {
    opts.signal?.throwIfAborted();
    const step = it.next();
    if (step.done) return step.value;
    if (n % (opts.yieldEvery ?? 10) === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
