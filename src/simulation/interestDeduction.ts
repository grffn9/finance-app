import { federalTax, saltCapCents, taxYear } from './tax.js';
import type { FilingStatus } from './taxTables.js';

/**
 * A calendar year's income tax once its totals are known, with and without the interest deductions
 * (spec section 3, tax notes). The engine settles each year's tax against withholding the next April
 * (`yearIncomeTax`), and reports interest after tax by spreading what the deductions saved over the
 * year's months by their deductible interest (`interestTaxSavings`), so the two always agree.
 *
 * - Federal income tax on each return's AGI with the standard deduction, plus state and local tax
 *   at their flat rates on AGI less Social Security. Payroll tax isn't here: it's withheld exactly as it's owed.
 * - Only interest actually paid counts (the engine tracks interest accrued but not yet paid).
 * - One return when filing jointly, otherwise one per earner, each with its own income, loans,
 *   cap and phase-out.
 * - Student-loan interest is deducted above the line, up to the year's cap and the return's AGI,
 *   phased out by income, and not at all when married filing separately. It lowers state and
 *   local tax too.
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
  /** The bonuses and severance in `agiCents`: paid once, so never annualized. */
  oneOffCents: number;
  /** The taxable Social Security in `agiCents`, which state and local tax leave out. */
  socialSecurityCents: number;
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

export interface YearTax {
  /** Federal, state and local income tax for the year across every return, the interest deductions taken. */
  taxCents: number;
  /** What the interest deductions saved: the tax without them, less `taxCents`. */
  savingCents: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const NONE: DeductionReturn = { studentInterestCents: 0, mortgageInterestCents: 0, agiCents: 0, oneOffCents: 0, socialSecurityCents: 0 };

/**
 * One calendar year's income tax, from that year's months. A year the horizon only partly covers
 * is judged at its full-year pace, then scaled back to the months it has. One-off income (bonuses,
 * severance) isn't part of that pace: it counts once, and adds all the tax it causes on top of it.
 */
export function yearIncomeTax(rows: DeductionMonth[], taxes: DeductionSettings, inflationBps: number): YearTax {
  if (!rows.length) return { taxCents: 0, savingCents: 0 };
  const status = taxes.filingStatus ?? 'single';
  const localBps = taxes.stateTaxBps + taxes.localTaxBps;
  const year = rows[0]!.year;
  const t = taxYear(year, inflationBps);
  const toYear = 12 / rows.length;
  const std = t.standardDeduction[status];
  /** The deduction taken, given what itemizing would come to. */
  const deductionTaken = (itemized: number) => (taxes.deduction === 'itemize' ? itemized : taxes.deduction === 'standard' ? std : Math.max(std, itemized));
  /** Federal tax on `income` with `deduction` in place of the standard deduction (which federalTax takes itself). */
  const tax = (income: number, deduction: number) => federalTax(Math.round(income - (deduction - std)), status, t).taxCents;

  let without = 0;
  /** The part of `without` that one-off income adds: owed in full, however few months the year has. */
  let oneOffTax = 0;
  let saving = 0;
  const returnCount = Math.max(...rows.map((m) => m.returns.length));
  for (let r = 0; r < returnCount; r++) {
    const annual = (f: (x: DeductionReturn) => number) => rows.reduce((s, m) => s + f(m.returns[r] ?? NONE), 0) * toYear;
    const oneOff = rows.reduce((s, m) => s + (m.returns[r] ?? NONE).oneOffCents, 0);
    const agi = annual((x) => x.agiCents - x.oneOffCents) + oneOff;
    const stateIncome = agi - annual((x) => x.socialSecurityCents);
    const stateTax = (stateIncome * localBps) / 10_000;
    const student = annual((x) => x.studentInterestCents);
    const mortgage = annual((x) => x.mortgageInterestCents);
    const salt = Math.min(saltCapCents(year, status, agi), stateTax);
    const federal = tax(agi, deductionTaken(salt));
    without += federal + stateTax;
    if (oneOff) {
      const paceAgi = agi - oneOff;
      const paceStateTax = ((stateIncome - oneOff) * localBps) / 10_000;
      const paceSalt = Math.min(saltCapCents(year, status, paceAgi), paceStateTax);
      oneOffTax += federal + stateTax - tax(paceAgi, deductionTaken(paceSalt)) - paceStateTax;
    }
    if (!student && !mortgage) continue;

    const range = t.studentLoanInterest.phaseOut[status];
    const kept = range ? clamp(1 - (agi - range.fromCents) / (range.toCents - range.fromCents), 0, 1) : 0;
    // It can't take AGI, or the income the state taxes, below zero, so it never saves more than the tax on them.
    const studentDeduction = Math.min(student, t.studentLoanInterest.maxDeductionCents, Math.max(0, agi)) * kept;
    const stateSaving = (Math.min(studentDeduction, Math.max(0, stateIncome)) * localBps) / 10_000;
    saving += federal - tax(agi - studentDeduction, deductionTaken(salt + mortgage)) + stateSaving;
  }
  const savingCents = Math.max(0, Math.round(saving / toYear));
  // The pace's tax for the months there are, plus all of the one-off income's (nothing to add in a twelve-month year).
  const owed = without / toYear + oneOffTax * (1 - rows.length / 12);
  return { taxCents: Math.round(owed) - savingCents, savingCents };
}

/** The tax saved by deducting interest in each month, in cents: each year's saving, spread by its months' deductible interest. */
export function interestTaxSavings(months: DeductionMonth[], taxes: DeductionSettings, inflationBps: number): number[] {
  const savings = months.map(() => 0);
  const byYear = new Map<number, number[]>();
  months.forEach((m, i) => byYear.set(m.year, [...(byYear.get(m.year) ?? []), i]));

  for (const indexes of byYear.values()) {
    const rows = indexes.map((i) => months[i]!);
    const { savingCents } = yearIncomeTax(rows, taxes, inflationBps);
    const weights = rows.map((m) => m.returns.reduce((s, x) => s + x.studentInterestCents + x.mortgageInterestCents, 0));
    const totalWeight = weights.reduce((s, w) => s + w, 0);
    if (!totalWeight || !savingCents) continue;
    // Rounded as a running total, so the year's months add up to the year's saving exactly.
    let exact = 0;
    let rounded = 0;
    indexes.forEach((i, k) => {
      exact += (savingCents * weights[k]!) / totalWeight;
      const v = Math.round(exact);
      savings[i] = v - rounded;
      rounded = v;
    });
  }
  return savings;
}
