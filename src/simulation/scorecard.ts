import { LOAN_NAMES } from './credit.js';
import type { PathResult } from './engine.js';
import { GOALS } from './form.js';
import type { SimulationInputs } from './resolve.js';

/**
 * Outputs (spec section 4): what one path comes to, the scorecard across Monte Carlo runs (10th,
 * 50th and 90th percentile of each metric), the winner in each column, a weighted overall score,
 * and percentile bands over time for the charts. Money is reported in today's dollars.
 */

type Goal = (typeof GOALS)[number];

export interface MetricDef {
  id: string;
  label: string;
  /**
   * cents; month = a month number from the start (1 = the first simulated month); months = a
   * duration; percent; count; score = an estimated credit score.
   */
  unit: 'cents' | 'month' | 'months' | 'percent' | 'count' | 'score';
  better: 'lower' | 'higher';
  goal: Goal;
  /** Share of runs where something happened, rather than a value per run. */
  rate?: true;
  /** Left out of the results when no strategy has a value (nothing it measures happened). */
  optional?: true;
  /** Left out of the results unless the household has or plans a mortgage. */
  mortgageOnly?: true;
}

export const METRICS = [
  { id: 'interest', label: 'Total interest after tax', unit: 'cents', better: 'lower', goal: 'interest' },
  { id: 'debtFreeMonth', label: 'Debt-free (not counting the mortgage)', unit: 'month', better: 'lower', goal: 'debtFree' },
  { id: 'debtFreeAllMonth', label: 'Debt-free, mortgage included', unit: 'month', better: 'lower', goal: 'debtFree', mortgageOnly: true },
  { id: 'firstPayoffMonth', label: 'First debt paid off', unit: 'month', better: 'lower', goal: 'motivation' },
  { id: 'payoffsYear1', label: 'Debts paid off in year 1', unit: 'count', better: 'higher', goal: 'motivation' },
  { id: 'lowestBuffer', label: 'Lowest cash buffer', unit: 'months', better: 'higher', goal: 'safety' },
  { id: 'missedPaymentRuns', label: 'Runs with a missed payment', unit: 'percent', better: 'lower', goal: 'safety', rate: true },
  { id: 'tapped401kRuns', label: 'Runs that tap the 401(k)', unit: 'percent', better: 'lower', goal: 'safety', rate: true },
  { id: 'shortfallBorrowing', label: 'Shortfall borrowing', unit: 'cents', better: 'lower', goal: 'safety' },
  { id: 'retirement', label: 'Retirement savings after tax', unit: 'cents', better: 'higher', goal: 'retirement' },
  { id: 'retirementReadiness', label: 'Retirement income vs. today’s spending', unit: 'percent', better: 'higher', goal: 'retirement' },
  { id: 'netWorth5y', label: 'Net worth at 5 years', unit: 'cents', better: 'higher', goal: 'wealth' },
  { id: 'netWorth10y', label: 'Net worth at 10 years', unit: 'cents', better: 'higher', goal: 'wealth' },
  { id: 'netWorthEnd', label: 'Net worth at retirement', unit: 'cents', better: 'higher', goal: 'wealth' },
  { id: 'flexibleMonth', label: 'Obligations under 36% of take-home pay', unit: 'month', better: 'lower', goal: 'flexibility' },
  { id: 'monthsOver30Utilization', label: 'Months over 30% card utilization', unit: 'months', better: 'lower', goal: 'credit' },
  { id: 'plannedLoanScore', label: 'Credit score at the planned loan', unit: 'score', better: 'higher', goal: 'credit', optional: true },
  { id: 'plannedLoanInterest', label: 'Interest on planned loans', unit: 'cents', better: 'lower', goal: 'credit', optional: true },
] as const satisfies readonly MetricDef[];

export type MetricId = (typeof METRICS)[number]['id'];

/**
 * Flexibility (spec section 4): the month required payments first fall to this share of take-home
 * pay (bonuses and severance left out). An assumption, not on the form: 36% echoes the usual debt-to-income guideline.
 */
export const FLEXIBLE_OBLIGATIONS_BPS = 3600;

/**
 * Retirement readiness (spec section 4): savings are assumed to pay this share of themselves a year
 * (the usual 4% rule), on top of Social Security, against today's essential and discretionary
 * spending. An assumption, not on the form.
 */
export const SAFE_WITHDRAWAL_BPS = 400;

/** Bands over time come from at most this many runs, evenly spaced, so memory stays bounded. */
export const BAND_SAMPLE_RUNS = 1000;

/** A metric across runs. null where it never happened within the horizon (a debt never cleared). */
export interface Stat {
  p10: number | null;
  p50: number | null;
  p90: number | null;
}

export const SERIES = ['totalDebt', 'netWorth', 'bufferMonths', 'obligations', 'creditScore'] as const;
export type SeriesId = (typeof SERIES)[number];

/** A series' percentiles across runs, month by month. null where no run has a value. */
export interface Band {
  p10: Array<number | null>;
  p50: Array<number | null>;
  p90: Array<number | null>;
}

export interface StrategyResult {
  id: string;
  label: string;
  description: string;
  metrics: Record<MetricId, Stat | null>;
  /** 0–100 from the goal weights; higher is better. */
  overallScore: number;
  series: Record<SeriesId, Band>;
}

/** One strategy's scorecard in a sensitivity run. */
export interface SensitivityStrategy {
  id: string;
  metrics: Record<MetricId, Stat | null>;
  overallScore: number;
  /** Median total debt over time, in today's dollars; bonus variants only (spec chart 8). */
  totalDebt?: Array<number | null>;
}

export interface SensitivityResults {
  /** Runs behind each variant, and behind `base`. */
  runs: number;
  /** The unchanged inputs over the same runs, to compare each variant with. */
  base: SensitivityStrategy[];
  variants: Array<{ id: string; group: 'bonus' | 'returns' | 'jobLoss' | 'borrowing'; label: string; strategies: SensitivityStrategy[] }>;
}

export interface SimulationResults {
  version: 1;
  asOf: string;
  /** YYYY-MM of each simulated month. */
  months: string[];
  runs: number;
  seed: number;
  deterministic: boolean;
  metrics: MetricDef[];
  strategies: StrategyResult[];
  /** Strategy ids with the best median in each column; empty where every strategy ties. */
  winners: Record<MetricId | 'overall', string[]>;
  /** Planned loans taken out within the horizon, for marking charts. */
  plannedLoans: Array<{ month: string; label: string }>;
  /** What this version of the engine leaves out, for people reading the results. */
  notes: string[];
  /** Present when sensitivity runs were asked for. */
  sensitivity?: SensitivityResults;
}

export const ENGINE_NOTES = [
  'Credit scores are estimated from rules of thumb (card utilization, late payments, new loans, payoffs), starting from the lowest score entered.',
  'A refinance offer takes cards and unsecured loans above its APR into one loan, as much as the minimums they replace plus that month’s leftover can repay; mortgages, secured loans and federal student loans stay.',
  'Variable rates stay at today’s APR, and student-loan income-driven plans are not modelled yet. PMI comes off once the balance falls to the drop LTV of the home value entered.',
  'Taxes are withheld evenly through the year with the standard deduction (bonuses and severance at the flat supplemental rate), then each year’s income tax is settled the next April in whole dollars: a refund goes by the strategy’s refund rule, and an amount owed is paid from April’s take-home pay, then the shortfall order. A year whose April falls after the horizon isn’t settled.',
  'The settled tax, and interest after tax, count the student-loan and mortgage interest deductions on interest actually paid, one return per earner unless filing jointly (mortgage interest only as far as itemizing it with state and local income tax, within the SALT cap, beats the standard deduction, and federal only; property tax is left out).',
  'Employer match vests by years of service at the job (cliff or graded), counted from the month it started; leaving the job forfeits what isn’t vested, unless retiring at 65 or later, and the next job starts over. The Traditional balance entered counts as vested: only match paid in during the simulation is tracked. There is no year-end true-up.',
  'Retirement readiness assumes savings pay out 4% of themselves a year, plus Social Security as entered, against today’s essential and discretionary spending.',
  'Sensitivity runs repeat at most 200 of the runs, with the same seed, for each input changed.',
  'All spending is paid from cash in the month it happens; card balances only grow from interest, late fees and shortfall cash advances.',
  'A card paid in full every month is charged no interest on the balance it starts with, which is paid off in the first month from take-home pay, then cash and taxable investments, under every strategy. Any part they can’t cover is carried at the card’s APR until they can. It isn’t counted among the debts paid off.',
  'Collected but not modelled yet: disability benefit and waiting period, health out-of-pocket maximum, dependents, prepayment penalty, oldest account age and number of accounts. Changing them doesn’t change these results.',
];

// ─── One path ────────────────────────────────────────────────────────────────

export interface PathSummary {
  /** After tax (interestDeduction.ts). */
  interestCents: number;
  /** Month number (1 = first simulated month) non-mortgage debt first reaches zero; null if never. */
  debtFreeMonth: number | null;
  /** The same, counting the mortgage. */
  debtFreeAllMonth: number | null;
  firstPayoffMonth: number | null;
  payoffsYear1: number;
  lowestBufferMonths: number | null;
  missedPayment: boolean;
  tapped401k: boolean;
  shortfallBorrowingCents: number;
  retirementCents: number;
  /** Retirement income (SAFE_WITHDRAWAL_BPS of savings, plus Social Security) as a % of today's spending; null with no spending. */
  retirementReadinessPct: number | null;
  netWorth5yCents: number | null;
  netWorth10yCents: number | null;
  netWorthEndCents: number;
  monthsOver30Utilization: number;
  /** Month number obligations first fall to FLEXIBLE_OBLIGATIONS_BPS of take-home pay, severance left out; null if never. */
  flexibleMonth: number | null;
  /** The score in the month the first planned loan is taken out; null without one. */
  plannedLoanScore: number | null;
  /** Interest on planned loans over the horizon; null without one. */
  plannedLoanInterestCents: number | null;
}

/** Month `m`'s money divided by this is in today's dollars: inflation compounded to the month's end. */
export const monthDeflator = (inflationBps: number, m: number) => (1 + inflationBps / 10_000) ** ((m + 1) / 12);

/** What one strategy's path comes to. Money in today's dollars, deflated month by month. */
export function summarizePath(path: PathResult, inputs: SimulationInputs): PathSummary {
  const months = path.months;
  const deflator = (m: number) => monthDeflator(inputs.simulation.inflationBps, m);
  const real = (cents: number, m: number) => Math.round(cents / deflator(m));

  let interest = 0;
  let shortfall = 0;
  let debtFreeMonth: number | null = null;
  let debtFreeAllMonth: number | null = null;
  let flexibleMonth: number | null = null;
  let lowestBuffer: number | null = null;
  let over30 = 0;
  let plannedInterest = 0;
  let loanMonth = -1;
  let missed = false;
  let tapped = false;
  months.forEach((rec, m) => {
    interest += rec.interestAfterTaxCents / deflator(m);
    shortfall += rec.events.shortfallBorrowingCents / deflator(m);
    if (debtFreeMonth === null && rec.totalDebtCents - rec.mortgageDebtCents === 0) debtFreeMonth = m + 1;
    if (debtFreeAllMonth === null && rec.totalDebtCents === 0) debtFreeAllMonth = m + 1;
    // Severance is paid once and no pay follows it, so it doesn't make payments easier to carry.
    const usualPay = rec.netPayCents - rec.severanceNetCents;
    if (flexibleMonth === null && usualPay > 0 && rec.obligationsCents * 10_000 <= FLEXIBLE_OBLIGATIONS_BPS * usualPay) flexibleMonth = m + 1;
    if (rec.bufferMonths !== null) lowestBuffer = lowestBuffer === null ? rec.bufferMonths : Math.min(lowestBuffer, rec.bufferMonths);
    if (rec.utilizationBps !== null && rec.utilizationBps > 3000) over30 += 1;
    if (loanMonth < 0 && rec.events.newLoans.length) loanMonth = m;
    plannedInterest += rec.plannedLoanInterestCents / deflator(m);
    missed ||= rec.events.missedPayments.length > 0;
    tapped ||= rec.events.tapped401k;
  });

  const payoffMonths = Object.values(path.payoffs).filter((m): m is number => m !== null);
  const last = months.length - 1;
  const end = months[last]!;
  const keepBps = 10_000 - inputs.taxes.retirementTaxRateBps;
  const netWorthAt = (m: number) => (m <= last ? real(months[m]!.netWorthCents, m) : null);
  const retirementCents = real((end.traditionalCents * keepBps) / 10_000 + end.rothCents + end.taxableCents + end.hsaCents, last);
  // Social Security as entered (ssa.gov estimates are in today's dollars), against today's spending.
  const target = (inputs.spending.essentialMonthlyCents ?? 0) + (inputs.spending.discretionaryMonthlyCents ?? 0);
  const socialSecurity = inputs.earners.reduce((s, e) => s + (e.socialSecurityMonthlyCents ?? 0), 0);
  const income = (retirementCents * SAFE_WITHDRAWAL_BPS) / 10_000 / 12 + socialSecurity;
  return {
    interestCents: Math.round(interest),
    debtFreeMonth,
    debtFreeAllMonth,
    firstPayoffMonth: payoffMonths.length ? Math.min(...payoffMonths) + 1 : null,
    payoffsYear1: payoffMonths.filter((m) => m < 12).length,
    lowestBufferMonths: lowestBuffer,
    missedPayment: missed,
    tapped401k: tapped,
    shortfallBorrowingCents: Math.round(shortfall),
    retirementCents,
    retirementReadinessPct: target > 0 ? Math.round((income / target) * 1000) / 10 : null,
    netWorth5yCents: netWorthAt(59),
    netWorth10yCents: netWorthAt(119),
    netWorthEndCents: real(end.netWorthCents, last),
    monthsOver30Utilization: over30,
    flexibleMonth,
    plannedLoanScore: loanMonth < 0 ? null : months[loanMonth]!.creditScore,
    plannedLoanInterestCents: loanMonth < 0 ? null : Math.round(plannedInterest),
  };
}

// ─── Across runs ─────────────────────────────────────────────────────────────

/** Nearest-rank percentiles. */
export function percentiles(values: number[]): Stat {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
  return { p10: at(0.1), p50: at(0.5), p90: at(0.9) };
}

const SUMMARY_FIELD: Record<Exclude<MetricId, 'missedPaymentRuns' | 'tapped401kRuns'>, keyof PathSummary> = {
  interest: 'interestCents',
  debtFreeMonth: 'debtFreeMonth',
  debtFreeAllMonth: 'debtFreeAllMonth',
  firstPayoffMonth: 'firstPayoffMonth',
  payoffsYear1: 'payoffsYear1',
  lowestBuffer: 'lowestBufferMonths',
  shortfallBorrowing: 'shortfallBorrowingCents',
  retirement: 'retirementCents',
  retirementReadiness: 'retirementReadinessPct',
  netWorth5y: 'netWorth5yCents',
  netWorth10y: 'netWorth10yCents',
  netWorthEnd: 'netWorthEndCents',
  flexibleMonth: 'flexibleMonth',
  monthsOver30Utilization: 'monthsOver30Utilization',
  plannedLoanScore: 'plannedLoanScore',
  plannedLoanInterest: 'plannedLoanInterestCents',
};

/** Each metric's percentiles over the runs of one strategy. A value that never happened counts as the worst. */
export function metricStats(summaries: PathSummary[]): Record<MetricId, Stat | null> {
  const out = {} as Record<MetricId, Stat | null>;
  for (const def of METRICS) {
    if (def.id === 'missedPaymentRuns' || def.id === 'tapped401kRuns') {
      const field = def.id === 'missedPaymentRuns' ? 'missedPayment' : 'tapped401k';
      const pct = Math.round((summaries.filter((s) => s[field]).length * 10_000) / summaries.length) / 100;
      out[def.id] = { p10: pct, p50: pct, p90: pct };
      continue;
    }
    const values = summaries.map((s) => s[SUMMARY_FIELD[def.id]] as number | null);
    if (values.every((v) => v === null)) {
      out[def.id] = null;
      continue;
    }
    const worst = def.better === 'lower' ? Infinity : -Infinity;
    const stat = percentiles(values.map((v) => v ?? worst));
    const finite = (v: number | null) => (v === null || !Number.isFinite(v) ? null : v);
    out[def.id] = { p10: finite(stat.p10), p50: finite(stat.p50), p90: finite(stat.p90) };
  }
  return out;
}

/**
 * Winners and the overall score. Each goal scores every strategy 0–1 per metric (best median 1,
 * worst 0; a median that never happened counts as worst), averaged over the goal's metrics that
 * tell the strategies apart. The overall score is those goal scores weighted by the household's
 * goal weights, out of 100.
 */
export function scoreStrategies(
  rows: Array<{ id: string; metrics: Record<MetricId, Stat | null> }>,
  goalWeights: Record<Goal, number>,
): { winners: Record<MetricId | 'overall', string[]>; overall: Record<string, number> } {
  const winners = {} as Record<MetricId | 'overall', string[]>;
  const goalScores = new Map<Goal, number[][]>();
  for (const def of METRICS) {
    const sign = def.better === 'lower' ? -1 : 1;
    // Higher is better after the sign flip; a missing median is the worst.
    const scores = rows.map((r) => {
      const v = r.metrics[def.id]?.p50;
      return v === null || v === undefined ? -Infinity : sign * v;
    });
    const best = Math.max(...scores);
    const low = Math.min(...scores);
    if (best === low) {
      winners[def.id] = [];
      continue;
    }
    winners[def.id] = rows.filter((_, i) => scores[i] === best).map((r) => r.id);
    const lowFinite = Math.min(...scores.filter(Number.isFinite));
    const normalized = scores.map((s) => (!Number.isFinite(s) ? 0 : best === lowFinite ? 1 : (s - lowFinite) / (best - lowFinite)));
    goalScores.set(def.goal, [...(goalScores.get(def.goal) ?? []), normalized]);
  }

  let totalWeight = 0;
  const totals = rows.map(() => 0);
  for (const [goal, metricScores] of goalScores) {
    const w = goalWeights[goal] ?? 0;
    if (!w) continue;
    totalWeight += w;
    rows.forEach((_, i) => (totals[i]! += (w * metricScores.reduce((s, m) => s + m[i]!, 0)) / metricScores.length));
  }
  const overall = Object.fromEntries(rows.map((r, i) => [r.id, totalWeight ? Math.round((totals[i]! / totalWeight) * 1000) / 10 : 100]));
  const top = Math.max(...Object.values(overall));
  winners.overall = Object.values(overall).every((v) => v === top) ? [] : rows.filter((r) => overall[r.id] === top).map((r) => r.id);
  return { winners, overall };
}

/** How each series over time reads a month: today's dollars, or NaN where the month has no value. */
const SERIES_VALUE: Record<SeriesId, (rec: PathResult['months'][number], deflator: number) => number> = {
  totalDebt: (rec, deflator) => rec.totalDebtCents / deflator,
  netWorth: (rec, deflator) => rec.netWorthCents / deflator,
  bufferMonths: (rec) => rec.bufferMonths ?? NaN,
  obligations: (rec, deflator) => rec.obligationsCents / deflator,
  creditScore: (rec) => rec.creditScore ?? NaN,
};

/** Collects every strategy's runs as they finish, then summarizes them. */
export class Scorecard {
  private readonly summaries: PathSummary[][];
  /**
   * [strategy][kept series]: sampled runs × months, today's dollars (NaN where a month has no value).
   * Single precision is plenty for charts and halves the memory.
   */
  private readonly series: Float32Array[][];
  /** Every `stride`-th run feeds the bands: at most BAND_SAMPLE_RUNS of them. */
  private readonly stride: number;
  private readonly sampled: number;

  constructor(
    private readonly inputs: SimulationInputs,
    private readonly monthLabels: string[],
    private readonly runs: number,
    /** The series over time to keep bands for. */
    private readonly kept: readonly SeriesId[] = SERIES,
  ) {
    const months = monthLabels.length;
    this.stride = Math.ceil(runs / BAND_SAMPLE_RUNS);
    this.sampled = Math.ceil(runs / this.stride);
    this.summaries = inputs.strategies.map(() => []);
    this.series = inputs.strategies.map(() => kept.map(() => new Float32Array(this.sampled * months)));
  }

  add(strategy: number, run: number, path: PathResult) {
    this.summaries[strategy]!.push(summarizePath(path, this.inputs));
    if (run % this.stride || !this.kept.length) return;
    const months = this.monthLabels.length;
    const arrays = this.series[strategy]!;
    path.months.forEach((rec, m) => {
      const deflator = monthDeflator(this.inputs.simulation.inflationBps, m);
      const i = (run / this.stride) * months + m;
      this.kept.forEach((id, k) => (arrays[k]![i] = SERIES_VALUE[id](rec, deflator)));
    });
  }

  results(meta: { seed: number; deterministic: boolean; sensitivity?: SensitivityResults }): SimulationResults {
    const { rows, winners, overall } = this.score();
    return {
      version: 1,
      asOf: this.inputs.asOf,
      months: this.monthLabels,
      runs: this.runs,
      seed: meta.seed,
      deterministic: meta.deterministic,
      metrics: METRICS.filter(
        (def: MetricDef) => (!def.optional || rows.some((r) => r.metrics[def.id as MetricId] !== null)) && (!def.mortgageOnly || this.hasMortgage()),
      ),
      strategies: this.inputs.strategies.map((s, i) => ({
        id: s.id,
        label: s.label,
        description: s.description,
        metrics: rows[i]!.metrics,
        overallScore: overall[s.id]!,
        series: Object.fromEntries(this.kept.map((id, k) => [id, this.band(this.series[i]![k]!, id === 'bufferMonths')])) as Record<SeriesId, Band>,
      })),
      winners,
      plannedLoans: this.inputs.credit.plannedBorrowing
        .filter((p) => this.monthLabels.includes(p.month))
        .map((p) => ({ month: p.month, label: LOAN_NAMES[p.type] })),
      notes: ENGINE_NOTES,
      ...(meta.sensitivity ? { sensitivity: meta.sensitivity } : {}),
    };
  }

  /** Each strategy's metrics and overall score, plus median total debt when that series is kept. */
  sensitivityRows(): SensitivityStrategy[] {
    const { rows, overall } = this.score();
    const debt = this.kept.indexOf('totalDebt');
    return this.inputs.strategies.map((s, i) => ({
      id: s.id,
      metrics: rows[i]!.metrics,
      overallScore: overall[s.id]!,
      ...(debt >= 0 ? { totalDebt: this.band(this.series[i]![debt]!, false).p50 } : {}),
    }));
  }

  private score() {
    const rows = this.inputs.strategies.map((s, i) => ({ id: s.id, metrics: metricStats(this.summaries[i]!) }));
    return { rows, ...scoreStrategies(rows, this.inputs.simulation.goalWeights) };
  }

  /** A mortgage owed now, or one planned within the horizon. */
  private hasMortgage(): boolean {
    const { debts, credit } = this.inputs;
    return (
      debts.some((d) => d.mortgage !== null && d.balanceCents > 0) ||
      credit.plannedBorrowing.some((p) => p.type === 'mortgage' && this.monthLabels.includes(p.month))
    );
  }

  /** Month-by-month percentiles across the sampled runs. */
  private band(values: Float32Array, fractional: boolean): Band {
    const months = this.monthLabels.length;
    const round = (v: number) => (fractional ? Math.round(v * 100) / 100 : Math.round(v));
    const band: Band = { p10: [], p50: [], p90: [] };
    const column = new Float64Array(this.sampled);
    for (let m = 0; m < months; m++) {
      let n = 0;
      for (let r = 0; r < this.sampled; r++) {
        const v = values[r * months + m]!;
        if (!Number.isNaN(v)) column[n++] = v;
      }
      if (!n) {
        band.p10.push(null);
        band.p50.push(null);
        band.p90.push(null);
        continue;
      }
      const sorted = column.subarray(0, n).sort();
      const at = (p: number) => round(sorted[Math.max(0, Math.ceil(p * n) - 1)]!);
      band.p10.push(at(0.1));
      band.p50.push(at(0.5));
      band.p90.push(at(0.9));
    }
    return band;
  }
}
