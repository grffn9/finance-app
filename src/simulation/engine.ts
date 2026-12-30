import {
  accrue,
  amortizedPayment,
  balanceOf,
  blendedAprBps,
  borrow,
  createDebt,
  currentAprBps,
  type DebtState,
  interestToRepay,
  minimumDue,
  missPayment,
  newLoan,
  paidOnTime,
  pay as payDebt,
  rateOf,
  roomOf,
} from './debts.js';
import { bandOf, CreditScore, LOAN_NAMES, loanRate, type ScoreBand } from './credit.js';
import { type DeductionMonth, type DeductionReturn, interestTaxSavings, yearIncomeTax } from './interestDeduction.js';
import { deterministicDraws, type Draws, drawPaths, mulberry32 } from './random.js';
import type { SimulationInputs } from './resolve.js';
import { Scorecard, type SensitivityResults, type SimulationResults } from './scorecard.js';
import { SENSITIVITY_RUNS, sensitivityVariants } from './sensitivity.js';
import { orderDebtsForExtra, type ShortfallSource, type Step, type Strategy } from './strategies.js';
import { deferralLimitCents, federalTax, payrollTax, taxYear } from './tax.js';
import type { TaxTable } from './taxTables.js';
import { NORMAL_RETIREMENT_AGE, vestedBps } from './vesting.js';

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
  /** `interestCents` less what deducting it saves in tax (interestDeduction.ts); the saving reaches cash in the next April's true-up. */
  interestAfterTaxCents: number;
  /** Interest from the first simulated month through this one, before and after tax. */
  cumulativeInterestCents: number;
  cumulativeInterestAfterTaxCents: number;
  /** Minimums due plus escrow and PMI: what the month requires before any choice. */
  obligationsCents: number;
  /** Card balances over card limits; null with no cards. */
  utilizationBps: number | null;
  /** Estimated household credit score after this month's payments (credit.ts); null when none was entered. */
  creditScore: number | null;
  scoreBand: ScoreBand | null;
  grossPayCents: number;
  taxCents: number;
  /** Employee retirement deferrals, Traditional and Roth. */
  contributionsCents: number;
  matchCents: number;
  /**
   * Employer match paid in during the simulation and not yet vested, with its earnings (part of
   * `traditionalCents`). Forfeited on leaving the job (vesting.ts).
   */
  unvestedMatchCents: number;
  /** Take-home pay: gross less tax and deferrals, including deferrals the match step added. */
  netPayCents: number;
  /** The severance in `netPayCents`, after withholding: paid once, so not a month's usual pay. */
  severanceNetCents: number;
  spendingCents: number;
  minimumsCents: number;
  /** What reached the strategy's steps, before the match step took the cost of its deferrals. */
  leftoverCents: number;
  bonusGrossCents: number;
  bonusNetCents: number;
  /**
   * April: last year's income tax settled against what was withheld, in whole dollars. A refund
   * goes by the strategy's refund rule; an amount owed is paid like spending, from take-home pay
   * and then the shortfall order, so it comes out of `leftoverCents`.
   */
  taxRefundCents: number;
  taxOwedCents: number;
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
  /** Interest charged this month on planned loans (part of `interestCents`). */
  plannedLoanInterestCents: number;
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
  /** Planned loans taken out this month, by name. */
  newLoans: string[];
  /** The refinance offer taken this month, by label. */
  refinanced: string[];
  /** Mortgages whose PMI came off this month, by debt id. */
  pmiRemoved: string[];
}

export interface PathResult {
  strategyId: string;
  /** Per-debt detail (`debts`) is left out of Monte Carlo runs. */
  months: MonthRecord[];
  /** Each debt owed at the start, except cards paid in full every month: the month index it was first paid off, or null. */
  payoffs: Record<string, number | null>;
  /** Every debt the path saw, including loans taken out along the way, with its name. */
  debtNames: Array<{ id: string; name: string }>;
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
/** The shortfall sources that are the household's to spend: no borrowing, no 401(k). */
const OWN_MONEY: ShortfallSource[] = ['cash_above_floor', 'cash'];
/** Shortfall loans are repaid like a card: 1% of the balance plus interest, at least $25. */
const SHORTFALL_LOAN_MINIMUM = { rule: 'percent_plus_interest' as const, fixedCents: 0, percentBps: 100, floorCents: 2_500 };
/** Assumed (spec tag A): a car bought with a planned loan loses 15% of its value a year. */
const CAR_DEPRECIATION_BPS = 1500;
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

/** Months simulated: through the later earner's retirement, so every strategy is judged over the same span. */
export function horizonMonths(earners: Array<{ age: number | null; retirementAge: number | null }>): number {
  const working = earners.map((e) => Math.max(0, ((e.retirementAge ?? 0) - (e.age ?? 0)) * 12));
  return Math.min(MAX_HORIZON_MONTHS, Math.max(12, ...working));
}

export function timeline(inputs: SimulationInputs): Timeline {
  const [y, mo] = inputs.asOf.split('-').map(Number) as [number, number];
  const startYear = mo === 12 ? y + 1 : y;
  const startMonth = mo === 12 ? 1 : mo + 1;
  const months = horizonMonths(inputs.earners);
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

/**
 * One strategy's path as a simulation saw it: the deterministic path (`run` null), or Monte Carlo
 * run `run` (0-based), redrawn from the inputs' seed exactly as `simulate` drew it.
 */
export function replayPath(inputs: SimulationInputs, strategyId: string, run: number | null): PathResult {
  if (run === null) return runPath(inputs, strategyId);
  const tl = timeline(inputs);
  const rng = mulberry32(inputs.simulation.seed);
  let draws = drawPaths(inputs, tl, rng);
  for (let r = 0; r < run; r++) draws = drawPaths(inputs, tl, rng);
  return runPath(inputs, strategyId, draws);
}

/**
 * `replayPath`, handing the event loop back every `yieldEvery` redrawn runs, so a server stays
 * responsive while it redraws the runs before the one asked for.
 */
export async function replayPathAsync(
  inputs: SimulationInputs,
  strategyId: string,
  run: number | null,
  opts: { yieldEvery?: number } = {},
): Promise<PathResult> {
  if (run === null) return runPath(inputs, strategyId);
  const tl = timeline(inputs);
  const rng = mulberry32(inputs.simulation.seed);
  let draws = drawPaths(inputs, tl, rng);
  for (let r = 1; r <= run; r++) {
    draws = drawPaths(inputs, tl, rng);
    if (r % (opts.yieldEvery ?? 50) === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return runPath(inputs, strategyId, draws);
}

interface EarnerState {
  input: EarnerInput;
  /** Yearly salary and target bonus as of this year: both get the raise each January. */
  salaryCents: number;
  bonusTargetCents: number;
  /** Monthly benefit as of this year: entered in today's dollars, raised with inflation each January. */
  socialSecurityMonthlyCents: number;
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
  /** Working last month: leaving a job forfeits unvested match, and the next job starts service over. */
  employed: boolean;
  /** Month index the current job started (negative before the first simulated month); null when its match vests at once. */
  hiredAt: number | null;
  /** Match from the current job paid in while not fully vested, with its earnings: part of `traditional`. */
  matchAtRiskCents: number;
  /** The share of it vested this month. */
  vestedBps: number;
}

/** What one month's paychecks came to, across the household. */
interface Pay {
  grossCents: number;
  taxCents: number;
  /**
   * The federal, state and local income tax in `taxCents` (payroll tax is the rest), for the April
   * true-up. The match step lowers both by the tax its deferrals save, as a paycheck's withholding would.
   */
  incomeTaxCents: number;
  contributionsCents: number;
  matchCents: number;
  netCents: number;
  /** The severance in `netCents`, after withholding. */
  severanceNetCents: number;
  /** Each earner's wages this month, in `earners` order. */
  wagesCents: number[];
  /** Federal bracket plus state and local rate on the next dollar of ordinary income. */
  marginalBps: number;
  /**
   * Each earner's income this month that counts toward AGI: wages after Traditional deferrals,
   * bonuses, severance, benefits, taxable Social Security. The match step lowers it as it defers more.
   */
  agiByEarnerCents: number[];
  /** The bonuses and severance in `agiByEarnerCents`: paid once, so never annualized. */
  oneOffByEarnerCents: number[];
  /** Each earner's taxable Social Security this month: part of AGI, but left out of state and local tax. */
  socialSecurityByEarnerCents: number[];
  bonusGrossCents: number;
  /** The bonus after deferrals and withholding, set aside for the bonus rule. */
  bonusNetCents: number;
}

/** One strategy's household, played month by month (the monthly loop in spec section 3). */
class Household {
  private readonly debts: DebtState[];
  /** Debts with a balance at the start: the ones payoffs count. A card paid in full every month isn't a debt being paid off. */
  private readonly startingDebts: DebtState[];
  private readonly earners: EarnerState[];
  /** The household's estimated score; null when no score was entered. */
  private readonly credit: CreditScore | null;
  /**
   * Loans carrying planned borrowing → the share of their interest that counts as planned-loan
   * interest: 1 for a planned loan, its share of the balance for a refinance loan that took one.
   */
  private readonly plannedShare = new Map<string, number>();
  /** Refinance offers already taken, by index; each is used once. */
  private readonly usedOffers = new Set<number>();
  /** Debt id → the refinance loan that took its balance. */
  private readonly refinancedInto = new Map<string, string>();
  /** Each month's deductible interest and income, for the April true-up and for interest after tax once the path is done. */
  private readonly deductions: DeductionMonth[] = [];
  /** Income tax withheld each calendar year (`Pay.incomeTaxCents`), for the April true-up. */
  private readonly withheld = new Map<number, number>();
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
    this.startingDebts = this.debts.filter((d) => balanceOf(d) > 0 && !d.paidInFull);
    // One household score, starting from the lowest one entered.
    const scores = inputs.credit.scores.map((s) => s.score);
    this.credit = scores.length
      ? new CreditScore({
          score: Math.min(...scores),
          utilizationBps: this.utilization(),
          lateMonths: inputs.credit.latePayments.map((l) => tl.monthIndexOf(l.month)),
          inquiries: inputs.credit.hardInquiries,
        })
      : null;
    this.earners = inputs.earners.map((e) => ({
      input: e,
      salaryCents: e.grossSalaryCents ?? 0,
      bonusTargetCents: e.bonusTargetCents ?? 0,
      socialSecurityMonthlyCents: e.socialSecurityMonthlyCents ?? 0,
      retiresAt: Math.max(0, ((e.retirementAge ?? 0) - (e.age ?? 0)) * 12),
      socialSecurityAt: Math.max(0, (Math.max(e.retirementAge ?? 0, 62) - (e.age ?? 0)) * 12),
      wasOut: false,
      unemploymentLeftCents: 0,
      ytdWagesCents: 0,
      ytdDeferralCents: 0,
      ytd457Cents: 0,
      employed: true,
      hiredAt: e.hireMonth ? tl.monthIndexOf(e.hireMonth) : null,
      matchAtRiskCents: 0,
      vestedBps: 10_000,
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
    const { taxes, simulation } = this.inputs;
    const savings = interestTaxSavings(this.deductions, taxes, simulation.inflationBps);
    let before = 0;
    let after = 0;
    for (const [m, rec] of months.entries()) {
      rec.interestAfterTaxCents = rec.interestCents - savings[m]!;
      before += rec.interestCents;
      after += rec.interestAfterTaxCents;
      rec.cumulativeInterestCents = before;
      rec.cumulativeInterestAfterTaxCents = after;
    }
    // A debt moved into a refinance loan is paid off when that loan is.
    const byId = new Map(this.debts.map((d) => [d.id, d]));
    const paidOffAt = (d: DebtState): number | null => {
      const into = this.refinancedInto.get(d.id);
      return into ? paidOffAt(byId.get(into)!) : d.paidOffAt;
    };
    return {
      strategyId: this.strategy.id,
      months,
      payoffs: Object.fromEntries(this.startingDebts.map((d) => [d.id, paidOffAt(d)])),
      debtNames: this.debts.map((d) => ({ id: d.id, name: d.name })),
    };
  }

  private month(m: number): MonthRecord {
    const { year, month } = this.tl.calendar(m);
    if (m === 0 || month === 1) this.newYear(year, m);
    const settled = month === 4 ? this.trueUp(m, year - 1) : 0;
    const refund = Math.max(0, settled);
    const owed = Math.max(0, -settled);

    const pay = this.income(m, year, month);
    this.pay = pay;
    const spending = this.spending(m, month);
    // Escrow and PMI as charged this month (in `spending`), for this month's obligations.
    const escrowAndPmi = sum(this.debts.map((d) => d.escrowCents + (balanceOf(d) > 0 ? d.pmiCents : 0)));

    this.events = { missedPayments: [], shortfallBorrowingCents: 0, tapped401k: false, newLoans: [], refinanced: [], pmiRemoved: [] };

    // ACCRUE
    const interest = new Map<string, number>();
    for (const d of this.debts) interest.set(d.id, accrue(d, m));
    this.grow(m);

    // MINIMUMS: cover any shortfall in the strategy's order, then spending and any tax owed, then each minimum.
    const dues = new Map(this.debts.map((d) => [d.id, minimumDue(d, interest.get(d.id)!)]));
    const bills = spending + owed;
    let available = pay.netCents;
    const need = bills + sum([...dues.values()]) - available;
    if (need > 0) available += this.coverShortfall(need, m);
    if (available < bills) {
      this.shortfallLoan(bills - available);
      available = 0;
    } else available -= bills;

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
        // 401(k) loans aren't reported to the credit bureaus.
        if (!d.internal) this.credit?.latePayment(m);
        continue;
      }
      payDebt(d, due, 'minimum', m);
      if (d.internal) this.traditional += due;
      paidOnTime(d);
      paid.set(d.id, due);
      available -= due;
      minimums += due;
    }
    // A minimum that can't be met in full still gets whatever is left (it's still late), so no
    // money reaches the strategy while a required payment goes short.
    for (const id of this.events.missedPayments) {
      if (available <= 0) break;
      const d = this.debts.find((x) => x.id === id)!;
      const x = payDebt(d, Math.min(available, dues.get(id)!), 'minimum', m);
      if (d.internal) this.traditional += x;
      paid.set(id, x);
      available -= x;
      minimums += x;
    }

    // LEFTOVER: cards paid in full every month first, then the strategy's steps, then the bonus by the bonus rule
    const leftover = available;
    let rest = this.payStatements(leftover, m, paid);
    if (this.beforeLoan(m)) rest = this.payCardsDown(rest, m, paid);
    for (const step of this.strategy.steps) {
      if (rest <= 0) break;
      rest = this.allocate(step, rest, m, year, paid);
    }
    if (pay.bonusNetCents > 0) this.allocateLumpSum(this.strategy.bonus, pay.bonusNetCents, m, year, paid);
    if (refund > 0) this.allocateLumpSum(this.strategy.refund, refund, m, year, paid);
    this.recordDeductions(year, interest, paid);
    this.withheld.set(year, (this.withheld.get(year) ?? 0) + this.pay.incomeTaxCents);

    // PAYOFFS, then CREDIT: closing an installment loan dips the score briefly. PMI comes off once
    // the balance falls to the drop LTV; it's no longer owed from next month.
    for (const d of this.debts) {
      if (d.pmiCents > 0 && d.pmiDrop && balanceOf(d) * 10_000 <= d.pmiDrop.ltvBps * d.pmiDrop.homeValueCents) {
        d.pmiCents = 0;
        this.events.pmiRemoved.push(d.id);
      }
    }
    for (const d of this.debts) {
      if (d.paidOffAt !== null || balanceOf(d) > 0 || this.refinancedInto.has(d.id)) continue;
      d.paidOffAt = m;
      if (!d.isCard && !d.internal) this.credit?.payoff(m);
    }
    const utilizationBps = this.utilization();
    const creditScore = this.credit?.scoreAt(m, utilizationBps) ?? null;
    this.refinance(m, creditScore, dues, paid, leftover);
    this.borrowPlanned(m, creditScore);
    // Whoever retires as the simulation ends leaves their job now, so the last balances are what they keep.
    if (m === this.tl.months - 1) {
      for (const e of this.earners) if (e.employed && e.retiresAt === this.tl.months) this.leaveJob(e, m + 1, true);
    }

    return {
      month: this.tl.labels[m]!,
      debts: Object.fromEntries(
        (this.detail ? this.debts : []).map((d) => [
          d.id,
          {
            balanceCents: balanceOf(d),
            buckets: d.buckets.map((b) => ({ aprBps: rateOf(d, b, m), balanceCents: b.balanceCents })),
            // A loan taken out this month has neither yet.
            interestCents: interest.get(d.id) ?? 0,
            paidCents: paid.get(d.id) ?? 0,
          },
        ]),
      ),
      totalDebtCents: sum(this.external().map(balanceOf)),
      mortgageDebtCents: sum(this.debts.filter((d) => d.isMortgage).map(balanceOf)),
      openDebts: this.external().filter((d) => balanceOf(d) > 0).length,
      interestCents: sum(this.external().map((d) => interest.get(d.id) ?? 0)),
      // Filled in once the whole path is known (`play`).
      interestAfterTaxCents: 0,
      cumulativeInterestCents: 0,
      cumulativeInterestAfterTaxCents: 0,
      obligationsCents: sum([...dues.values()]) + escrowAndPmi,
      utilizationBps,
      creditScore,
      scoreBand: creditScore === null ? null : bandOf(creditScore),
      grossPayCents: pay.grossCents,
      taxCents: pay.taxCents,
      contributionsCents: this.pay.contributionsCents,
      matchCents: this.pay.matchCents,
      unvestedMatchCents: this.unvestedMatch(),
      netPayCents: pay.netCents,
      severanceNetCents: pay.severanceNetCents,
      spendingCents: spending,
      minimumsCents: minimums,
      leftoverCents: leftover,
      bonusGrossCents: pay.bonusGrossCents,
      bonusNetCents: pay.bonusNetCents,
      taxRefundCents: refund,
      taxOwedCents: owed,
      cashCents: this.cash,
      bufferMonths: this.essential > 0 ? this.cash / this.essential : null,
      traditionalCents: this.traditional + this.retirementLoanBalance(),
      retirementLoanCents: this.retirementLoanBalance(),
      rothCents: this.roth,
      taxableCents: this.taxable,
      hsaCents: this.hsa,
      collateralCents: sum(this.collateral.map((c) => c.valueCents)),
      plannedLoanInterestCents: Math.round(sum([...this.plannedShare].map(([id, s]) => (interest.get(id) ?? 0) * s))),
      netWorthCents: this.netWorth(),
      events: this.events,
    };
  }

  /**
   * This month's deductible interest and income, for interest after tax once the path is done.
   * Payments go to unpaid interest first; only interest paid counts. One return when filing
   * jointly, else one per earner, each loan on its owner's (the first earner's when unknown).
   */
  private recordDeductions(year: number, interest: Map<string, number>, paid: Map<string, number>) {
    const joint = this.inputs.taxes.filingStatus === 'married_joint';
    const agi = this.pay.agiByEarnerCents;
    const oneOff = this.pay.oneOffByEarnerCents;
    const ss = this.pay.socialSecurityByEarnerCents;
    const returns: DeductionReturn[] = joint
      ? [{ agiCents: sum(agi), oneOffCents: sum(oneOff), socialSecurityCents: sum(ss), studentInterestCents: 0, mortgageInterestCents: 0 }]
      : agi.map((agiCents, i) => ({ agiCents, oneOffCents: oneOff[i]!, socialSecurityCents: ss[i]!, studentInterestCents: 0, mortgageInterestCents: 0 }));
    for (const d of this.debts) {
      if (!d.deduction) continue;
      d.unpaidInterestCents += interest.get(d.id) ?? 0;
      const paidInterest = Math.min(paid.get(d.id) ?? 0, d.unpaidInterestCents);
      d.unpaidInterestCents -= paidInterest;
      const owner = Math.max(0, this.earners.findIndex((e) => e.input.userId === d.ownerUserId));
      const r = returns[joint ? 0 : owner];
      if (!r) continue;
      if (d.deduction === 'student') r.studentInterestCents += paidInterest;
      else r.mortgageInterestCents += paidInterest;
    }
    this.deductions.push({ year, returns });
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
    for (const e of this.earners) e.matchAtRiskCents = market(e.matchAtRiskCents);
    for (const c of this.collateral) c.valueCents = Math.round(c.valueCents * c.factor);
  }

  /**
   * BORROW: this month's planned loans, at the rate for this month's score band, repaid from next
   * month over their term. A car or home loan adds what it buys; other loans' money is spent.
   */
  private borrowPlanned(m: number, score: number | null) {
    this.inputs.credit.plannedBorrowing.forEach((p, i) => {
      if (this.tl.monthIndexOf(p.month) !== m) return;
      const aprBps = loanRate(this.inputs.credit.rateTable, p.type, score === null ? null : bandOf(score));
      const minimum = { rule: 'fixed' as const, fixedCents: amortizedPayment(p.amountCents, aprBps, p.termMonths), percentBps: 0, floorCents: 0 };
      const loan = newLoan(`planned-${i + 1}`, `${LOAN_NAMES[p.type]} (planned)`, aprBps, minimum, false);
      loan.isMortgage = p.type === 'mortgage';
      // A HELOC's interest is deductible only for some uses, so only home and student loans count.
      loan.deduction = p.type === 'mortgage' ? 'mortgage' : p.type === 'student' ? 'student' : null;
      // Car, home and home-equity loans are secured; a student loan may be federal.
      loan.refinanceable = p.type === 'personal' || p.type === 'other';
      borrow(loan, p.amountCents, aprBps);
      this.debts.push(loan);
      this.plannedShare.set(loan.id, 1);
      if (p.type === 'auto') this.collateral.push({ valueCents: p.amountCents, factor: (1 - CAR_DEPRECIATION_BPS / 10_000) ** (1 / 12) });
      if (p.type === 'mortgage') this.collateral.push({ valueCents: p.amountCents, factor: 1 });
      this.credit?.newLoan(m);
      this.events.newLoans.push(loan.name);
    });
  }

  /**
   * REFINANCE, when the strategy's policy says go: an offer the score qualifies for takes cards and
   * unsecured loans whose blended APR is above its own, highest first, into one loan over its term,
   * the fee added. It takes only what the household can repay: the new payment must fit within the
   * minimums of the debts it takes plus this month's leftover, so a debt that would break that is
   * skipped. It goes when it saves at least the minimum: interest to clear the debts at what the
   * household pays on them now (this month's payments, at least their minimums), against interest
   * on the new loan at that payment (or its own, if higher) plus the fee. Of several offers, the one
   * that saves most. One refinance a month, and none just before a planned loan.
   */
  private refinance(m: number, score: number | null, dues: Map<string, number>, paid: Map<string, number>, leftover: number) {
    const policy = this.strategy.refinance;
    if (policy.policy === 'never' || score === null || this.beforeLoan(m)) return;
    let best: { index: number; moving: DebtState[]; balance: number; savings: number } | null = null;
    for (const [index, o] of this.inputs.credit.refinanceOffers.entries()) {
      if (this.usedOffers.has(index) || score < o.minScore) continue;
      const candidates = this.debts
        .filter((d) => d.refinanceable && balanceOf(d) > 0 && blendedAprBps(d, m) > o.aprBps)
        .sort((a, b) => blendedAprBps(b, m) - blendedAprBps(a, m) || (a.id < b.id ? -1 : 1));
      const moving: DebtState[] = [];
      let principal = 0;
      let minimums = 0;
      for (const d of candidates) {
        const p = principal + balanceOf(d);
        const due = minimums + (dues.get(d.id) ?? 0);
        if (amortizedPayment(p + share(p, o.feeBps), o.aprBps, o.termMonths) > due + leftover) continue;
        moving.push(d);
        principal = p;
        minimums = due;
      }
      if (!principal) continue;
      const oldAprBps = Math.round(sum(moving.map((d) => balanceOf(d) * blendedAprBps(d, m))) / principal);
      const balance = principal + share(principal, o.feeBps);
      const current = Math.max(minimums, sum(moving.map((d) => paid.get(d.id) ?? 0)));
      const after = Math.max(current, amortizedPayment(balance, o.aprBps, o.termMonths));
      const savings = interestToRepay(principal, oldAprBps, current) - interestToRepay(balance, o.aprBps, after) - (balance - principal);
      if (savings >= policy.minSavingsCents && (!best || savings > best.savings)) best = { index, moving, balance, savings };
    }
    if (!best) return;
    const { index, moving, balance } = best;
    const o = this.inputs.credit.refinanceOffers[index]!;
    const minimum = { rule: 'fixed' as const, fixedCents: amortizedPayment(balance, o.aprBps, o.termMonths), percentBps: 0, floorCents: 0 };
    const loan = newLoan(`refi-${index + 1}`, o.label, o.aprBps, minimum, false);
    borrow(loan, balance, o.aprBps);
    this.debts.push(loan);
    // Planned borrowing it takes keeps counting as planned-loan interest, by its share of the balance.
    const planned = sum(moving.map((d) => balanceOf(d) * (this.plannedShare.get(d.id) ?? 0))) / sum(moving.map(balanceOf));
    if (planned > 0) this.plannedShare.set(loan.id, planned);
    // Paid off by the new loan; a card stays open with its limit.
    for (const d of moving) {
      for (const b of d.buckets) Object.assign(b, { balanceCents: 0, deferredCents: 0 });
      this.refinancedInto.set(d.id, loan.id);
    }
    this.usedOffers.add(index);
    this.credit?.newLoan(m);
    this.events.refinanced.push(o.label);
  }

  /**
   * Pre-borrowing mode (spec section 2): from `preBorrowingMonths` before a planned loan through its
   * month, card utilization is pushed under 10% and no refinance adds an inquiry.
   */
  private beforeLoan(m: number): boolean {
    const n = this.strategy.preBorrowingMonths;
    if (n <= 0) return false;
    return this.inputs.credit.plannedBorrowing.some((p) => {
      const at = this.tl.monthIndexOf(p.month);
      return m >= at - n && m <= at;
    });
  }

  /**
   * Clears the cards paid in full every month, highest APR first: from `cents`, then from cash and
   * taxable investments, whatever the strategy. Nothing is borrowed or taken from a 401(k) for it:
   * what's left is carried at the card's APR, and tried again next month. Returns what's left of `cents`.
   */
  private payStatements(cents: number, m: number, paid: Map<string, number>): number {
    let rest = cents;
    const cards = this.debts.filter((d) => d.paidInFull && balanceOf(d) > 0);
    for (const d of cards.sort((a, b) => currentAprBps(b, m) - currentAprBps(a, m))) {
      const owed = balanceOf(d);
      if (owed > rest) rest += this.coverShortfall(owed - rest, m, OWN_MONEY);
      const x = payDebt(d, rest, 'extra', m);
      paid.set(d.id, (paid.get(d.id) ?? 0) + x);
      rest -= x;
    }
    return rest;
  }

  /** Pays cards down, highest APR first, until utilization is just under 10%. Returns what's left. */
  private payCardsDown(cents: number, m: number, paid: Map<string, number>): number {
    // Every card's limit counts, as in `utilization`, including cards with nothing on them.
    const withLimits = this.debts.filter((d) => d.isCard && d.creditLimitCents);
    const allowed = Math.floor((sum(withLimits.map((d) => d.creditLimitCents!)) * 999) / 10_000);
    let over = sum(withLimits.map(balanceOf)) - allowed;
    let rest = cents;
    const cards = withLimits.filter((d) => balanceOf(d) > 0);
    for (const d of cards.sort((a, b) => currentAprBps(b, m) - currentAprBps(a, m))) {
      if (over <= 0 || rest <= 0) break;
      const x = payDebt(d, Math.min(rest, over), 'extra', m);
      paid.set(d.id, (paid.get(d.id) ?? 0) + x);
      rest -= x;
      over -= x;
    }
    return rest;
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

  /** Covers up to `need` from the strategy's shortfall sources (only those in `allowed`, if given), in order. Returns what it found. */
  private coverShortfall(need: number, m: number, allowed?: ShortfallSource[]): number {
    const floor = this.inputs.assets.minimumCheckingCents;
    let rest = need;
    for (const source of this.strategy.shortfallOrder) {
      if (rest <= 0) break;
      if (allowed && !allowed.includes(source)) continue;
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

  /**
   * Borrows from the 401(k), up to the plan cap on the vested balance. The loan is re-amortized over
   * the full term on each top-up.
   */
  private retirementLoan(need: number): number {
    let loan = this.debts.find((d) => d.id === RETIREMENT_LOAN_ID);
    const owed = loan ? balanceOf(loan) : 0;
    const vested = this.vestedTraditional();
    const cap = Math.min(RETIREMENT_LOAN.maxCents, share(vested + owed, RETIREMENT_LOAN.maxShareBps)) - owed;
    const x = Math.max(0, Math.min(need, cap, vested));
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
   * Withdraws from Traditional (vested money only), then Roth, enough to net `need`. Traditional
   * dollars pay income tax at the marginal rate and, before 59½, the early-withdrawal penalty. Roth withdrawals from 59½
   * are qualified and tax-free (the five-year rule is assumed met); before then, with no record of
   * contributions versus earnings, they're taxed and penalized like Traditional. Returns what it netted.
   */
  private withdraw(need: number, m: number): number {
    const oldest = Math.max(...this.earners.map((e) => (e.input.age ?? 0) + m / 12));
    const qualified = oldest >= 59.5;
    const penalty = qualified ? 0 : this.table.retirement.earlyWithdrawalPenaltyBps;
    const taxedKeepBps = Math.max(1, 10_000 - penalty - this.pay.marginalBps);
    let rest = need;
    /** Takes enough of `balance` to net `rest` at `keepBps`, or all of it; returns the gross taken. */
    const take = (balance: number, keepBps: number) => {
      const wanted = Math.ceil((rest * 10_000) / keepBps);
      const gross = Math.min(wanted, Math.max(0, balance));
      rest -= gross === wanted ? rest : Math.floor((gross * keepBps) / 10_000);
      return gross;
    };
    const fromTrad = take(this.vestedTraditional(), taxedKeepBps);
    const fromRoth = rest > 0 ? take(this.roth, qualified ? 10_000 : taxedKeepBps) : 0;
    if (!fromTrad && !fromRoth) return 0;
    this.traditional -= fromTrad;
    this.roth -= fromRoth;
    this.events.tapped401k = true;
    return need - rest;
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
   * YEARLY, in April: `year`'s income tax (interestDeduction.ts, interest deductions included)
   * settled against what was withheld, in whole dollars as on a return. Positive is a refund,
   * negative an amount owed; 0 for a year before the first simulated month.
   */
  private trueUp(m: number, year: number): number {
    // `year`'s months are the ones before this January (index m − 3), back to its own January.
    const rows = this.deductions.slice(Math.max(0, m - 15), Math.max(0, m - 3));
    if (!rows.length) return 0;
    const { taxCents } = yearIncomeTax(rows, this.inputs.taxes, this.inputs.simulation.inflationBps);
    const cents = (this.withheld.get(year) ?? 0) - taxCents;
    const dollars = Math.round(Math.abs(cents) / 100) * 100;
    return cents < 0 ? -dollars : dollars;
  }

  /**
   * YEARLY, in January (and the first month): this year's tax table and fresh year-to-date
   * counters. After the first year, raises, Social Security increases and spending inflation too.
   */
  private newYear(year: number, m: number) {
    this.table = taxYear(year, this.inputs.simulation.inflationBps);
    for (const e of this.earners) Object.assign(e, { ytdWagesCents: 0, ytdDeferralCents: 0, ytd457Cents: 0 });
    if (m === 0) return;
    for (const e of this.earners) {
      e.salaryCents = grow(e.salaryCents, e.input.annualRaiseBps);
      e.bonusTargetCents = grow(e.bonusTargetCents, e.input.annualRaiseBps);
      e.socialSecurityMonthlyCents = grow(e.socialSecurityMonthlyCents, this.inputs.simulation.inflationBps);
    }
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
   * less withholding. Federal tax is the annual tax on this month's pay annualized, a twelfth at a
   * time: one return when filing jointly, else one per earner; state and local tax are flat rates. A bonus is paid in its months as
   * target × rating × company factor, withheld at the flat supplemental rate, and kept apart from
   * the monthly budget (spec pitfall: bonuses are lump-sum events).
   */
  private income(m: number, year: number, calendarMonth: number): Pay {
    const t = this.table;
    const tx = this.inputs.taxes;
    const local = (cents: number) => share(cents, tx.stateTaxBps) + share(cents, tx.localTaxBps);
    let gross = 0;
    /** Each earner's ordinary income this month: what their own return taxes when not filing jointly. */
    const ordinary = this.earners.map(() => 0);
    let payroll = 0;
    let contributions = 0;
    let wageDeferrals = 0;
    let match = 0;
    let bonusGross = 0;
    let bonusTax = 0;
    let bonusNet = 0;
    let supplemental = 0;
    let severanceNet = 0;
    /** The income tax (not payroll tax) withheld at the supplemental rate, on severance and bonuses. */
    let supplementalIncomeTax = 0;
    /** Each earner's taxable income withheld at the supplemental rate (severance, bonuses), for AGI. */
    const supplementalIncome = this.earners.map(() => 0);
    const socialSecurity = this.earners.map(() => 0);
    const wagesCents: number[] = [];
    this.shock = false;
    this.earners.forEach((e, i) => {
      const retired = m >= e.retiresAt;
      const out = !retired && this.draws.outOfWork[i]![m]!;
      this.vest(e, i, m, !retired && !out, retired);
      const wages = retired || out ? 0 : Math.round(e.salaryCents / 12);
      wagesCents.push(wages);
      if (retired && m >= e.socialSecurityAt && e.socialSecurityMonthlyCents) {
        // Up to 85% of benefits are federally taxable; states mostly don't tax them.
        gross += e.socialSecurityMonthlyCents;
        socialSecurity[i] = share(e.socialSecurityMonthlyCents, 8500);
        ordinary[i]! += socialSecurity[i]!;
      }
      if (out) {
        this.shock = true;
        const weekly = e.input.unemploymentWeeklyCents ?? 0;
        if (!e.wasOut) {
          e.unemploymentLeftCents = weekly * (e.input.unemploymentMaxWeeks ?? 0);
          const severance = Math.round(((e.input.severanceWeeks ?? 0) * e.salaryCents) / 52);
          if (severance) {
            const incomeTax = share(severance, t.supplementalRateBps) + local(severance);
            const tax = incomeTax + payrollTax(severance, e.ytdWagesCents, t);
            e.ytdWagesCents += severance;
            gross += severance;
            severanceNet += severance - tax;
            supplemental += tax;
            supplementalIncomeTax += incomeTax;
            supplementalIncome[i]! += severance;
          }
        }
        // Benefits are federally and state taxable, without payroll tax.
        const benefits = Math.min(e.unemploymentLeftCents, Math.round((weekly * 52) / 12));
        e.unemploymentLeftCents -= benefits;
        gross += benefits;
        ordinary[i]! += benefits;
      }
      e.wasOut = out;
      if (!wages) return;
      const d = this.defer(e, wages, year, true);
      contributions += d.deferredCents;
      wageDeferrals += d.deferredCents;
      match += d.matchCents;
      gross += wages;
      ordinary[i]! += wages - d.traditionalCents;
      payroll += payrollTax(wages, e.ytdWagesCents, t);
      e.ytdWagesCents += wages;

      const { bonusMonths, matchOnBonus } = e.input;
      if (!e.bonusTargetCents || !bonusMonths.includes(calendarMonth)) return;
      const multiplier = this.draws.bonusMultiplierBps[i]![year - this.tl.startYear] ?? 10_000;
      const bonus = Math.round((e.bonusTargetCents * multiplier) / 10_000 / bonusMonths.length);
      const b = this.defer(e, bonus, year, matchOnBonus);
      const taxed = bonus - b.traditionalCents;
      const incomeTax = share(taxed, t.supplementalRateBps) + local(taxed);
      const tax = incomeTax + payrollTax(bonus, e.ytdWagesCents, t);
      supplementalIncomeTax += incomeTax;
      e.ytdWagesCents += bonus;
      contributions += b.deferredCents;
      match += b.matchCents;
      bonusGross += bonus;
      supplementalIncome[i]! += taxed;
      bonusTax += tax;
      bonusNet += bonus - b.deferredCents - tax;
    });
    // Filing jointly is one return on the household's income; any other status is one per earner.
    const status = tx.filingStatus ?? 'single';
    let federal = 0;
    let federalMarginalBps = 0;
    for (const income of status === 'married_joint' ? [sum(ordinary)] : ordinary) {
      const fed = federalTax(income * 12, status, t);
      federal += Math.round(fed.taxCents / 12);
      federalMarginalBps = Math.max(federalMarginalBps, fed.marginalBps);
    }
    const stateTax = local(sum(ordinary) - sum(socialSecurity));
    const tax = federal + payroll + stateTax + supplemental;
    return {
      grossCents: gross,
      taxCents: tax + bonusTax,
      incomeTaxCents: federal + stateTax + supplementalIncomeTax,
      contributionsCents: contributions,
      matchCents: match,
      netCents: gross - wageDeferrals - tax,
      severanceNetCents: severanceNet,
      bonusGrossCents: bonusGross,
      bonusNetCents: bonusNet,
      wagesCents,
      marginalBps: federalMarginalBps + tx.stateTaxBps + tx.localTaxBps,
      agiByEarnerCents: ordinary.map((o, i) => o + supplementalIncome[i]!),
      oneOffByEarnerCents: supplementalIncome,
      socialSecurityByEarnerCents: socialSecurity,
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
    if (e.vestedBps < 10_000) e.matchAtRiskCents += matchCents;
    return { traditionalCents, deferredCents, matchCents };
  }

  /**
   * VESTING, each month before pay. A job that ended (a job loss or a contract's end, with or
   * without time out of work, or retirement) takes its unvested match with it (`leaveJob`); the
   * next job starts service over. Then this month's vested share.
   */
  private vest(e: EarnerState, i: number, m: number, employed: boolean, retired: boolean) {
    const left = this.draws.jobEnded[i]![m]! || (e.employed && !employed);
    if (left) this.leaveJob(e, m, retired);
    if (employed && (left || !e.employed)) e.hiredAt = m;
    e.employed = employed;
    e.vestedBps = this.vestedAt(e, m);
    if (e.vestedBps === 10_000) e.matchAtRiskCents = 0;
  }

  /** Leaving a job before month `m` forfeits its match not yet vested, unless retiring at the normal retirement age. */
  private leaveJob(e: EarnerState, m: number, retiring: boolean) {
    const at = e.matchAtRiskCents;
    const keepsAll = retiring && (e.input.retirementAge ?? 0) >= NORMAL_RETIREMENT_AGE;
    if (!keepsAll) this.traditional -= Math.min(this.traditional, at - share(at, this.vestedAt(e, m)));
    e.matchAtRiskCents = 0;
  }

  /** The share of the current job's match vested at the start of month `m`. */
  private vestedAt(e: EarnerState, m: number): number {
    return e.hiredAt === null ? 10_000 : vestedBps(e.input.vestingSchedule, e.input.vestingYears, m - e.hiredAt);
  }

  /** Match the household would lose on leaving every job now. */
  private unvestedMatch(): number {
    return sum(this.earners.map((e) => e.matchAtRiskCents - share(e.matchAtRiskCents, e.vestedBps)));
  }

  /** Traditional money the household can borrow or withdraw: all but unvested match. */
  private vestedTraditional(): number {
    return Math.max(0, this.traditional - this.unvestedMatch());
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
      const cost = Math.min(rest, share(deferral, costBps));
      e.ytdDeferralCents += deferral;
      this.traditional += trad + matched;
      this.roth += deferral - trad;
      this.pay.agiByEarnerCents[i]! -= trad;
      this.pay.contributionsCents += deferral;
      this.pay.matchCents += matched;
      if (e.vestedBps < 10_000) e.matchAtRiskCents += matched;
      // The rest of the deferral is tax not withheld; the true-up mustn't hand it back again.
      this.pay.incomeTaxCents -= deferral - cost;
      this.pay.taxCents -= deferral - cost;
      this.pay.netCents -= cost;
      rest -= cost;
    });
    return rest;
  }

  /**
   * A bonus or a tax refund: through the leftover steps, skipping the match step (a lump sum can't
   * raise payroll deferrals), or split between debt, the emergency fund and spending.
   */
  private allocateLumpSum(rule: Strategy['bonus'], cents: number, m: number, year: number, paid: Map<string, number>) {
    if (rule.rule === 'leftover') {
      let rest = this.beforeLoan(m) ? this.payCardsDown(cents, m, paid) : cents;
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
  /**
   * Sensitivity runs after the main ones (spec section 4): `true` for up to SENSITIVITY_RUNS runs
   * per variant, or a smaller count. Off by default.
   */
  sensitivity?: boolean | { runs: number };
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
  const sensitivityRuns = opts.sensitivity ? Math.min(opts.sensitivity === true ? SENSITIVITY_RUNS : opts.sensitivity.runs, runs) : 0;
  // The base over the runs the variants repeat, to compare them with.
  const base = sensitivityRuns ? new Scorecard(inputs, tl.labels, sensitivityRuns, []) : null;
  for (let run = 0; run < runs; run++) {
    const draws = deterministic ? deterministicDraws(inputs, tl) : drawPaths(inputs, tl, rng);
    inputs.strategies.forEach((s, i) => {
      const path = new Household(inputs, s, tl, draws, false).play();
      card.add(i, run, path);
      if (base && run < sensitivityRuns) base.add(i, run, path);
    });
    yield;
  }
  const sensitivity = base ? yield* runSensitivity(inputs, tl, { runs: sensitivityRuns, seed, deterministic }, base) : undefined;
  return card.results({ seed, deterministic, sensitivity });
}

/** Every sensitivity variant over the same seeded runs (sensitivity.ts), yielding after each run. */
function* runSensitivity(
  inputs: SimulationInputs,
  tl: Timeline,
  o: { runs: number; seed: number; deterministic: boolean },
  base: Scorecard,
): Generator<void, SensitivityResults> {
  const variants: SensitivityResults['variants'] = [];
  for (const v of sensitivityVariants(inputs, tl)) {
    const rng = mulberry32(o.seed);
    const card = new Scorecard(v.inputs, tl.labels, o.runs, v.group === 'bonus' ? ['totalDebt'] : []);
    for (let run = 0; run < o.runs; run++) {
      const drawn = o.deterministic ? deterministicDraws(v.inputs, tl) : drawPaths(v.inputs, tl, rng);
      const draws = v.draws ? v.draws(drawn) : drawn;
      v.inputs.strategies.forEach((s, i) => card.add(i, run, new Household(v.inputs, s, tl, draws, false).play()));
      yield;
    }
    variants.push({ id: v.id, group: v.group, label: v.label, strategies: card.sensitivityRows() });
  }
  return { runs: o.runs, base: base.sensitivityRows(), variants };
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
