import { describe, expect, it } from 'vitest';
import { replayPath, replayPathAsync, runPath, simulate, simulateAsync, timeline } from '../src/simulation/engine.js';
import { correlatedNormals, deterministicDraws, drawPaths, mulberry32 } from '../src/simulation/random.js';
import { card, earner, loan, makeInputs } from './simulationFixtures.js';

/** A household with every random part switched on, over 10 years. */
const risky = () =>
  makeInputs({
    earners: [
      earner({
        grossSalaryCents: 9_000_000,
        age: 40,
        retirementAge: 50,
        jobLossProbabilityBps: 3000,
        jobLossMonths: 4,
        unemploymentWeeklyCents: 40_000,
        unemploymentMaxWeeks: 26,
        bonusTargetCents: 900_000,
        bonusMonths: [3],
        bonusRatings: [
          { label: 'Low', probabilityBps: 2000, multiplierBps: 5000 },
          { label: 'Meets', probabilityBps: 8000, multiplierBps: 10_000 },
        ],
        companyFactors: [
          { label: 'Weak', probabilityBps: 3000, multiplierBps: 0 },
          { label: 'Normal', probabilityBps: 7000, multiplierBps: 10_000 },
        ],
      }),
    ],
    spending: { essentialMonthlyCents: 300_000, discretionaryMonthlyCents: 150_000 },
    debts: [card(), loan()],
    assets: { cashCents: 500_000, traditionalCents: 2_000_000 },
    simulation: { returnMeanBps: 700, returnSdBps: 1500, correlationMarketLayoffBps: 3000, correlationMarketBonusBps: 4000, correlationLayoffBonusBps: 3000 },
  });

function pearson(xs: number[], ys: number[]) {
  const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;
  const [mx, my] = [mean(xs), mean(ys)];
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  xs.forEach((x, i) => {
    sxy += (x - mx) * (ys[i]! - my);
    sxx += (x - mx) ** 2;
    syy += (ys[i]! - my) ** 2;
  });
  return sxy / Math.sqrt(sxx * syy);
}

describe('random draws', () => {
  it('correlates the market, layoff and bonus draws as set', () => {
    const rng = mulberry32(7);
    const draws = Array.from({ length: 20_000 }, () => correlatedNormals(rng, { marketLayoffBps: 3000, marketBonusBps: 4000, layoffBonusBps: -2000 }));
    const col = (i: number) => draws.map((d) => d[i]!);
    expect(pearson(col(0), col(1))).toBeCloseTo(0.3, 1);
    expect(pearson(col(0), col(2))).toBeCloseTo(0.4, 1);
    expect(pearson(col(1), col(2))).toBeCloseTo(-0.2, 1);
  });

  it('draws market returns, job losses and bonus outcomes at the rates set', () => {
    const inputs = risky();
    const tl = timeline(inputs);
    const rng = mulberry32(1);
    const yearly: number[] = [];
    const multipliers: number[] = [];
    let starts = 0;
    for (let run = 0; run < 400; run++) {
      const d = drawPaths(inputs, tl, rng);
      for (let y = 0; y < 10; y++) yearly.push(d.marketReturns.slice(y * 12, y * 12 + 12).reduce((g, r) => g * (1 + r), 1) - 1);
      d.outOfWork[0]!.forEach((out, m) => (starts += out && !d.outOfWork[0]![m - 1] ? 1 : 0));
      multipliers.push(...d.bonusMultiplierBps[0]!);
    }
    const mean = yearly.reduce((s, x) => s + x, 0) / yearly.length;
    const sd = Math.sqrt(yearly.reduce((s, x) => s + (x - mean) ** 2, 0) / yearly.length);
    expect(Math.abs(mean - 0.07)).toBeLessThan(0.01);
    expect(Math.abs(sd - 0.15)).toBeLessThan(0.01);
    // 30% a year, a little less when a draw lands inside a spell that's already running.
    expect(starts / 4000).toBeGreaterThan(0.26);
    expect(starts / 4000).toBeLessThan(0.31);
    const rate = (bps: number) => multipliers.filter((x) => x === bps).length / multipliers.length;
    expect(Math.abs(rate(0) - 0.3)).toBeLessThan(0.03);
    expect(Math.abs(rate(5000) - 0.14)).toBeLessThan(0.03);
    expect(Math.abs(rate(10_000) - 0.56)).toBeLessThan(0.03);
  });

  it('takes fees the same way on the deterministic path as on random ones', () => {
    const inputs = makeInputs({ simulation: { returnMeanBps: 700, returnSdBps: 0, feesBps: 100 } });
    const tl = timeline(inputs);
    const expected = deterministicDraws(inputs, tl).marketReturns[0]!;
    expect((1 + expected) ** 12).toBeCloseTo(1.07 * 0.99, 12);
    expect(drawPaths(inputs, tl, mulberry32(1)).marketReturns[0]!).toBeCloseTo(expected, 12);
  });

  it('gives every strategy in a run the same income and spending; only where leftover money goes differs', () => {
    const inputs = risky();
    const tl = timeline(inputs);
    const rng = mulberry32(3);
    for (let run = 0; run < 5; run++) {
      const draws = drawPaths(inputs, tl, rng);
      const paths = inputs.strategies.map((s) => runPath(inputs, s.id, draws));
      const income = (i: number) => paths[i]!.months.map((m) => m.grossPayCents + m.bonusGrossCents);
      const spending = (i: number) => paths[i]!.months.map((m) => m.spendingCents);
      for (let i = 1; i < paths.length; i++) {
        expect(income(i)).toEqual(income(0));
        expect(spending(i)).toEqual(spending(0));
      }
      expect(paths[1]!.months.at(-1)!.netWorthCents).not.toBe(paths[0]!.months.at(-1)!.netWorthCents);
    }
  });
});

describe('simulate', () => {
  it('gives the same results for the same seed, and different results for another', () => {
    const a = simulate(risky(), { runs: 30, seed: 11 });
    expect(simulate(risky(), { runs: 30, seed: 11 })).toEqual(a);
    expect(simulate(risky(), { runs: 30, seed: 12 })).not.toEqual(a);
    expect(a).toMatchObject({ runs: 30, seed: 11, deterministic: false, asOf: '2026-12-15' });
    expect(a.months).toHaveLength(120);
    expect(a.strategies.map((s) => s.id)).toEqual(risky().strategies.map((s) => s.id));
  });

  it("uses the inputs' run count and seed, and runs once when deterministic", () => {
    const inputs = risky();
    inputs.simulation.runs = 7;
    expect(simulate(inputs)).toMatchObject({ runs: 7, seed: 42 });
    const once = simulate(inputs, { deterministic: true });
    expect(once).toMatchObject({ runs: 1, deterministic: true });
    // One run: every percentile is that run's value.
    const interest = once.strategies[0]!.metrics.interest!;
    expect(interest.p10).toBe(interest.p90);
  });

  it('gives the same results without blocking when run asynchronously, and stops when told to', async () => {
    expect(await simulateAsync(risky(), { runs: 6, seed: 9, yieldEvery: 2 })).toEqual(simulate(risky(), { runs: 6, seed: 9 }));
    const stop = new AbortController();
    const pending = simulateAsync(risky(), { runs: 500, yieldEvery: 1, signal: stop.signal });
    stop.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
  });

  it('summarizes each strategy with percentile bands over time', () => {
    const results = simulate(risky(), { runs: 25, seed: 5 });
    for (const s of results.strategies) {
      for (const series of Object.values(s.series)) {
        expect(series.p50).toHaveLength(120);
        series.p50.forEach((v, i) => {
          if (v === null) return;
          expect(series.p10[i]!).toBeLessThanOrEqual(v);
          expect(series.p90[i]!).toBeGreaterThanOrEqual(v);
        });
      }
    }
  });

  it('replays a run the same way without blocking, handing the event loop back while it redraws', async () => {
    const inputs = risky();
    const order: string[] = [];
    setImmediate(() => order.push('other work'));
    const path = await replayPathAsync(inputs, 'avalanche', 40, { yieldEvery: 5 });
    order.push('replay done');
    // Work queued behind the replay ran before it finished.
    expect(order).toEqual(['other work', 'replay done']);
    expect(path).toEqual(replayPath(inputs, 'avalanche', 40));
  });
});
