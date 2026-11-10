import { describe, expect, it } from 'vitest';
import { runPath } from '../src/simulation/engine.js';
import { METRICS, type MetricId, percentiles, scoreStrategies, type Stat, summarizePath } from '../src/simulation/scorecard.js';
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

  it("reports money in today's dollars, deflated by the inflation setting", () => {
    const inputs = household({ simulation: { inflationBps: 1000 } });
    const path = runPath(inputs, 'avalanche');
    const months = path.months.length;
    expect(summarizePath(path, inputs).netWorthEndCents).toBe(Math.round(path.months.at(-1)!.netWorthCents / 1.1 ** (months / 12)));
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

  it('combines the goals into a 0–100 overall score by their weights', () => {
    expect(scoreStrategies(rows(), weights({ interest: 10 })).overall).toEqual({ a: 100, b: 0 });
    expect(scoreStrategies(rows(), weights({ interest: 5, retirement: 5 })).overall).toEqual({ a: 50, b: 50 });
    expect(scoreStrategies(rows(), weights({ interest: 2, retirement: 8 }))).toMatchObject({ overall: { a: 20, b: 80 }, winners: { overall: ['b'] } });
  });
});
