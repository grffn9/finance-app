import { describe, expect, it } from 'vitest';
import { runPath } from '../src/simulation/engine.js';
import { federalTax, taxYear } from '../src/simulation/tax.js';
import type { FilingStatus } from '../src/simulation/taxTables.js';
import { card, earner, loan, makeInputs } from './simulationFixtures.js';

/**
 * An $81,000 mortgage on a $100,000 home (81% LTV), $100 a month of PMI until the balance reaches
 * 80% LTV. Strategies don't prepay mortgages, so the schedule alone gets it there within a few years.
 */
const mortgage = (over: Parameters<typeof loan>[0] = {}) =>
  loan({
    accountId: 'mortgage',
    name: 'Mortgage',
    subtype: 'mortgage',
    balanceCents: 8_100_000,
    aprBps: 600,
    // $485.64 principal and interest, plus $100 of PMI.
    minimumPaymentCents: 58_564,
    remainingTermMonths: 360,
    secured: true,
    collateralValueCents: 10_000_000,
    mortgage: { homeValueCents: 10_000_000, hasPmi: true, pmiMonthlyCents: 10_000, pmiDropLtvBps: 8000, escrowMonthlyCents: null, escrowBalanceCents: null },
    ...over,
  });

describe('PMI removal', () => {
  it('stops PMI once the balance falls to the drop LTV, flags that month once, and lowers obligations and spending from then on', () => {
    const inputs = makeInputs({ earners: [earner({ grossSalaryCents: 6_000_000 })], debts: [mortgage()] });
    const path = runPath(inputs, 'avalanche');
    const balances = path.months.map((m) => m.debts.mortgage!.balanceCents);
    const at = balances.findIndex((b) => b * 10_000 <= 8000 * 10_000_000);
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(path.months.length - 1);

    const flagged = path.months.flatMap((m, i) => (m.events.pmiRemoved.length ? [i] : []));
    expect(flagged).toEqual([at]);
    expect(path.months[at]!.events.pmiRemoved).toEqual(['mortgage']);

    const before = path.months[at - 1]!;
    const after = path.months[at + 1]!;
    expect(before.spendingCents - after.spendingCents).toBe(10_000);
    expect(before.obligationsCents - after.obligationsCents).toBe(10_000);
    // The month it comes off, PMI was still charged, so it's still owed that month.
    expect(path.months[at]!.obligationsCents).toBe(before.obligationsCents);
  });

  it('keeps PMI on a loan with no home value to measure against', () => {
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 6_000_000 })],
      debts: [
        mortgage({
          collateralValueCents: null,
          mortgage: { homeValueCents: null, hasPmi: true, pmiMonthlyCents: 10_000, pmiDropLtvBps: 8000, escrowMonthlyCents: null, escrowBalanceCents: null },
        }),
      ],
    });
    const path = runPath(inputs, 'avalanche');
    expect(path.months.every((m) => m.events.pmiRemoved.length === 0)).toBe(true);
  });
});

describe('monthly interest series', () => {
  it('records interest after tax and running totals; with nothing deductible, after tax is the same as before', () => {
    const inputs = makeInputs({ earners: [earner({ grossSalaryCents: 6_000_000 })], debts: [loan(), card()] });
    const path = runPath(inputs, 'avalanche');
    let total = 0;
    for (const m of path.months) {
      total += m.interestCents;
      expect(m.interestAfterTaxCents).toBe(m.interestCents);
      expect(m.cumulativeInterestCents).toBe(total);
      expect(m.cumulativeInterestAfterTaxCents).toBe(total);
      // Vesting isn't modelled yet: every match dollar counts as vested.
      expect(m.unvestedMatchCents).toBe(0);
    }
    expect(total).toBeGreaterThan(0);
  });
});

describe('interest after tax', () => {
  const student = (over: Parameters<typeof loan>[0] = {}) =>
    loan({
      accountId: 'student',
      name: 'Student loan',
      subtype: 'student',
      // About $2,900 of interest in the first year: over the $2,500 cap.
      balanceCents: 5_000_000,
      aprBps: 600,
      minimumPaymentCents: 55_511,
      remainingTermMonths: 120,
      taxDeductible: true,
      student: { federal: true, repaymentPlan: null, loanStatus: null, pslfPaymentsMade: null, pslfPaymentsRemaining: null },
      ...over,
    });
  /** What deducting interest saved in 2027 (the first 12 simulated months). */
  const saved2027 = (path: ReturnType<typeof runPath>) => path.months.slice(0, 12).reduce((s, m) => s + m.interestCents - m.interestAfterTaxCents, 0);
  const marginal = (agiCents: number, status: FilingStatus, stateBps: number) => federalTax(agiCents, status, taxYear(2027, 0)).marginalBps + stateBps;

  it('deducts student-loan interest at the marginal rate, up to $2,500 a year', () => {
    const inputs = makeInputs({ earners: [earner({ grossSalaryCents: 6_000_000 })], debts: [student()], taxes: { stateTaxBps: 500 } });
    const path = runPath(inputs, 'minimums-only');
    const interest = path.months.slice(0, 12).reduce((s, m) => s + m.interestCents, 0);
    expect(interest).toBeGreaterThan(250_000);
    expect(saved2027(path)).toBe(Math.round((250_000 * marginal(6_000_000, 'single', 500)) / 10_000));
    for (const m of path.months) expect(m.interestAfterTaxCents).toBeLessThan(m.interestCents);
    expect(path.months.at(-1)!.cumulativeInterestAfterTaxCents).toBe(path.months.reduce((s, m) => s + m.interestAfterTaxCents, 0));
  });

  it('phases the student-loan deduction out by income, and allows none when married filing separately', () => {
    const range = taxYear(2027, 0).studentLoanInterest.phaseOut.single!;
    const midway = (range.fromCents + range.toCents) / 2;
    const half = makeInputs({ earners: [earner({ grossSalaryCents: midway })], debts: [student()] });
    expect(saved2027(runPath(half, 'minimums-only'))).toBe(Math.round((125_000 * marginal(midway, 'single', 0)) / 10_000));

    const over = makeInputs({ earners: [earner({ grossSalaryCents: range.toCents })], debts: [student()] });
    expect(saved2027(runPath(over, 'minimums-only'))).toBe(0);

    const separate = makeInputs({ earners: [earner({ grossSalaryCents: 6_000_000 })], debts: [student()], taxes: { filingStatus: 'married_separate' } });
    expect(saved2027(runPath(separate, 'minimums-only'))).toBe(0);
  });

  it('counts mortgage interest only by how much itemizing beats the standard deduction, unless set to itemize or standard', () => {
    // $400,000 at 6%: about $23,800 of interest in 2027. Married filing jointly on $200,000, 5% state tax.
    const home = mortgage({
      balanceCents: 40_000_000,
      minimumPaymentCents: 239_820,
      taxDeductible: true,
      collateralValueCents: 60_000_000,
      mortgage: { homeValueCents: 60_000_000, hasPmi: false, pmiMonthlyCents: null, pmiDropLtvBps: null, escrowMonthlyCents: null, escrowBalanceCents: null },
    });
    const household = (deduction: 'auto' | 'itemize' | 'standard') =>
      makeInputs({
        earners: [earner({ grossSalaryCents: 20_000_000 })],
        debts: [home],
        taxes: { filingStatus: 'married_joint', stateTaxBps: 500, deduction },
      });
    // Federal only: states treat itemized deductions their own way, so only the above-the-line
    // student-loan deduction also lowers state tax.
    const rate = marginal(20_000_000, 'married_joint', 0);
    const auto = runPath(household('auto'), 'minimums-only');
    const interest = auto.months.slice(0, 12).reduce((s, m) => s + m.interestCents, 0);
    const t = taxYear(2027, 0);
    // Itemized: mortgage interest plus $10,000 of state tax, against the standard deduction.
    const beats = interest + 1_000_000 - t.standardDeduction.married_joint;
    expect(beats).toBeGreaterThan(0);
    expect(beats).toBeLessThan(interest);
    expect(Math.abs(saved2027(auto) - Math.round((beats * rate) / 10_000))).toBeLessThanOrEqual(1);

    expect(Math.abs(saved2027(runPath(household('itemize'), 'minimums-only')) - Math.round((interest * rate) / 10_000))).toBeLessThanOrEqual(1);
    expect(saved2027(runPath(household('standard'), 'minimums-only'))).toBe(0);
  });

  it('deducts only interest that was paid, not interest left unpaid', () => {
    // $250 of interest a month at first, but only $125 paid: $1,500 paid in 2027.
    const half = makeInputs({ earners: [earner({ grossSalaryCents: 6_000_000 })], debts: [student({ minimumPaymentCents: 12_500 })], taxes: { stateTaxBps: 500 } });
    expect(saved2027(runPath(half, 'minimums-only'))).toBe(Math.round((150_000 * marginal(6_000_000, 'single', 500)) / 10_000));
    const none = makeInputs({ earners: [earner({ grossSalaryCents: 6_000_000 })], debts: [student({ minimumPaymentCents: 0 })] });
    expect(saved2027(runPath(none, 'minimums-only'))).toBe(0);
  });

  it('saves nothing where the deduction can’t lower the tax', () => {
    // $15,000 of income is under the standard deduction: there's no federal tax to lower.
    const low = makeInputs({ earners: [earner({ grossSalaryCents: 1_500_000 })], debts: [student()] });
    expect(saved2027(runPath(low, 'minimums-only'))).toBe(0);
  });

  it('counts the Traditional deferrals a strategy adds toward income for the phase-out', () => {
    // $102,000 is past the single phase-out; raising deferrals to the 6% match brings it back inside.
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 10_200_000, contributionBps: 0, matchBps: 10_000, matchCapBps: 600 })],
      debts: [student()],
    });
    expect(saved2027(runPath(inputs, 'minimums-only'))).toBe(0);
    const matched = saved2027(runPath(inputs, 'match-first'));
    expect(matched).toBeGreaterThan(0);
    expect(matched).toBeLessThan(Math.round((250_000 * marginal(9_588_000, 'single', 0)) / 10_000));
  });

  it('gives each earner their own return when not filing jointly, with the loan on its owner’s', () => {
    const inputs = makeInputs({
      earners: [earner({ userId: 'u_alex', grossSalaryCents: 6_000_000 }), earner({ userId: 'u_sam', name: 'Sam', grossSalaryCents: 6_000_000 })],
      debts: [student({ ownerUserId: 'u_sam' })],
    });
    // Each single return is $60,000: well under the phase-out, though the household's $120,000 isn't.
    expect(saved2027(runPath(inputs, 'minimums-only'))).toBe(Math.round((250_000 * marginal(6_000_000, 'single', 0)) / 10_000));
  });
});
