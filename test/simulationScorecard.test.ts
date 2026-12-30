import { describe, expect, it } from 'vitest';
import { runPath, simulate } from '../src/simulation/engine.js';
import { METRICS, type MetricId, percentiles, Scorecard, scoreStrategies, type Stat, summarizePath } from '../src/simulation/scorecard.js';
import { earner, loan, makeInputs } from './simulationFixtures.js';

/** $2,000 a month, two loans, 12 years to retirement. */
const household = (over: Parameters<typeof makeInputs>[0] = {}) =>
  makeInputs({
    earners: [earner({ grossSalaryCents: 2_400_000, age: 40, retirementAge: 52 })],
    debts: [
      loan({ accountId: 'small', balanceCents: 100_000, aprBps: 1200, minimumPaymentCents: 5_000 }),
      loan({ accountId: 'big', balanceCents: 2_900_000, aprBps: 600, minimumPaymentCents: 10_000 }),
    ],
    spending: { essentialMonthlyCents: 50_000 },
    assets: { cashCents: 100_000, traditionalCents: 1_000_000 },
    taxes: { retirementTaxRateBps: 2000 },
    ...over,
  });

/** A score, a rate for auto loans, and a car loan in March 2028 (month 15). */
const credit = {
  scores: [{ userId: null, model: 'FICO 8', score: 700 }],
  rateTable: [{ loanType: 'auto' as const, band: 'good' as const, aprBps: 700 }],
  plannedBorrowing: [{ type: 'auto' as const, amountCents: 2_000_000, month: '2028-03', termMonths: 48 }],
};

describe('summarizePath', () => {
  it('measures interest, payoffs, safety, retirement savings and net worth along a path', () => {
    const inputs = household();
    const path = runPath(inputs, 'snowball');
    const s = summarizePath(path, inputs);
    const months = path.months;
    const end = months.at(-1)!;
    expect(s.interestCents).toBe(months.reduce((t, m) => t + m.interestCents, 0));
    expect(s.debtFreeMonth).toBe(months.findIndex((m) => m.totalDebtCents === 0) + 1);
    expect(s.firstPayoffMonth).toBe(months.findIndex((m) => m.debts.small!.balanceCents === 0) + 1);
    expect(s.payoffsYear1).toBe(1);
    expect(s.lowestBufferMonths).toBe(Math.min(...months.map((m) => m.bufferMonths!)));
    expect(s).toMatchObject({ missedPayment: false, tapped401k: false, shortfallBorrowingCents: 0, monthsOver30Utilization: 0 });
    // Flexibility: the first month required payments are at most 36% of take-home pay.
    expect(s.flexibleMonth).toBe(months.findIndex((m) => m.netPayCents > 0 && m.obligationsCents * 10_000 <= 3600 * m.netPayCents) + 1);
    // Traditional balances after the 20% tax expected in retirement.
    expect(s.retirementCents).toBe(Math.round(end.traditionalCents * 0.8) + end.rothCents + end.taxableCents + end.hsaCents);
    expect([s.netWorth5yCents, s.netWorth10yCents, s.netWorthEndCents]).toEqual([
      months[59]!.netWorthCents,
      months[119]!.netWorthCents,
      end.netWorthCents,
    ]);
  });

  it('leaves the mortgage out of the debt-free month, and says when debts outlast the horizon', () => {
    const mortgage = loan({
      accountId: 'mortgage',
      subtype: 'mortgage',
      balanceCents: 30_000_000,
      aprBps: 300,
      minimumPaymentCents: 150_000,
      mortgage: { homeValueCents: 50_000_000, hasPmi: false, pmiMonthlyCents: null, pmiDropLtvBps: null, escrowMonthlyCents: null, escrowBalanceCents: null },
    });
    const inputs = household({ earners: [earner({ grossSalaryCents: 6_000_000, age: 40, retirementAge: 52 })] });
    inputs.debts.push(mortgage);
    const path = runPath(inputs, 'avalanche');
    expect(path.months.at(-1)!.debts.mortgage!.balanceCents).toBeGreaterThan(0);
    expect(summarizePath(path, inputs).debtFreeMonth).toBe(path.months.findIndex((m) => m.debts.small!.balanceCents + m.debts.big!.balanceCents === 0) + 1);

    const neverFree = household({ earners: [earner({ grossSalaryCents: 1_000_000, age: 40, retirementAge: 41 })] });
    expect(summarizePath(runPath(neverFree, 'minimums-only'), neverFree).debtFreeMonth).toBeNull();
  });

  it('adds a debt-free month that counts the mortgage, shown only when there is a mortgage', () => {
    const mortgage = loan({
      accountId: 'mortgage',
      subtype: 'mortgage',
      balanceCents: 2_000_000,
      aprBps: 300,
      minimumPaymentCents: 30_000,
      mortgage: { homeValueCents: 30_000_000, hasPmi: false, pmiMonthlyCents: null, pmiDropLtvBps: null, escrowMonthlyCents: null, escrowBalanceCents: null },
    });
    const inputs = household();
    inputs.debts.push(mortgage);
    const path = runPath(inputs, 'avalanche');
    const s = summarizePath(path, inputs);
    expect(s.debtFreeAllMonth).toBe(path.months.findIndex((m) => m.totalDebtCents === 0) + 1);
    expect(s.debtFreeAllMonth).toBeGreaterThan(s.debtFreeMonth!);

    expect(simulate(inputs, { deterministic: true }).metrics.map((m) => m.id)).toContain('debtFreeAllMonth');
    expect(simulate(household(), { deterministic: true }).metrics.map((m) => m.id)).not.toContain('debtFreeAllMonth');
    // A planned mortgage counts too.
    const planning = household({
      credit: {
        scores: [{ userId: null, model: 'FICO 8', score: 700 }],
        rateTable: [{ loanType: 'mortgage', band: 'good', aprBps: 600 }],
        plannedBorrowing: [{ type: 'mortgage', amountCents: 20_000_000, month: '2028-03', termMonths: 360 }],
      },
    });
    expect(simulate(planning, { deterministic: true }).metrics.map((m) => m.id)).toContain('debtFreeAllMonth');
  });

  it('rates retirement readiness: 4% of savings a year plus Social Security, against today’s spending', () => {
    const inputs = household({
      earners: [earner({ grossSalaryCents: 2_400_000, age: 40, retirementAge: 52, socialSecurityMonthlyCents: 150_000 })],
      spending: { essentialMonthlyCents: 50_000, discretionaryMonthlyCents: 50_000 },
    });
    const s = summarizePath(runPath(inputs, 'avalanche'), inputs);
    const income = (s.retirementCents * 0.04) / 12 + 150_000;
    expect(s.retirementReadinessPct).toBe(Math.round((income / 100_000) * 1000) / 10);
    expect(METRICS.find((m) => m.id === 'retirementReadiness')).toMatchObject({ unit: 'percent', better: 'higher', goal: 'retirement' });

    const noSpending = household({ spending: { essentialMonthlyCents: 0 } });
    expect(summarizePath(runPath(noSpending, 'avalanche'), noSpending).retirementReadinessPct).toBeNull();
  });

  it('reports the score and the interest of the planned loan, or nothing without one', () => {
    const inputs = household({ credit });
    const path = runPath(inputs, 'avalanche');
    const s = summarizePath(path, inputs);
    const at = path.months.findIndex((m) => m.events.newLoans.length > 0);
    expect(at).toBe(14);
    expect(s.plannedLoanScore).toBe(path.months[at]!.creditScore);
    expect(s.plannedLoanInterestCents).toBeGreaterThan(0);
    expect(s.plannedLoanInterestCents).toBe(path.months.reduce((t, m) => t + m.plannedLoanInterestCents, 0));
    expect(summarizePath(runPath(household(), 'avalanche'), household())).toMatchObject({ plannedLoanScore: null, plannedLoanInterestCents: null });
  });

  it('totals interest after tax, so deductible interest costs less', () => {
    const student = loan({
      accountId: 'student',
      subtype: 'student',
      balanceCents: 2_000_000,
      aprBps: 600,
      minimumPaymentCents: 22_204,
      taxDeductible: true,
      student: { federal: true, repaymentPlan: null, loanStatus: null, pslfPaymentsMade: null, pslfPaymentsRemaining: null },
    });
    const inputs = household({ debts: [student] });
    const path = runPath(inputs, 'minimums-only');
    const s = summarizePath(path, inputs);
    expect(s.interestCents).toBe(path.months.reduce((t, m) => t + m.interestAfterTaxCents, 0));
    expect(s.interestCents).toBeLessThan(path.months.reduce((t, m) => t + m.interestCents, 0));
    expect(METRICS.find((m) => m.id === 'interest')!.label).toBe('Total interest after tax');
  });

  it("reports money in today's dollars, deflated by the inflation setting", () => {
    const inputs = household({ simulation: { inflationBps: 1000 } });
    const path = runPath(inputs, 'avalanche');
    const months = path.months.length;
    expect(summarizePath(path, inputs).netWorthEndCents).toBe(Math.round(path.months.at(-1)!.netWorthCents / 1.1 ** (months / 12)));
  });

  it('leaves severance out of the month required payments fall under 36% of take-home pay', () => {
    // $60,000 a year with 26 weeks of severance, and $2,500 of payments a month until the small loan is gone.
    const alex = earner({ grossSalaryCents: 6_000_000, severanceWeeks: 26, jobLossMonths: 6 });
    const inputs = makeInputs({
      earners: [alex],
      debts: [
        loan({ accountId: 'small', balanceCents: 1_800_000, aprBps: 0, minimumPaymentCents: 150_000 }),
        loan({ accountId: 'big', balanceCents: 6_000_000, aprBps: 0, minimumPaymentCents: 100_000 }),
      ],
      spending: { essentialMonthlyCents: 200_000 },
    });
    const results = simulate(inputs, { deterministic: true, sensitivity: true });
    const flexible = (strategies: Array<{ id: string; metrics: Record<MetricId, Stat | null> }>) =>
      strategies.find((s) => s.id === 'minimums-only')!.metrics.flexibleMonth!.p50;
    expect(flexible(results.sensitivity!.base)).toBe(13);
    const outOfWork = results.sensitivity!.variants.find((v) => v.id === 'jobLossOn')!;
    expect(flexible(outOfWork.strategies)).toBeGreaterThanOrEqual(13);

    // The job ends before the first month: its $21,105 of severance is all the pay there is until July.
    const endsNow = { month: '2026-12', extensionChanceBps: 0 };
    const laidOff = { ...inputs, earners: [{ ...alex, jobEnd: endsNow }] };
    const path = runPath(laidOff, 'minimums-only');
    expect(path.months[0]).toMatchObject({ netPayCents: 2_110_500, severanceNetCents: 2_110_500, obligationsCents: 250_000 });
    expect(path.months.slice(1, 6).map((m) => m.netPayCents)).toEqual([0, 0, 0, 0, 0]);
    expect(path.months.slice(1).every((m) => m.severanceNetCents === 0)).toBe(true);
    expect(summarizePath(path, laidOff).flexibleMonth).toBeGreaterThan(6);

    // A partner's pay in the same month still counts by itself.
    const partner = (grossSalaryCents: number) => {
      const both = { ...laidOff, earners: [...laidOff.earners, earner({ userId: 'u_sam', name: 'Sam', grossSalaryCents })] };
      return summarizePath(runPath(both, 'minimums-only'), both).flexibleMonth;
    };
    expect(partner(12_000_000)).toBe(1);
    expect(partner(6_000_000)).toBeGreaterThan(1);
  });
});

describe('scorecard', () => {
  it('takes the 10th, 50th and 90th percentile, nearest rank', () => {
    expect(percentiles([5, 1, 4, 2, 3, 6, 7, 8, 9, 10])).toEqual({ p10: 1, p50: 5, p90: 9 });
    expect(percentiles([42])).toEqual({ p10: 42, p50: 42, p90: 42 });
  });

  const stat = (v: number): Stat => ({ p10: v, p50: v, p90: v });
  /** Two strategies that tie on everything except interest (A wins) and retirement (B wins). */
  const rows = () => {
    const same = Object.fromEntries(METRICS.map((m) => [m.id, stat(1)])) as Record<MetricId, Stat | null>;
    return [
      { id: 'a', metrics: { ...same, interest: stat(100), retirement: stat(1000) } },
      { id: 'b', metrics: { ...same, interest: stat(200), retirement: stat(2000) } },
    ];
  };
  const weights = (over: Record<string, number>) => ({ interest: 0, debtFree: 0, motivation: 0, safety: 0, retirement: 0, wealth: 0, flexibility: 0, credit: 0, ...over });

  it('marks the best median in each column, and none where every strategy ties', () => {
    const { winners } = scoreStrategies(rows(), weights({ interest: 5 }));
    expect(winners.interest).toEqual(['a']);
    expect(winners.retirement).toEqual(['b']);
    expect(winners.netWorth5y).toEqual([]);
  });

  it('scores the flexibility goal by when obligations fall under 36% of take-home pay', () => {
    const [a, b] = rows();
    a!.metrics.flexibleMonth = stat(12);
    b!.metrics.flexibleMonth = stat(24);
    expect(scoreStrategies([a!, b!], weights({ flexibility: 10 })).overall).toEqual({ a: 100, b: 0 });
  });

  it('builds the bands over time from a sample of at most 1,000 runs, and the scorecard from all of them', () => {
    const inputs = household();
    const path = runPath(inputs, 'avalanche');
    const card = new Scorecard(inputs, path.months.map((m) => m.month), 2500);
    for (let run = 0; run < 2500; run++) {
      // Each run's debt is its own index, so the true median is 1,249.
      const months = path.months.map((m) => ({ ...m, totalDebtCents: run, interestAfterTaxCents: m.interestAfterTaxCents + run }));
      inputs.strategies.forEach((_, i) => card.add(i, run, { ...path, months }));
    }
    const results = card.results({ seed: 1, deterministic: false });
    const median = results.strategies[0]!.series.totalDebt.p50[0]!;
    expect(Math.abs(median - 1249)).toBeLessThanOrEqual(3);
    expect(results.strategies[0]!.metrics.interest!.p50).toBe(summarizePath(path, inputs).interestCents + 1249 * path.months.length);
  });

  it('combines the goals into a 0–100 overall score by their weights', () => {
    expect(scoreStrategies(rows(), weights({ interest: 10 })).overall).toEqual({ a: 100, b: 0 });
    expect(scoreStrategies(rows(), weights({ interest: 5, retirement: 5 })).overall).toEqual({ a: 50, b: 50 });
    expect(scoreStrategies(rows(), weights({ interest: 2, retirement: 8 }))).toMatchObject({ overall: { a: 20, b: 80 }, winners: { overall: ['b'] } });
  });

  it('shows the planned-loan rows only when a planned loan falls in the horizon, and bands the score over time', () => {
    const plain = simulate(household(), { deterministic: true });
    expect(plain.metrics.map((m) => m.id)).not.toContain('plannedLoanScore');
    expect(plain.plannedLoans).toEqual([]);
    expect(plain.strategies[0]!.series.creditScore.p50.every((v) => v === null)).toBe(true);

    const results = simulate(household({ credit }), { deterministic: true });
    expect(results.metrics.map((m) => m.id)).toEqual(expect.arrayContaining(['plannedLoanScore', 'plannedLoanInterest']));
    expect(results.plannedLoans).toEqual([{ month: '2028-03', label: 'Auto loan' }]);
    const path = runPath(household({ credit }), 'avalanche');
    const avalanche = results.strategies.find((x) => x.id === 'avalanche')!;
    expect(avalanche.series.creditScore.p50).toEqual(path.months.map((m) => m.creditScore));
    expect(avalanche.metrics.plannedLoanScore!.p50).toBe(path.months[14]!.creditScore);
  });
});
