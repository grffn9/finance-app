import { describe, expect, it } from 'vitest';
import { type MonthRecord, runPath, timeline } from '../src/simulation/engine.js';
import { deterministicDraws, type Draws } from '../src/simulation/random.js';
import type { SimulationInputs } from '../src/simulation/resolve.js';
import { federalTax, payrollTax, taxYear } from '../src/simulation/tax.js';
import { amortization, card, type DebtInput, earner, type EarnerInput, type InputsOverrides, loan, makeInputs } from './simulationFixtures.js';

const balances = (path: ReturnType<typeof runPath>, id: string) => path.months.map((m) => m.debts[id]!.balanceCents);

describe('deterministic mode: debts', () => {
  it('pays a single loan down on the standard amortization schedule, to the cent', () => {
    const path = runPath(makeInputs({ debts: [loan()] }), 'minimums-only');
    const expected = amortization(1_000_000, 600, 30_422);
    expect(expected).toHaveLength(36);
    expect(path.months.map((m) => m.month).slice(0, 2)).toEqual(['2027-01', '2027-02']);
    expect(balances(path, 'loan')).toEqual(expected);
    expect(path.months.at(-1)!.totalDebtCents).toBe(0);
  });

  it('recomputes card minimums from the balance each month, so they shrink, with a floor', () => {
    const path = runPath(makeInputs({ debts: [card()] }), 'minimums-only');
    const first = path.months[0]!.debts.card!;
    // $5,000 at 24%: $100 interest, then 1% of the $5,100 balance plus the interest.
    expect(first.interestCents).toBe(10_000);
    expect(first.paidCents).toBe(5_100 + 10_000);
    const paid = path.months.map((m) => m.debts.card!.paidCents);
    expect(paid[12]).toBeLessThan(paid[0]!);

    // 2% of $60 is under the $25 floor, and the last payment is only what's left.
    const small = runPath(
      makeInputs({ debts: [card({ balanceCents: 6_000, aprBps: 0, minimumRule: 'percent', minimumPercentBps: 200, minimumFloorCents: 2_500 })] }),
      'minimums-only',
    );
    expect(small.months.slice(0, 4).map((m) => m.debts.card!.paidCents)).toEqual([2_500, 2_500, 1_000, 0]);
  });

  it('scales the balances reported per APR down to the card balance when they add up to more', () => {
    const over = card({
      aprs: [
        { type: 'purchase_apr', bps: 2400, balanceSubjectCents: 600_000 },
        { type: 'balance_transfer_apr', bps: 1200, balanceSubjectCents: 400_000 },
      ],
    });
    const m = runPath(makeInputs({ debts: [over] }), 'minimums-only').months[0]!;
    // $10,000 reported on a $5,000 card, so half of each: $3,000 at 2% a month and $2,000 at 1%.
    expect(m.debts.card!.interestCents).toBe(6_000 + 2_000);
    // The minimum, 1% of $5,080 plus the $80 interest, comes off the lower-APR balance.
    expect(m.debts.card!.buckets).toEqual([
      { aprBps: 2400, balanceCents: 306_000 },
      { aprBps: 1200, balanceCents: 202_000 - 13_080 },
    ]);
  });

  it('starts an overdue debt on its penalty APR', () => {
    const interest = (isOverdue: boolean) =>
      runPath(makeInputs({ debts: [loan({ isOverdue, penaltyAprBps: 2400 })] }), 'minimums-only').months[0]!.debts.loan!.interestCents;
    // A month on $10,000: 2% at the penalty APR, 0.5% at the regular 6%.
    expect(interest(true)).toBe(20_000);
    expect(interest(false)).toBe(5_000);
  });
});

describe('deterministic mode: where leftover money goes', () => {
  /** $2,000 a month gross, no spending, and two debts that avalanche and snowball rank differently. */
  const twoDebts = () =>
    makeInputs({
      earners: [earner({ grossSalaryCents: 2_400_000 })],
      debts: [
        loan({ accountId: 'small_low', balanceCents: 300_000, aprBps: 1000, minimumPaymentCents: 5_000 }),
        loan({ accountId: 'big_high', balanceCents: 600_000, aprBps: 2000, minimumPaymentCents: 5_000 }),
      ],
    });
  const totalPaid = (m: MonthRecord) => Object.values(m.debts).reduce((s, d) => s + d.paidCents, 0);

  it('avalanche pays extra on the highest APR, snowball on the smallest balance, minimums-only on neither', () => {
    const avalanche = runPath(twoDebts(), 'avalanche').months[0]!;
    expect(avalanche.debts.small_low!.paidCents).toBe(5_000);
    expect(avalanche.debts.big_high!.paidCents).toBeGreaterThan(5_000);

    const snowball = runPath(twoDebts(), 'snowball').months[0]!;
    expect(snowball.debts.big_high!.paidCents).toBe(5_000);
    expect(snowball.debts.small_low!.paidCents).toBeGreaterThan(5_000);

    expect(totalPaid(runPath(twoDebts(), 'minimums-only').months[0]!)).toBe(10_000);
  });

  it('rolls freed minimums and overflow into the next debt until debt-free, then invests the rest', () => {
    const path = runPath(twoDebts(), 'avalanche');
    const firstPayoff = path.months.findIndex((m) => m.debts.big_high!.balanceCents === 0);
    const debtFree = path.months.findIndex((m) => m.totalDebtCents === 0);
    expect(firstPayoff).toBeGreaterThan(0);
    expect(debtFree).toBeGreaterThan(firstPayoff);
    // Every dollar of take-home pay goes to debt until the month the last one is cleared.
    for (const m of path.months.slice(0, debtFree)) expect(totalPaid(m)).toBe(m.netPayCents);
    expect(path.months[debtFree]!.taxableCents).toBe(path.months[debtFree]!.netPayCents - totalPaid(path.months[debtFree]!));
  });

  it('builds the emergency fund to the floor plus N months of essentials before paying extra (emergency first)', () => {
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 2_400_000 })],
      spending: { essentialMonthlyCents: 50_000 },
      assets: { cashCents: 100_000, minimumCheckingCents: 100_000 },
      debts: [loan({ balanceCents: 600_000, aprBps: 2000, minimumPaymentCents: 5_000 })],
    });
    const [first, second] = runPath(inputs, 'emergency-first').months as [MonthRecord, MonthRecord];
    // Target: $1,000 floor + 3 × $500 of essentials = $2,500.
    expect(first.cashCents).toBe(100_000 + first.leftoverCents);
    expect(first.debts.loan!.paidCents).toBe(5_000);
    expect(second.cashCents).toBe(250_000);
    expect(second.debts.loan!.paidCents).toBe(5_000 + second.leftoverCents - (250_000 - first.cashCents));
  });

  it('splits gross pay and bonuses into tax, deferrals and take-home in every month of every strategy', () => {
    const match = { contributionBps: 100, matchBps: 10_000, matchCapBps: 600, bonusTargetCents: 1_000_000, bonusMonths: [3] };
    const inputs = makeInputs({
      earners: [
        earner({ ...match, grossSalaryCents: 9_000_000 }),
        // Part Roth, which saves no tax now.
        earner({ ...match, userId: 'u_sam', name: 'Sam', grossSalaryCents: 7_000_000, traditionalShareBps: 5_000 }),
      ],
      debts: [loan()],
      taxes: { stateTaxBps: 500, localTaxBps: 100 },
    });
    for (const { id } of inputs.strategies) {
      for (const m of runPath(inputs, id).months) {
        expect(m.taxCents + m.contributionsCents + m.netPayCents + m.bonusNetCents, `${id} ${m.month}`).toBe(m.grossPayCents + m.bonusGrossCents);
      }
    }
  });

  it('takes the deferrals the match step adds out of that month’s tax and take-home pay, not its leftover', () => {
    const inputs = makeInputs({ earners: [earner({ matchBps: 10_000, matchCapBps: 600 })] });
    const before = runPath(inputs, 'minimums-only').months[0]!;
    const matched = runPath(inputs, 'match-first').months[0]!;
    // $600 deferred from $10,000, in the 22% bracket: $132 less tax and $468 less take-home pay.
    expect(matched.contributionsCents).toBe(60_000);
    expect(matched.taxCents).toBe(before.taxCents - 13_200);
    expect(matched.netPayCents).toBe(before.netPayCents - 46_800);
    // Leftover is what reached the strategy, before the match step took its share.
    expect(matched.leftoverCents).toBe(before.leftoverCents);
    expect(matched.taxableCents).toBe(matched.leftoverCents - 46_800);
    expect(matched.traditionalCents).toBe(120_000);
  });

  it('raises deferrals to get the full match, costing take-home pay less the tax saved (match first)', () => {
    const inputs = makeInputs({ earners: [earner({ matchBps: 5000, matchCapBps: 600 })], taxes: { stateTaxBps: 500 } });
    const base = runPath(inputs, 'minimums-only').months[0]!;
    const matched = runPath(inputs, 'match-first').months[0]!;
    expect(base).toMatchObject({ contributionsCents: 0, matchCents: 0 });
    // 6% of $10,000 deferred; 50% of it matched. At a 22% federal + 5% state marginal rate, $600 costs $438.
    expect(matched).toMatchObject({ contributionsCents: 60_000, matchCents: 30_000, traditionalCents: 90_000 });
    expect(matched.taxableCents).toBe(base.taxableCents - 43_800);
  });

  it('pays extra only on debts above the threshold APR, and invests the rest (invest the spread)', () => {
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 2_400_000 })],
      debts: [
        loan({ accountId: 'dear', balanceCents: 600_000, aprBps: 2000, minimumPaymentCents: 5_000 }),
        loan({ accountId: 'cheap', balanceCents: 600_000, aprBps: 400, minimumPaymentCents: 5_000 }),
      ],
    });
    const months = runPath(inputs, 'invest-spread').months;
    const cleared = months.findIndex((m) => m.debts.dear!.balanceCents === 0);
    expect(cleared).toBeGreaterThan(0);
    for (const m of months.slice(0, 12)) expect(m.debts.cheap!.paidCents).toBe(5_000);
    expect(months[cleared + 1]!.taxableCents - months[cleared]!.taxableCents).toBe(months[cleared + 1]!.leftoverCents);
  });

  it("puts a card's minimum on its lowest-APR balance and anything extra on its highest", () => {
    const venture = card({
      balanceCents: 2_480_000,
      creditLimitCents: 3_000_000,
      aprBps: 2749,
      aprs: [
        { type: 'purchase_apr', bps: 2749, balanceSubjectCents: 2_000_000 },
        { type: 'cash_apr', bps: 2949, balanceSubjectCents: 480_000 },
      ],
    });
    const m = runPath(makeInputs({ earners: [earner({ grossSalaryCents: 2_400_000 })], debts: [venture] }), 'avalanche').months[0]!;
    // Interest: $458.17 on purchases, $117.96 on the cash advance. Minimum: 1% of $25,376.13 plus that interest.
    const minimum = 25_376 + 45_817 + 11_796;
    expect(m.debts.card!.buckets).toEqual([
      { aprBps: 2749, balanceCents: 2_045_817 - minimum },
      { aprBps: 2949, balanceCents: 491_796 - (m.netPayCents - minimum) },
    ]);
  });
});

describe('deterministic mode: income and taxes', () => {
  const t = taxYear(2027, 0);

  it('turns gross pay into take-home with federal, payroll, state and local tax', () => {
    const m = runPath(makeInputs({ taxes: { stateTaxBps: 500, localTaxBps: 100 } }), 'minimums-only').months[0]!;
    // $120,000 a year: federal tax on the annual amount, withheld a twelfth at a time.
    const tax = Math.round(federalTax(12_000_000, 'single', t).taxCents / 12) + payrollTax(1_000_000, 0, t) + 50_000 + 10_000;
    expect(m).toMatchObject({ grossPayCents: 1_000_000, taxCents: tax, netPayCents: 1_000_000 - tax });
  });

  it('taxes each earner on their own return unless the household files jointly', () => {
    const sam = earner({ userId: 'u_sam', name: 'Sam', grossSalaryCents: 6_000_000 });
    const household = (filingStatus: 'single' | 'married_separate' | 'married_joint', earners = [earner({ grossSalaryCents: 6_000_000 }), sam]) =>
      makeInputs({ earners, taxes: { filingStatus } });
    const tax = (inputs: SimulationInputs) => runPath(inputs, 'minimums-only').months[0]!.taxCents;
    for (const status of ['single', 'married_separate'] as const) {
      expect(tax(household(status))).toBe(2 * tax(household(status, [earner({ grossSalaryCents: 6_000_000 })])));
    }
    // Jointly: one return on the combined income.
    expect(tax(household('married_joint'))).toBe(Math.round(federalTax(12_000_000, 'married_joint', t).taxCents / 12) + 2 * payrollTax(500_000, 0, t));
  });

  it('takes Traditional deferrals out before income tax, and Roth deferrals after', () => {
    const traditional = runPath(makeInputs({ earners: [earner({ contributionBps: 1000 })], taxes: { stateTaxBps: 500 } }), 'minimums-only').months[0]!;
    const tradTax = Math.round(federalTax(10_800_000, 'single', t).taxCents / 12) + payrollTax(1_000_000, 0, t) + 45_000;
    expect(traditional).toMatchObject({ contributionsCents: 100_000, traditionalCents: 100_000, rothCents: 0, taxCents: tradTax });
    expect(traditional.netPayCents).toBe(1_000_000 - 100_000 - tradTax);

    const roth = runPath(
      makeInputs({ earners: [earner({ contributionBps: 1000, traditionalShareBps: 0 })], taxes: { stateTaxBps: 500 } }),
      'minimums-only',
    ).months[0]!;
    const rothTax = Math.round(federalTax(12_000_000, 'single', t).taxCents / 12) + payrollTax(1_000_000, 0, t) + 50_000;
    expect(roth).toMatchObject({ contributionsCents: 100_000, traditionalCents: 0, rothCents: 100_000, taxCents: rothTax });
  });

  it('leaves Social Security out of state and local tax, when withholding and at the April true-up', () => {
    const inputs = makeInputs({
      earners: [
        earner({ userId: 'u_retired', age: 70, retirementAge: 65, socialSecurityMonthlyCents: 200_000 }),
        // Unpaid, but working two more years, so the horizon reaches the April true-up.
        earner({ userId: 'u_spouse', grossSalaryCents: 0, age: 40, retirementAge: 42 }),
      ],
      taxes: { stateTaxBps: 500, localTaxBps: 100 },
    });
    const months = runPath(inputs, 'minimums-only').months;
    // Federal tax on the 85% of benefits that's taxable, and nothing else.
    expect(months[0]!.taxCents).toBe(Math.round(federalTax(12 * 170_000, 'single', t).taxCents / 12));
    expect(months[15]).toMatchObject({ month: '2028-04', taxOwedCents: 0, taxRefundCents: 0 });
  });

  it('stops deferrals at the yearly limit until January, with the catch-up from 50, and matches up to the cap', () => {
    // $600,000 salary deferring 10%: $5,000 a month. Match: 100% of deferrals up to 5% of pay ($2,500).
    const high = (over: Partial<EarnerInput>) => earner({ grossSalaryCents: 60_000_000, contributionBps: 1000, matchBps: 10_000, matchCapBps: 500, ...over });
    const young = runPath(makeInputs({ earners: [high({})] }), 'minimums-only').months;
    expect(young.slice(0, 6).map((m) => m.contributionsCents)).toEqual([500_000, 500_000, 500_000, 500_000, 450_000, 0]);
    expect(young.slice(0, 6).map((m) => m.matchCents)).toEqual([250_000, 250_000, 250_000, 250_000, 250_000, 0]);
    expect(young[12]!.contributionsCents).toBe(500_000); // January 2028

    const fifty = runPath(makeInputs({ earners: [high({ age: 50, retirementAge: 53 })] }), 'minimums-only').months;
    expect(fifty.slice(0, 8).map((m) => m.contributionsCents)).toEqual([...Array(6).fill(500_000), 250_000, 0]);

    // A 457(b) has its own limit, so it keeps going after the 401(k) stops.
    const with457 = runPath(
      makeInputs({ earners: [high({ additionalPlans: [{ label: '457(b)', kind: '457b', contributionBps: 1000, traditionalShareBps: 10_000, matchBps: 0, matchCapBps: 0 }] })] }),
      'minimums-only',
    ).months;
    expect(with457.slice(0, 6).map((m) => m.contributionsCents)).toEqual([1_000_000, 1_000_000, 1_000_000, 1_000_000, 900_000, 0]);
  });
});

describe('deterministic mode: spending', () => {
  it('spends essentials, discretionary, seasonal bills, planned and recurring expenses', () => {
    const inputs = makeInputs({
      spending: {
        essentialMonthlyCents: 300_000,
        discretionaryMonthlyCents: 100_000,
        seasonalBills: [{ month: 3, amountCents: 90_000, label: 'Car insurance' }],
        plannedExpenses: [{ label: 'Roof', amountCents: 500_000, month: '2027-02' }],
        recurringExpenses: [{ label: 'Loan share', monthlyCents: 20_000, startMonth: '2027-02', endMonth: '2027-03', kind: 'essential' }],
      },
    });
    expect(runPath(inputs, 'minimums-only').months.slice(0, 4).map((m) => m.spendingCents)).toEqual([
      400_000, 400_000 + 500_000 + 20_000, 400_000 + 90_000 + 20_000, 400_000,
    ]);
  });

  it('applies raises and spending inflation each January, but not to planned or recurring amounts', () => {
    const inputs = makeInputs({
      earners: [earner({ annualRaiseBps: 300 })],
      spending: {
        essentialMonthlyCents: 300_000,
        expenseInflationBps: 1000,
        plannedExpenses: [{ label: 'Car', amountCents: 100_000, month: '2028-01' }],
      },
    });
    const months = runPath(inputs, 'minimums-only').months;
    expect([months[11]!.grossPayCents, months[12]!.grossPayCents]).toEqual([1_000_000, 1_030_000]);
    expect([months[11]!.spendingCents, months[12]!.spendingCents, months[13]!.spendingCents]).toEqual([300_000, 330_000 + 100_000, 330_000]);
  });

  it('pays mortgage escrow as spending, and only principal and interest to the loan', () => {
    const mortgage = loan({
      accountId: 'mortgage',
      subtype: 'mortgage',
      balanceCents: 35_000_000,
      aprBps: 275,
      minimumPaymentCents: 265_300,
      mortgage: { homeValueCents: 75_000_000, hasPmi: false, pmiMonthlyCents: 0, pmiDropLtvBps: null, escrowMonthlyCents: 100_000, escrowBalanceCents: null },
    });
    const m = runPath(makeInputs({ debts: [mortgage] }), 'minimums-only').months[0]!;
    expect(m.debts.mortgage!.paidCents).toBe(165_300);
    expect(m.spendingCents).toBe(100_000);
  });
});

describe('deterministic mode: bonuses', () => {
  /** A $12,000 target bonus each March, and one $50,000 loan. */
  const withBonus = (settings: InputsOverrides['settings'] = {}) =>
    makeInputs({
      earners: [earner({ bonusTargetCents: 1_200_000, bonusMonths: [3] })],
      taxes: { stateTaxBps: 500 },
      debts: [loan({ balanceCents: 5_000_000, aprBps: 1000, minimumPaymentCents: 50_000 })],
      settings,
    });

  it('pays the target bonus in its month, with supplemental federal withholding', () => {
    const months = runPath(withBonus(), 'minimums-only').months;
    expect(months.slice(0, 4).map((m) => m.bonusGrossCents)).toEqual([0, 0, 1_200_000, 0]);
    // 22% federal, payroll tax after two months of salary, 5% state.
    const tax = 264_000 + payrollTax(1_200_000, 2_000_000, taxYear(2027, 0)) + 60_000;
    expect(months[2]!.bonusNetCents).toBe(1_200_000 - tax);
  });

  it('takes retirement deferrals out of a bonus, matching them only when the plan matches bonuses', () => {
    // 10% deferred, all Traditional; the employer adds 50% of deferrals up to 6% of pay.
    const deferring = (matchOnBonus: boolean) =>
      makeInputs({
        earners: [earner({ bonusTargetCents: 1_200_000, bonusMonths: [3], contributionBps: 1000, matchBps: 5000, matchCapBps: 600, matchOnBonus })],
        taxes: { stateTaxBps: 500 },
      });
    const [, feb, mar] = runPath(deferring(true), 'minimums-only').months as [MonthRecord, MonthRecord, MonthRecord];
    // Deferred: $1,000 of salary and $1,200 of the bonus. Match: 50% of $600, and 50% of $720.
    expect(mar).toMatchObject({ contributionsCents: 220_000, matchCents: 66_000 });
    expect(mar.traditionalCents - feb.traditionalCents).toBe(286_000);
    // $12,000 − $1,200 deferred − 22% federal and 5% state on the other $10,800 − 7.65% payroll tax on all of it.
    expect(mar.bonusNetCents).toBe(1_200_000 - 120_000 - 237_600 - 54_000 - 91_800);

    const unmatched = runPath(deferring(false), 'minimums-only').months[2]!;
    expect(unmatched).toMatchObject({ contributionsCents: 220_000, matchCents: 30_000, bonusNetCents: mar.bonusNetCents });
  });

  it('raises the target bonus with pay each January', () => {
    const inputs = makeInputs({ earners: [earner({ annualRaiseBps: 300, bonusTargetCents: 1_200_000, bonusMonths: [3] })] });
    const months = runPath(inputs, 'minimums-only').months;
    // $12,000, then 3% more each year: $12,360 and $12,730.80, still 10% of salary.
    expect([2, 14, 26].map((m) => months[m]!.bonusGrossCents)).toEqual([1_200_000, 1_236_000, 1_273_080]);
  });

  it('sends the net bonus through the strategy like leftover money, or splits it', () => {
    const same = runPath(withBonus(), 'avalanche').months[2]!;
    expect(same.debts.loan!.paidCents).toBe(50_000 + same.leftoverCents + same.bonusNetCents);

    const split = runPath(withBonus({ bonusRule: 'split' }), 'minimums-only').months;
    const [feb, mar] = [split[1]!, split[2]!];
    // 50% to debt (highest APR first), 30% to the emergency fund, 20% spent.
    expect(mar.debts.loan!.paidCents).toBe(50_000 + Math.round(mar.bonusNetCents * 0.5));
    expect(mar.cashCents - feb.cashCents).toBe(Math.round(mar.bonusNetCents * 0.3));
    expect(mar.taxableCents - feb.taxableCents).toBe(mar.leftoverCents);
  });
});

describe('deterministic mode: assets and net worth', () => {
  it('grows investments with the market and cash at its APY, depreciates collateral, and nets it all in net worth', () => {
    const car = loan({ accountId: 'car', balanceCents: 1_000_000, aprBps: 0, minimumPaymentCents: 0, secured: true, collateralValueCents: 2_000_000, collateralDepreciationBps: 1200 });
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 0 })],
      debts: [car],
      assets: { cashCents: 1_000_000, savingsApyBps: 400, traditionalCents: 1_000_000, rothCents: 500_000, taxableCents: 200_000, hsaCents: 100_000 },
      simulation: { returnMeanBps: 1200 },
    });
    const m = runPath(inputs, 'minimums-only').months[0]!;
    const r = 1.12 ** (1 / 12) - 1;
    const grown = (cents: number) => Math.round(cents * (1 + r));
    const expected = {
      cashCents: 1_003_333,
      traditionalCents: grown(1_000_000),
      rothCents: grown(500_000),
      taxableCents: grown(200_000),
      // Not invested: earns the savings APY.
      hsaCents: 100_333,
      collateralCents: Math.round(2_000_000 * 0.88 ** (1 / 12)),
    };
    expect(m).toMatchObject(expected);
    expect(m.netWorthCents).toBe(Object.values(expected).reduce((s, x) => s + x, 0) - 1_000_000);
  });

  it('grows an invested HSA with the market instead of the savings APY', () => {
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 0 })],
      assets: { savingsApyBps: 400, hsaCents: 100_000, hsaInvested: true },
      simulation: { returnMeanBps: 1200 },
    });
    // 12% a year is 1.12^(1/12) − 1 = 0.9489% a month. The 4% APY would make it $1,003.33.
    expect(runPath(inputs, 'minimums-only').months[0]!.hsaCents).toBe(100_949);
  });

  it('records required obligations, card utilization, the cash buffer in months, and open debts', () => {
    const inputs = makeInputs({ debts: [card(), loan()], spending: { essentialMonthlyCents: 100_000 }, assets: { cashCents: 300_000 } });
    const m = runPath(inputs, 'minimums-only').months[0]!;
    expect(m.obligationsCents).toBe(m.debts.card!.paidCents + 30_422);
    expect(m.utilizationBps).toBe(Math.round((m.debts.card!.balanceCents * 10_000) / 1_000_000));
    expect(m).toMatchObject({ bufferMonths: 3, openDebts: 2 });
  });
});

describe('job loss and retirement', () => {
  /** Deterministic draws with the first earner out of work in the given months. */
  const outIn = (inputs: SimulationInputs, months: number[]): Draws => {
    const draws = deterministicDraws(inputs, timeline(inputs));
    for (const m of months) draws.outOfWork[0]![m] = true;
    return draws;
  };

  it('stops salary, pays severance once and unemployment up to the maximum weeks, and cuts discretionary spending', () => {
    const inputs = makeInputs({
      earners: [earner({ severanceWeeks: 4, unemploymentWeeklyCents: 50_000, unemploymentMaxWeeks: 8 })],
      spending: { discretionaryMonthlyCents: 100_000, cuttableBps: 5000 },
    });
    const months = runPath(inputs, 'minimums-only', outIn(inputs, [1, 2, 3])).months.slice(0, 5);
    // Severance: 4 weeks of $120,000. Benefits: $500 a week (52/12 weeks a month) until 8 weeks are used.
    expect(months.map((m) => m.grossPayCents)).toEqual([1_000_000, 923_077 + 216_667, 183_333, 0, 1_000_000]);
    expect(months.map((m) => m.spendingCents)).toEqual([100_000, 50_000, 50_000, 50_000, 100_000]);
  });

  it('takes supplemental income tax and payroll tax out of severance', () => {
    const inputs = makeInputs({ earners: [earner({ severanceWeeks: 26 })], taxes: { stateTaxBps: 500 } });
    const m = runPath(inputs, 'minimums-only', outIn(inputs, [1])).months[1]!;
    // Half of $120,000, less 22% federal, 5% state and 7.65% payroll tax.
    const tax = 1_320_000 + 300_000 + 459_000;
    expect(m).toMatchObject({ grossPayCents: 6_000_000, taxCents: tax, netPayCents: 6_000_000 - tax });
  });

  it('ends a contract on schedule in deterministic mode, unless an extension is more likely than not', () => {
    const contract = (extensionChanceBps: number) =>
      makeInputs({ earners: [earner({ jobEnd: { month: '2027-02', extensionChanceBps }, jobLossMonths: 2 })] });
    expect(runPath(contract(3000), 'minimums-only').months.slice(0, 5).map((m) => m.grossPayCents)).toEqual([
      1_000_000, 1_000_000, 0, 0, 1_000_000,
    ]);
    expect(runPath(contract(6000), 'minimums-only').months[2]!.grossPayCents).toBe(1_000_000);
  });

  it('ends a penalty APR after six on-time payments in a row', () => {
    // Out of work in the first month with no cash: the loan payment is missed, then paid from then on.
    const inputs = makeInputs({
      earners: [earner({ jobEnd: { month: '2026-12', extensionChanceBps: 0 }, jobLossMonths: 1 })],
      debts: [loan({ penaltyAprBps: 2999 })],
    });
    const months = runPath(inputs, 'minimums-only').months;
    expect(months[0]!.events.missedPayments).toEqual(['loan']);
    expect(months.slice(1, 8).map((m) => m.debts.loan!.buckets[0]!.aprBps)).toEqual([2999, 2999, 2999, 2999, 2999, 600, 600]);
  });

  it('starts the count of on-time payments over after another missed payment', () => {
    // $400 a month before tax covers the $304.22 payment, and avalanche puts the rest on the loan,
    // so nothing is saved up for the two months out of work.
    const inputs = makeInputs({ earners: [earner({ grossSalaryCents: 480_000 })], debts: [loan({ penaltyAprBps: 2999 })] });
    const months = runPath(inputs, 'avalanche', outIn(inputs, [0, 4])).months.slice(0, 12);
    expect(months.flatMap((m, i) => (m.events.missedPayments.length ? [i] : []))).toEqual([0, 4]);
    // Three on-time payments, the second miss, then six in a row (months 5 to 10) end the penalty.
    expect(months.map((m) => m.debts.loan!.buckets[0]!.aprBps)).toEqual([...Array<number>(10).fill(2999), 600, 600]);
  });

  it('replaces salary with Social Security after retirement, from age 62 at the earliest', () => {
    const inputs = makeInputs({
      earners: [
        earner({ userId: 'u_older', age: 61, retirementAge: 62, socialSecurityMonthlyCents: 200_000 }),
        earner({ userId: 'u_younger', age: 40, retirementAge: 43 }),
      ],
    });
    const months = runPath(inputs, 'minimums-only').months;
    expect(months.length).toBe(36);
    expect([months[11]!.grossPayCents, months[12]!.grossPayCents]).toEqual([2_000_000, 1_000_000 + 200_000]);
  });

  it('pays nothing between retiring before 62 and Social Security starting at 62', () => {
    const inputs = makeInputs({
      earners: [
        earner({ userId: 'u_older', age: 60, retirementAge: 61, socialSecurityMonthlyCents: 200_000 }),
        // Unpaid, but working three years, so the horizon reaches the older earner's 62nd birthday.
        earner({ userId: 'u_younger', grossSalaryCents: 0, age: 40, retirementAge: 43 }),
      ],
    });
    const pay = runPath(inputs, 'minimums-only').months.map((m) => m.grossPayCents);
    // Retires after 12 months, and turns 62 after 24.
    expect([pay[11], pay[12], pay[23], pay[24]]).toEqual([1_000_000, 0, 0, 200_000]);
  });

  it('raises Social Security with inflation each January, from the amount entered in today’s dollars', () => {
    const inputs = makeInputs({
      earners: [
        // Claims in January 2028, a year in: the first check already has that January's increase.
        earner({ userId: 'u_older', age: 61, retirementAge: 62, grossSalaryCents: 0, socialSecurityMonthlyCents: 200_000 }),
        earner({ userId: 'u_younger', age: 40, retirementAge: 43, grossSalaryCents: 0 }),
      ],
      // Expense inflation is a separate setting, and doesn't move the benefit.
      spending: { expenseInflationBps: 900 },
      simulation: { inflationBps: 250 },
    });
    const pay = runPath(inputs, 'minimums-only').months.map((m) => m.grossPayCents);
    // $2,000 × 1.025 = $2,050, then × 1.025 = $2,101.25.
    expect([pay[11], pay[12], pay[23], pay[24], pay[35]]).toEqual([0, 205_000, 205_000, 210_125, 210_125]);
  });
});

describe('deterministic mode: shortfalls and missed payments', () => {
  /** No income; $1,000 a month of essentials. */
  const broke = (over: InputsOverrides = {}) =>
    makeInputs({ earners: [earner({ grossSalaryCents: 0 })], ...over, spending: { essentialMonthlyCents: 100_000, ...over.spending } });

  it('covers a shortfall from cash above the floor, then the rest of the cash, then unused card credit', () => {
    const inputs = broke({
      assets: { cashCents: 150_000, minimumCheckingCents: 100_000 },
      debts: [card({ balanceCents: 0, creditLimitCents: 500_000 })],
    });
    const [m0, m1] = runPath(inputs, 'minimums-only').months as [MonthRecord, MonthRecord];
    expect(m0).toMatchObject({ cashCents: 50_000, events: { shortfallBorrowingCents: 0, tapped401k: false, missedPayments: [] } });
    expect(m1.cashCents).toBe(0);
    expect(m1.events.shortfallBorrowingCents).toBe(50_000);
    // Borrowed on the card at the 25% shortfall rate.
    expect(m1.debts.card!.buckets).toContainEqual({ aprBps: 2500, balanceCents: 50_000 });
  });

  it('sells taxable investments after the cash runs out, before borrowing', () => {
    const inputs = broke({ assets: { cashCents: 30_000, taxableCents: 50_000 }, debts: [card({ balanceCents: 0, creditLimitCents: 500_000 })] });
    const [m0, m1] = runPath(inputs, 'minimums-only').months as [MonthRecord, MonthRecord];
    expect(m0).toMatchObject({ cashCents: 0, taxableCents: 0, events: { shortfallBorrowingCents: 20_000 } });
    // Next month everything is borrowed: the spending and the card's own minimum.
    expect(m1.events.shortfallBorrowingCents).toBe(100_000 + m1.debts.card!.paidCents);
  });

  it('takes a 401(k) loan before the card when the plan offers loans, and repays it into the account', () => {
    const inputs = broke({
      earners: [earner({ grossSalaryCents: 0, planOffersLoans: true })],
      assets: { traditionalCents: 1_000_000 },
      debts: [card({ balanceCents: 0, creditLimitCents: 500_000 })],
    });
    const [m0, m1] = runPath(inputs, 'minimums-only').months as [MonthRecord, MonthRecord];
    expect(m0).toMatchObject({ retirementLoanCents: 100_000, events: { tapped401k: true, shortfallBorrowingCents: 100_000 } });
    expect(m0.debts.card!.balanceCents).toBe(0);
    // The loan is still part of the account: the balance counts it until it's repaid.
    expect(m0.traditionalCents).toBe(1_000_000);
    expect(m1.retirementLoanCents).toBeGreaterThan(100_000);
  });

  it('returns each 401(k) loan payment, interest included, to the account', () => {
    // Out of work for the first month, when a $1,000 expense takes a loan; paid from salary after that.
    const inputs = makeInputs({
      earners: [earner({ planOffersLoans: true, jobEnd: { month: '2026-12', extensionChanceBps: 0 }, jobLossMonths: 1 })],
      assets: { traditionalCents: 1_000_000 },
      spending: { plannedExpenses: [{ label: 'Repair', month: '2027-01', amountCents: 100_000 }] },
    });
    const [m0, m1] = runPath(inputs, 'minimums-only').months as [MonthRecord, MonthRecord];
    expect(m0).toMatchObject({ retirementLoanCents: 100_000, traditionalCents: 1_000_000 });
    // $1,000 at 8.5% over 60 months is $20.52 a month, $7.08 of it interest at first. The account
    // gets all $20.52 back and is owed $13.44 less, so it's ahead by the interest.
    expect(m1).toMatchObject({ retirementLoanCents: 100_000 + 708 - 2_052, traditionalCents: 1_000_708 });
  });

  it('returns a partial 401(k) loan payment to the account too', () => {
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 0, planOffersLoans: true })],
      assets: { traditionalCents: 20_000 },
      spending: {
        plannedExpenses: [
          { label: 'Repair', month: '2027-01', amountCents: 10_000 },
          { label: 'Repair', month: '2027-02', amountCents: 7_900 },
        ],
      },
    });
    const [m0, m1] = runPath(inputs, 'minimums-only').months as [MonthRecord, MonthRecord];
    expect(m0).toMatchObject({ retirementLoanCents: 10_000, traditionalCents: 20_000 });
    // The $100 not lent is withdrawn and nets $80 after 10% tax and the 10% penalty. $79 is spent, and
    // the last $1 goes toward the $2.06 loan payment: owed $100 + $0.71 interest − $1, plus the $1 returned.
    expect(m1.events.missedPayments).toEqual(['401k-loan']);
    expect(m1).toMatchObject({ retirementLoanCents: 9_971, traditionalCents: 10_071 });
  });

  it('withdraws from the 401(k) last, grossed up for income tax and the 10% penalty before 59½', () => {
    const young = runPath(broke({ assets: { traditionalCents: 1_000_000 } }), 'minimums-only').months[0]!;
    // No other income: 10% bracket + 10% penalty, so $1,000 takes $1,250.
    expect(young).toMatchObject({ traditionalCents: 875_000, events: { tapped401k: true, shortfallBorrowingCents: 0 } });

    const older = runPath(broke({ earners: [earner({ grossSalaryCents: 0, age: 60, retirementAge: 63 })], assets: { traditionalCents: 1_000_000 } }), 'minimums-only').months[0]!;
    expect(older.traditionalCents).toBe(1_000_000 - 111_112);
  });

  it('takes qualified Roth withdrawals, at 59½ and over, without tax', () => {
    const older = runPath(broke({ earners: [earner({ grossSalaryCents: 0, age: 60, retirementAge: 63 })], assets: { rothCents: 1_000_000 } }), 'minimums-only').months[0]!;
    expect(older).toMatchObject({ rothCents: 900_000, events: { tapped401k: true } });
  });

  it('misses a minimum it cannot cover: late fee, penalty APR, and a missed-payment flag', () => {
    const inputs = broke({
      spending: { essentialMonthlyCents: 0 },
      debts: [loan({ lateFeeCents: 3_000, penaltyAprBps: 2999 })],
    });
    const [m0, m1] = runPath(inputs, 'minimums-only').months as [MonthRecord, MonthRecord];
    expect(m0.events.missedPayments).toEqual(['loan']);
    expect(m0.debts.loan).toMatchObject({ paidCents: 0, balanceCents: 1_000_000 + 5_000 + 3_000 });
    expect(m1.debts.loan!.buckets[0]!.aprBps).toBe(2999);
  });

  it('charges a $30 late fee on a card with none entered, and none on a loan', () => {
    // No credit limit, so the card can't be borrowed on to make the payments.
    const inputs = broke({ spending: { essentialMonthlyCents: 0 }, debts: [card({ creditLimitCents: null }), loan()] });
    const m0 = runPath(inputs, 'minimums-only').months[0]!;
    expect(m0.events.missedPayments).toEqual(['card', 'loan']);
    // Each balance plus a month's interest (2% and 0.5%), and the card's fee.
    expect(m0.debts.card!.balanceCents).toBe(500_000 + 10_000 + 3_000);
    expect(m0.debts.loan!.balanceCents).toBe(1_000_000 + 5_000);
  });

  it('pays the mortgage before other minimums when there is not enough for both', () => {
    const mortgage = loan({
      accountId: 'mortgage',
      subtype: 'mortgage',
      balanceCents: 10_000_000,
      minimumPaymentCents: 80_000,
      mortgage: { homeValueCents: 20_000_000, hasPmi: false, pmiMonthlyCents: 0, pmiDropLtvBps: null, escrowMonthlyCents: 0, escrowBalanceCents: null },
    });
    // $900 in cash: enough for the $800 mortgage payment or the $304.22 loan payment, not both.
    const inputs = broke({ spending: { essentialMonthlyCents: 0 }, assets: { cashCents: 90_000 }, debts: [loan(), mortgage] });
    const m0 = runPath(inputs, 'minimums-only').months[0]!;
    expect(m0.events.missedPayments).toEqual(['loan']);
    expect(m0.debts.mortgage!.paidCents).toBe(80_000);
    expect(m0.debts.loan!.paidCents).toBe(10_000);
  });

  it('pays what it can toward a minimum it cannot cover in full, leaving nothing for the strategy', () => {
    // $2,000 a year comes to about $154 a month after payroll tax, against a $304 minimum.
    const inputs = broke({ earners: [earner({ grossSalaryCents: 200_000 })], spending: { essentialMonthlyCents: 0 }, debts: [loan()] });
    const m0 = runPath(inputs, 'minimums-only').months[0]!;
    expect(m0.events.missedPayments).toEqual(['loan']);
    expect(m0.netPayCents).toBeGreaterThan(0);
    expect(m0.debts.loan!.paidCents).toBe(m0.netPayCents);
    expect(m0).toMatchObject({ leftoverCents: 0, taxableCents: 0 });
  });

  it('puts spending nothing else can cover on a shortfall loan', () => {
    const m0 = runPath(broke(), 'minimums-only').months[0]!;
    expect(m0.debts['shortfall-loan']).toMatchObject({ balanceCents: 100_000 });
    expect(m0).toMatchObject({ totalDebtCents: 100_000, events: { shortfallBorrowingCents: 100_000 } });
  });
});

describe('deterministic mode: promo rates', () => {
  /** $5,000 at 0% through March 2027 (the first three simulated months), 24% after. */
  const promoCard = (over: Partial<DebtInput> = {}) => card({ promoAprBps: 0, promoEndDate: '2027-03-31', ...over });

  it('charges the promo rate until its end date and the regular APR after', () => {
    const path = runPath(makeInputs({ debts: [promoCard()] }), 'minimums-only');
    expect(path.months.slice(0, 3).map((m) => m.debts.card!.interestCents)).toEqual([0, 0, 0]);
    expect(path.months[3]!.debts.card!.interestCents).toBe(Math.round((path.months[2]!.debts.card!.balanceCents * 2400) / 120_000));

    // A 0% balance transfer next to purchases: only the transferred balance is on promo.
    const split = runPath(
      makeInputs({
        debts: [
          promoCard({
            aprs: [
              { type: 'balance_transfer_apr', bps: 0, balanceSubjectCents: 400_000 },
              { type: 'purchase_apr', bps: 2400, balanceSubjectCents: 100_000 },
            ],
          }),
        ],
      }),
      'minimums-only',
    );
    expect(split.months[0]!.debts.card!.interestCents).toBe(2_000);
    expect(split.months[0]!.debts.card!.buckets.map((b) => b.aprBps)).toEqual([0, 2400]);
    expect(split.months[3]!.debts.card!.buckets.map((b) => b.aprBps)).toEqual([2400, 2400]);
  });

  describe('with a balance still reported at the promo rate', () => {
    // Simulated months start in January 2027, the month after `asOf`.
    const transferCard = (promoEndDate: string) =>
      promoCard({
        promoEndDate,
        aprs: [
          { type: 'balance_transfer_apr', bps: 0, balanceSubjectCents: 300_000 },
          { type: 'cash_apr', bps: 2900, balanceSubjectCents: 100_000 },
          { type: 'purchase_apr', bps: 2400, balanceSubjectCents: 100_000 },
        ],
      });
    const ratesByMonth = (promoEndDate: string) =>
      runPath(makeInputs({ debts: [transferCard(promoEndDate)] }), 'minimums-only').months.map((m) => m.debts.card!.buckets.map((b) => b.aprBps));

    it.each(['2026-12-31', '2026-06-30'])('charges it the regular APR from the first month when the promo ended on %s', (promoEndDate) => {
      const path = runPath(makeInputs({ debts: [transferCard(promoEndDate)] }), 'minimums-only');
      // 2% on the $3,000 transfer and the $1,000 of purchases; the cash advance keeps its own 29%.
      expect(path.months[0]!.debts.card!.interestCents).toBe(6_000 + 2_417 + 2_000);
      expect(ratesByMonth(promoEndDate)[0]).toEqual([2400, 2900, 2400]);
    });

    it('keeps it at the promo rate through a promo that ends in the first month', () => {
      expect(ratesByMonth('2027-01-31').slice(0, 2)).toEqual([[0, 2900, 2400], [2400, 2900, 2400]]);
    });
  });

  it('charges all the deferred interest since the start when a deferred-interest promo ends with a balance', () => {
    const path = runPath(makeInputs({ debts: [promoCard({ deferredInterest: true })] }), 'minimums-only');
    // Balances $5,000 → $4,950 → $4,900.50 → $4,851.49 under 1%-of-balance minimums. Back interest
    // at 2% a month on the first three: $100 + $99 + $98.01, then April's 2% on the larger balance.
    expect(path.months[2]!.debts.card!.balanceCents).toBe(485_149);
    expect(path.months[3]!.debts.card!.interestCents).toBe(29_701 + Math.round(((485_149 + 29_701) * 2400) / 120_000));
  });
});
