import { describe, expect, it } from 'vitest';
import { type MonthRecord, runPath, timeline } from '../src/simulation/engine.js';
import { yearIncomeTax } from '../src/simulation/interestDeduction.js';
import { deterministicDraws } from '../src/simulation/random.js';
import type { SimulationInputs } from '../src/simulation/resolve.js';
import { federalTax, taxYear } from '../src/simulation/tax.js';
import type { FilingStatus } from '../src/simulation/taxTables.js';
import { earner, type InputsOverrides, loan, makeInputs } from './simulationFixtures.js';

/**
 * The April tax true-up (spec section 3, step 12 YEARLY): each calendar year's income tax, settled
 * the next April against what was withheld. The fixtures' first simulated month is January 2027
 * and the horizon is 36 months, so 2027 settles in month 15 (April 2028) and 2028 in month 27.
 */

const APRIL_2028 = 15;
const APRIL_2029 = 27;
const fed = (agiCents: number, status: FilingStatus = 'single') => federalTax(agiCents, status, taxYear(2027, 0)).taxCents;
/** Federal withholding on a steady salary: the annual tax on it, a twelfth (rounded) at a time. */
const withheldOn = (salaryCents: number, status: FilingStatus = 'single') => 12 * Math.round(fed(salaryCents, status) / 12);
/** Returns are settled in whole dollars. */
const dollars = (cents: number) => Math.sign(cents) * Math.round(Math.abs(cents) / 100) * 100;
const settledIn = (months: MonthRecord[]) => months.flatMap((m, i) => (m.taxRefundCents || m.taxOwedCents ? [i] : []));

/** $60,000 salary (the 12% bracket) and a $10,000 bonus each March, withheld at the 22% supplemental rate. */
const bonusHousehold = (over: InputsOverrides = {}) =>
  makeInputs({ earners: [earner({ grossSalaryCents: 6_000_000, bonusTargetCents: 1_000_000, bonusMonths: [3] })], ...over });

describe('April tax true-up', () => {
  it('settles nothing on steady pay, for a whole year or one the horizon only partly covers', () => {
    for (const asOf of ['2026-12-15', '2027-06-15']) {
      const inputs = makeInputs({
        asOf,
        earners: [earner({ grossSalaryCents: 6_000_000, contributionBps: 500 })],
        taxes: { stateTaxBps: 500, localTaxBps: 100 },
      });
      const months = runPath(inputs, 'avalanche').months;
      for (const m of months) {
        expect(m.taxRefundCents).toBe(0);
        expect(m.taxOwedCents).toBe(0);
      }
    }
  });

  it('refunds what a bonus over-withheld the next April, and sends it through the leftover steps', () => {
    const months = runPath(bonusHousehold(), 'minimums-only').months;
    const refund = dollars(withheldOn(6_000_000) + 220_000 - fed(7_000_000));
    expect(refund).toBeGreaterThan(0);
    expect(settledIn(months)).toEqual([APRIL_2028, APRIL_2029]);
    expect(months[APRIL_2028]!.taxRefundCents).toBe(refund);
    expect(months[APRIL_2029]!.taxRefundCents).toBe(refund);
    expect(months.every((m) => m.taxOwedCents === 0)).toBe(true);
    // Minimums only invests it, with April's leftover.
    const [mar, apr] = [months[APRIL_2028 - 1]!, months[APRIL_2028]!];
    expect(apr.taxableCents - mar.taxableCents).toBe(apr.leftoverCents + refund);
  });

  it('collects what a bonus under-withheld from April’s take-home pay, before leftover reaches the strategy', () => {
    // $300,000 salary (the 35% bracket): 22% withheld on a $50,000 bonus falls short.
    const inputs = makeInputs({ earners: [earner({ grossSalaryCents: 30_000_000, bonusTargetCents: 5_000_000, bonusMonths: [3] })] });
    const months = runPath(inputs, 'minimums-only').months;
    const owed = -dollars(withheldOn(30_000_000) + 1_100_000 - fed(35_000_000));
    expect(owed).toBeGreaterThan(0);
    const [apr, may] = [months[APRIL_2028]!, months[APRIL_2028 + 1]!];
    expect(apr.taxOwedCents).toBe(owed);
    expect(apr.taxRefundCents).toBe(0);
    expect(apr.netPayCents).toBe(may.netPayCents);
    expect(apr.leftoverCents).toBe(may.leftoverCents - owed);
    expect(apr.events.shortfallBorrowingCents).toBe(0);
  });

  it('covers an amount owed April’s pay can’t from the shortfall order: cash first, then borrowing', () => {
    // A $30,000 bill every April takes all of that month's take-home pay and more.
    const household = (cashCents: number) =>
      makeInputs({
        earners: [earner({ grossSalaryCents: 30_000_000, bonusTargetCents: 5_000_000, bonusMonths: [3] })],
        spending: { seasonalBills: [{ month: 4, amountCents: 3_000_000, label: 'April' }] },
        assets: { cashCents },
      });
    const owed = -dollars(withheldOn(30_000_000) + 1_100_000 - fed(35_000_000));
    const APRIL_2027 = 3;

    // Pay and the bill are the same both Aprils; only 2028's has tax owed.
    const saved = runPath(household(10_000_000), 'minimums-only').months;
    const cashDrop = (i: number) => saved[i - 1]!.cashCents - saved[i]!.cashCents;
    expect(saved[APRIL_2028]!.taxOwedCents).toBe(owed);
    expect(cashDrop(APRIL_2028) - cashDrop(APRIL_2027)).toBe(owed);
    expect(saved[APRIL_2028]!.events.shortfallBorrowingCents).toBe(0);

    // No cash, and nothing else in the shortfall order (minimums only invests leftover, which the
    // "cash" source would sell first): what pay can't cover is borrowed.
    const inputs = household(0);
    inputs.strategies = inputs.strategies.map((s) => ({ ...s, shortfallOrder: ['cash_above_floor'] }));
    const broke = runPath(inputs, 'minimums-only').months;
    const borrowed = (i: number) => broke[i]!.events.shortfallBorrowingCents;
    expect(borrowed(APRIL_2027)).toBeGreaterThan(0);
    expect(borrowed(APRIL_2028) - borrowed(APRIL_2027)).toBe(owed);
  });

  it('splits a refund by the strategy’s refund rule, or by the bonus split when it follows the bonus rule', () => {
    const debts = [loan({ balanceCents: 5_000_000, aprBps: 1000, minimumPaymentCents: 50_000 })];
    const own = runPath(
      bonusHousehold({ debts, settings: { refundRule: 'split', refundSplit: { debtBps: 5000, emergencyBps: 3000, spendBps: 2000 } } }),
      'minimums-only',
    ).months;
    const [mar, apr] = [own[APRIL_2028 - 1]!, own[APRIL_2028]!];
    const refund = apr.taxRefundCents;
    expect(refund).toBeGreaterThan(0);
    // 50% to debt (highest APR first), 30% to the emergency fund, 20% spent; leftover is invested as usual.
    expect(apr.debts.loan!.paidCents).toBe(50_000 + refund * 0.5);
    expect(apr.cashCents - mar.cashCents).toBe(refund * 0.3);
    expect(apr.taxableCents - mar.taxableCents).toBe(apr.leftoverCents);

    const viaBonus = runPath(
      bonusHousehold({ debts, settings: { bonusRule: 'split', bonusSplit: { debtBps: 0, emergencyBps: 10_000, spendBps: 0 } } }),
      'minimums-only',
    ).months;
    expect(viaBonus[APRIL_2028]!.taxRefundCents).toBe(refund);
    expect(viaBonus[APRIL_2028]!.cashCents - viaBonus[APRIL_2028 - 1]!.cashCents).toBe(refund);
    expect(viaBonus[APRIL_2028]!.debts.loan!.paidCents).toBe(50_000);
  });

  it('taxes a bonus in a partly covered first year once, not at the year’s pace', () => {
    // $100,000 salary and a $20,000 December bonus: both in the 22% bracket, so the 22% withheld is what's owed.
    for (const asOf of ['2026-11-15', '2026-10-15']) {
      const inputs = makeInputs({ asOf, earners: [earner({ grossSalaryCents: 10_000_000, bonusTargetCents: 2_000_000, bonusMonths: [12] })] });
      const months = runPath(inputs, 'minimums-only').months;
      const firstApril = months.slice(0, 6);
      expect(firstApril.reduce((s, m) => s + m.bonusGrossCents, 0)).toBe(2_000_000);
      expect(settledIn(firstApril)).toEqual([]);
    }
  });

  it('taxes severance in a partly covered first year once, not at the year’s pace', () => {
    // Out of work from December with a year's pay as severance and no benefits: the only income in 2026's one month.
    const inputs = makeInputs({
      asOf: '2026-11-15',
      earners: [earner({ grossSalaryCents: 10_000_000, severanceWeeks: 52 })],
    });
    const draws = deterministicDraws(inputs, timeline(inputs));
    draws.outOfWork[0]![0] = true;
    const months = runPath(inputs, 'minimums-only', draws).months;
    const refund = dollars(2_200_000 - federalTax(10_000_000, 'single', taxYear(2026, 0)).taxCents);
    expect(refund).toBeGreaterThan(0);
    expect(months[4]!.taxRefundCents).toBe(refund);
  });

  it('settles nothing for deferrals the match step adds: their tax saving was already take-home pay', () => {
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 6_000_000, contributionBps: 0, matchBps: 10_000, matchCapBps: 600 })],
      taxes: { stateTaxBps: 500 },
    });
    const months = runPath(inputs, 'match-first').months;
    // Raised to the 6% cap every month.
    expect(months.every((m) => m.contributionsCents === 30_000)).toBe(true);
    expect(settledIn(months)).toEqual([]);
  });
});

describe('April tax true-up: interest deductions reach cash', () => {
  const student = (taxDeductible: boolean) =>
    loan({
      accountId: 'student',
      name: 'Student loan',
      subtype: 'student',
      // About $2,900 of interest in 2027: over the $2,500 cap.
      balanceCents: 5_000_000,
      aprBps: 600,
      minimumPaymentCents: 55_511,
      remainingTermMonths: 120,
      taxDeductible,
      student: { federal: true, repaymentPlan: null, loanStatus: null, pslfPaymentsMade: null, pslfPaymentsRemaining: null },
    });
  /** $400,000 at 6% on a $600,000 home: about $23,800 of interest in 2027, enough that itemizing beats the standard deduction. */
  const mortgage = (taxDeductible: boolean) =>
    loan({
      accountId: 'mortgage',
      name: 'Mortgage',
      subtype: 'mortgage',
      balanceCents: 40_000_000,
      aprBps: 600,
      minimumPaymentCents: 239_820,
      remainingTermMonths: 360,
      secured: true,
      collateralValueCents: 60_000_000,
      taxDeductible,
      mortgage: { homeValueCents: 60_000_000, hasPmi: false, pmiMonthlyCents: null, pmiDropLtvBps: null, escrowMonthlyCents: null, escrowBalanceCents: null },
    });

  const cases: Array<[string, (deductible: boolean) => SimulationInputs]> = [
    [
      'student-loan interest',
      (d) => makeInputs({ earners: [earner({ grossSalaryCents: 6_000_000 })], debts: [student(d)], taxes: { stateTaxBps: 500 } }),
    ],
    [
      'mortgage interest',
      (d) =>
        makeInputs({
          earners: [earner({ grossSalaryCents: 20_000_000 })],
          debts: [mortgage(d)],
          taxes: { filingStatus: 'married_joint', stateTaxBps: 500, deduction: 'auto' },
        }),
    ],
  ];

  it.each(cases)('refunds what deducting %s saved, the April after, so cash agrees with interest after tax', (_name, household) => {
    const plain = runPath(household(false), 'minimums-only').months;
    const deducted = runPath(household(true), 'minimums-only').months;
    const saved = (from: number) => deducted.slice(from, from + 12).reduce((s, m) => s + m.interestCents - m.interestAfterTaxCents, 0);
    expect(saved(0)).toBeGreaterThan(0);
    expect(settledIn(plain)).toEqual([]);
    expect(settledIn(deducted)).toEqual([APRIL_2028, APRIL_2029]);
    // Within the rounding to whole dollars.
    expect(Math.abs(deducted[APRIL_2028]!.taxRefundCents - saved(0))).toBeLessThanOrEqual(100);
    expect(Math.abs(deducted[APRIL_2029]!.taxRefundCents - saved(12))).toBeLessThanOrEqual(100);

    // Nothing else differs: minimums only invests each refund, so savings differ by exactly the refunds.
    expect(deducted[APRIL_2028 - 1]!.taxableCents).toBe(plain[APRIL_2028 - 1]!.taxableCents);
    const refunds = deducted.reduce((s, m) => s + m.taxRefundCents, 0);
    expect(deducted.at(-1)!.taxableCents - plain.at(-1)!.taxableCents).toBe(refunds);
    expect(deducted.at(-1)!.cashCents).toBe(plain.at(-1)!.cashCents);
  });

  it('saves a month’s share of the year’s deduction when a one-month year has a bonus', () => {
    const taxes = { filingStatus: 'single' as const, stateTaxBps: 500, localTaxBps: 0, deduction: 'auto' as const };
    // $60,000 a year (the 12% bracket), and a $20,000 bonus that takes the return into the 22% one.
    const month = { agiCents: 2_500_000, oneOffCents: 2_000_000, socialSecurityCents: 0, studentInterestCents: 20_000, mortgageInterestCents: 0 };
    const { taxCents, savingCents } = yearIncomeTax([{ year: 2027, returns: [month] }], taxes, 0);
    // $2,400 a year of interest at 22% federal and 5% state, a twelfth of it.
    expect(savingCents).toBe(5_400);
    const pay = fed(6_000_000) / 12 + 25_000;
    const bonus = fed(8_000_000) - fed(6_000_000) + 100_000;
    expect(taxCents).toBe(Math.round(pay + bonus) - savingCents);
  });

  it('deducts student-loan interest only up to the return’s income, so it never refunds tax that wasn’t owed', () => {
    const taxes = { filingStatus: 'single' as const, stateTaxBps: 500, localTaxBps: 0, deduction: 'auto' as const };
    const month = (agiCents: number) => ({ year: 2027, returns: [{ agiCents, oneOffCents: 0, socialSecurityCents: 0, studentInterestCents: 25_000, mortgageInterestCents: 0 }] });
    // $1,000 of income against $3,000 of interest: only the $1,000 is deducted, saving its 5% state tax.
    expect(yearIncomeTax(Array.from({ length: 12 }, () => month(100_000 / 12)), taxes, 0)).toEqual({ taxCents: 0, savingCents: 5_000 });

    // Income that's all Social Security owes no state tax, so the deduction saves none.
    const benefits = { year: 2027, returns: [{ agiCents: 100_000, oneOffCents: 0, socialSecurityCents: 100_000, studentInterestCents: 25_000, mortgageInterestCents: 0 }] };
    expect(yearIncomeTax(Array.from({ length: 12 }, () => benefits), taxes, 0)).toEqual({ taxCents: 0, savingCents: 0 });

    // No income at all, the loan paid from savings: nothing to deduct from, so nothing refunded.
    const inputs = makeInputs({ earners: [earner({ grossSalaryCents: 0 })], debts: [student(true)], taxes: { stateTaxBps: 500 }, assets: { cashCents: 10_000_000 } });
    const months = runPath(inputs, 'minimums-only').months;
    expect(months[0]!.debts.student!.paidCents).toBe(55_511);
    expect(settledIn(months)).toEqual([]);
    expect(months.every((m) => m.interestAfterTaxCents === m.interestCents)).toBe(true);
  });
});
