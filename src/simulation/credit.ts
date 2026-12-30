import { type LOAN_TYPES, SCORE_BANDS } from './form.js';
import type { SimulationInputs } from './resolve.js';

/**
 * An estimated credit score, month by month (spec section 1F). Scoring formulas aren't public, so
 * this moves the household's starting score by rules of thumb rather than computing one. Months are
 * indexes from the first simulated month; the starting score is as of the month before (-1).
 */

export type ScoreBand = (typeof SCORE_BANDS)[number];

/** Assumptions (spec tag A), not on the form. Points are added to the score. */
export const CREDIT_RULES = {
  min: 300,
  max: 850,
  /** Lowest score in each band, best band first (FICO's ranges, with 740+ as one band). */
  bands: [
    { band: 'excellent', min: 740 },
    { band: 'good', min: 670 },
    { band: 'fair', min: 580 },
    { band: 'poor', min: 0 },
  ] as const satisfies ReadonlyArray<{ band: ScoreBand; min: number }>,
  /** Overall card utilization: points below the best tier. Classic FICO has no memory of past utilization. */
  utilization: [
    { underBps: 1000, points: 0 },
    { underBps: 3000, points: -10 },
    { underBps: 5000, points: -30 },
    { underBps: 7500, points: -50 },
    { underBps: Infinity, points: -70 },
  ],
  /** A missed payment: the hit the month it happens, partly recovered by two years, gone at seven. */
  late: { points: -80, laterPoints: -20, laterAfterMonths: 24, goneAfterMonths: 84, allTogetherAtMost: -150 },
  /** A new loan (inquiry and a younger average account age), from the month after it opens. */
  newLoan: { points: -10, months: 12 },
  /** Hard inquiries already on file fade out evenly over this many months. */
  inquiry: { points: -5, months: 12 },
  /** Closing an installment loan by paying it off: a small, temporary dip. */
  payoff: { points: -10, months: 3 },
};

export const LOAN_NAMES: Record<(typeof LOAN_TYPES)[number], string> = {
  auto: 'Auto loan',
  mortgage: 'Mortgage',
  personal: 'Personal loan',
  student: 'Student loan',
  heloc: 'HELOC',
  other: 'Loan',
};

export function bandOf(score: number): ScoreBand {
  return CREDIT_RULES.bands.find((b) => score >= b.min)!.band;
}

/**
 * A loan's APR from the household's rate table at a score band. A band with no row borrows the
 * nearest worse band's rate, else the nearest better one's; with no score, the highest rate listed.
 */
export function loanRate(table: SimulationInputs['credit']['rateTable'], type: (typeof LOAN_TYPES)[number], band: ScoreBand | null): number {
  const rows = table.filter((r) => r.loanType === type);
  if (!rows.length) throw new Error(`No rate for ${type} loans in the rate table`);
  if (band === null) return Math.max(...rows.map((r) => r.aprBps));
  const at = SCORE_BANDS.indexOf(band);
  for (const b of [...SCORE_BANDS.slice(at), ...SCORE_BANDS.slice(0, at).reverse()]) {
    const row = rows.find((r) => r.band === b);
    if (row) return row.aprBps;
  }
  return rows[0]!.aprBps;
}

function utilizationPoints(bps: number | null): number {
  if (bps === null) return 0;
  return CREDIT_RULES.utilization.find((t) => bps < t.underBps)!.points;
}

/** What a late payment `age` months old still costs. */
function latePoints(age: number): number {
  const { points, laterPoints, laterAfterMonths, goneAfterMonths } = CREDIT_RULES.late;
  if (age < 0 || age >= goneAfterMonths) return 0;
  if (age <= laterAfterMonths) return points + ((laterPoints - points) * age) / laterAfterMonths;
  return laterPoints - (laterPoints * (age - laterAfterMonths)) / (goneAfterMonths - laterAfterMonths);
}

export interface CreditStart {
  score: number;
  /** Overall card utilization when the score was pulled; null with no cards. */
  utilizationBps: number | null;
  /** Late payments already on file, as month indexes (negative: before the first simulated month). */
  lateMonths: number[];
  /** Hard inquiries in the last 12 months. */
  inquiries: number;
}

export class CreditScore {
  private readonly lates: number[];
  private readonly newLoans: number[] = [];
  private readonly payoffs: number[] = [];

  constructor(private readonly start: CreditStart) {
    this.lates = [...start.lateMonths];
  }

  /** A minimum on a debt the credit bureaus see went unpaid in month `m`. Each debt missed counts once. */
  latePayment(m: number) {
    this.lates.push(m);
  }

  newLoan(m: number) {
    this.newLoans.push(m);
  }

  /** An installment loan was paid off in month `m`. */
  payoff(m: number) {
    this.payoffs.push(m);
  }

  /** The score in month `m`, at this month's card utilization. */
  scoreAt(m: number, utilizationBps: number | null): number {
    const r = CREDIT_RULES;
    const lates = (at: number) => Math.max(r.late.allTogetherAtMost, this.lates.reduce((s, k) => s + latePoints(at - k), 0));
    const inquiriesLeft = (at: number) => r.inquiry.points * this.start.inquiries * Math.max(0, 1 - (at + 1) / r.inquiry.months);
    const recent = (months: number[], from: number, span: number) => months.filter((k) => m - k >= from && m - k < from + span).length;
    const score =
      this.start.score +
      utilizationPoints(utilizationBps) -
      utilizationPoints(this.start.utilizationBps) +
      lates(m) -
      lates(-1) +
      inquiriesLeft(m) -
      inquiriesLeft(-1) +
      r.newLoan.points * recent(this.newLoans, 1, r.newLoan.months) +
      r.payoff.points * recent(this.payoffs, 0, r.payoff.months);
    return Math.min(r.max, Math.max(r.min, Math.round(score)));
  }
}
