import { federalTax, saltCapCents, taxYear } from './tax.js';
import type { FilingStatus } from './taxTables.js';

/**
 * What deducting interest saves in tax (spec section 3, tax notes), month by month, for reporting
 * interest after tax. Each calendar year, once its totals are known, each return's tax is worked
 * out with and without the interest deductions; the difference is spread over that year's months
 * by their deductible interest. The saving is reported only: it doesn't reach cash until the April
 * tax true-up is modelled.
 *
 * - Only interest actually paid counts (the engine tracks interest accrued but not yet paid).
 * - One return when filing jointly, otherwise one per earner, each with its own income, loans,
 *   cap and phase-out.
 * - Student-loan interest is deducted above the line, up to the year's cap, phased out by income,
 *   and not at all when married filing separately. It lowers state and local tax too.
 * - Mortgage interest counts only when itemizing: on "auto", as far as itemizing it with state
 *   and local income tax (within the SALT cap) beats the standard deduction. Federal only, since
 *   states treat itemizing their own way. Property tax (paid through escrow) and the
 *   mortgage-debt limit are left out.
 */

export interface DeductionReturn {
  /** Interest paid this month on loans whose interest is deductible. */
  studentInterestCents: number;
  mortgageInterestCents: number;
  /** The return's income this month before the deduction (AGI). */
  agiCents: number;
}

export interface DeductionMonth {
  /** Calendar year. */
  year: number;
  /** One per return: one when filing jointly, else one per earner. */
  returns: DeductionReturn[];
}

export interface DeductionSettings {
  filingStatus: FilingStatus | null;
  stateTaxBps: number;
  localTaxBps: number;
  deduction: 'auto' | 'standard' | 'itemize';
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const NONE: DeductionReturn = { studentInterestCents: 0, mortgageInterestCents: 0, agiCents: 0 };

/** The tax saved by deducting interest in each month, in cents. */
export function interestTaxSavings(months: DeductionMonth[], taxes: DeductionSettings, inflationBps: number): number[] {
  const status = taxes.filingStatus ?? 'single';
  const localBps = taxes.stateTaxBps + taxes.localTaxBps;
  const savings = months.map(() => 0);
  const byYear = new Map<number, number[]>();
  months.forEach((m, i) => byYear.set(m.year, [...(byYear.get(m.year) ?? []), i]));

  for (const [year, indexes] of byYear) {
    const t = taxYear(year, inflationBps);
    const rows = indexes.map((i) => months[i]!);
    // A year the horizon only partly covers is judged at its full-year pace, then scaled back.
    const toYear = 12 / rows.length;
    const std = t.standardDeduction[status];
    /** The deduction taken, given what itemizing would come to. */
    const deductionTaken = (itemized: number) => (taxes.deduction === 'itemize' ? itemized : taxes.deduction === 'standard' ? std : Math.max(std, itemized));
    /** Federal tax on `income` with `deduction` in place of the standard deduction (which federalTax takes itself). */
    const tax = (income: number, deduction: number) => federalTax(Math.round(income - (deduction - std)), status, t).taxCents;

    let saving = 0;
    const returnCount = Math.max(...rows.map((m) => m.returns.length));
    for (let r = 0; r < returnCount; r++) {
      const annual = (f: (x: DeductionReturn) => number) => rows.reduce((s, m) => s + f(m.returns[r] ?? NONE), 0) * toYear;
      const agi = annual((x) => x.agiCents);
      const student = annual((x) => x.studentInterestCents);
      const mortgage = annual((x) => x.mortgageInterestCents);
      if (!student && !mortgage) continue;

      const range = t.studentLoanInterest.phaseOut[status];
      const kept = range ? clamp(1 - (agi - range.fromCents) / (range.toCents - range.fromCents), 0, 1) : 0;
      const studentDeduction = Math.min(student, t.studentLoanInterest.maxDeductionCents) * kept;
      const salt = Math.min(saltCapCents(year, status, agi), (agi * localBps) / 10_000);
      const federal = tax(agi, deductionTaken(salt)) - tax(agi - studentDeduction, deductionTaken(salt + mortgage));
      saving += federal + (studentDeduction * localBps) / 10_000;
    }

    const weights = rows.map((m) => m.returns.reduce((s, x) => s + x.studentInterestCents + x.mortgageInterestCents, 0));
    const totalWeight = weights.reduce((s, w) => s + w, 0);
    if (!totalWeight || saving <= 0) continue;
    const yearSaving = saving / toYear;
    // Rounded as a running total, so the year's months add up to the year's saving exactly.
    let exact = 0;
    let rounded = 0;
    indexes.forEach((i, k) => {
      exact += (yearSaving * weights[k]!) / totalWeight;
      const v = Math.round(exact);
      savings[i] = v - rounded;
      rounded = v;
    });
  }
  return savings;
}
