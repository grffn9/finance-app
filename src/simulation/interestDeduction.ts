import { taxYear } from './tax.js';
import type { FilingStatus } from './taxTables.js';

/**
 * What deducting interest saves in tax (spec section 3, tax notes), month by month, for reporting
 * interest after tax. It's worked out per calendar year once the year's totals are known, then
 * spread over that year's months by their deductible interest. The saving is reported only: it
 * doesn't reach cash until the April tax true-up is modelled.
 *
 * - Student-loan interest is deducted above the line, up to the year's cap, phased out by income,
 *   and not at all when married filing separately.
 * - Mortgage interest counts only when itemizing. On "auto" it's credited with only as much as
 *   itemizing (mortgage interest plus state and local income tax, within the SALT cap) beats the
 *   standard deduction. Property tax (paid through escrow) and the mortgage-debt limit are left out.
 */

export interface DeductionMonth {
  /** Calendar year. */
  year: number;
  studentInterestCents: number;
  mortgageInterestCents: number;
  /** The household's income this month before the deduction (AGI). */
  agiCents: number;
  /** Federal bracket plus state and local rate on the next dollar of income. */
  marginalBps: number;
}

export interface DeductionSettings {
  filingStatus: FilingStatus | null;
  stateTaxBps: number;
  localTaxBps: number;
  deduction: 'auto' | 'standard' | 'itemize';
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The tax saved by deducting interest in each month, in cents. */
export function interestTaxSavings(months: DeductionMonth[], taxes: DeductionSettings, inflationBps: number): number[] {
  const status = taxes.filingStatus ?? 'single';
  const savings = months.map(() => 0);
  const byYear = new Map<number, number[]>();
  months.forEach((m, i) => byYear.set(m.year, [...(byYear.get(m.year) ?? []), i]));

  for (const [year, indexes] of byYear) {
    const t = taxYear(year, inflationBps);
    const rows = indexes.map((i) => months[i]!);
    const total = (f: (m: DeductionMonth) => number) => rows.reduce((s, m) => s + f(m), 0);
    const student = total((m) => m.studentInterestCents);
    const mortgage = total((m) => m.mortgageInterestCents);
    // A year the horizon only partly covers is judged at its full-year pace.
    const toYear = 12 / rows.length;
    const agi = total((m) => m.agiCents) * toYear;

    let studentDeductible = 0;
    const range = t.studentLoanInterest.phaseOut[status];
    if (range && student > 0) {
      const kept = clamp(1 - (agi - range.fromCents) / (range.toCents - range.fromCents), 0, 1);
      studentDeductible = Math.min(student, t.studentLoanInterest.maxDeductionCents) * kept;
    }

    let mortgageDeductible = 0;
    if (mortgage > 0 && taxes.deduction === 'itemize') mortgageDeductible = mortgage;
    else if (mortgage > 0 && taxes.deduction === 'auto') {
      const salt = Math.min(t.saltCapCents[status], (agi * (taxes.stateTaxBps + taxes.localTaxBps)) / 10_000);
      const beats = mortgage * toYear + salt - t.standardDeduction[status];
      mortgageDeductible = clamp(beats / toYear, 0, mortgage);
    }

    const studentShare = student ? studentDeductible / student : 0;
    const mortgageShare = mortgage ? mortgageDeductible / mortgage : 0;
    // Rounded as a running total, so the year's months add up to the year's saving exactly.
    let exact = 0;
    let rounded = 0;
    for (const i of indexes) {
      const m = months[i]!;
      exact += ((m.studentInterestCents * studentShare + m.mortgageInterestCents * mortgageShare) * m.marginalBps) / 10_000;
      const r = Math.round(exact);
      savings[i] = r - rounded;
      rounded = r;
    }
  }
  return savings;
}
