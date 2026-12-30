import { describe, expect, it } from 'vitest';
import { runPath, simulate, timeline } from '../src/simulation/engine.js';
import { drawPaths, mulberry32 } from '../src/simulation/random.js';
import { SENSITIVITY_RUNS, sensitivityVariants } from '../src/simulation/sensitivity.js';
import { card, earner, loan, makeInputs } from './simulationFixtures.js';

/** A household with every random part switched on, over 3 years. */
const risky = (over: Parameters<typeof earner>[0] = {}) =>
  makeInputs({
    earners: [
      earner({
        grossSalaryCents: 9_000_000,
        age: 40,
        retirementAge: 43,
        jobLossProbabilityBps: 3000,
        jobLossMonths: 4,
        unemploymentWeeklyCents: 40_000,
        unemploymentMaxWeeks: 26,
        bonusTargetCents: 900_000,
        bonusMonths: [3],
        bonusRatings: [
          { label: 'Low', probabilityBps: 2000, multiplierBps: 5000 },
          { label: 'High', probabilityBps: 8000, multiplierBps: 13_000 },
        ],
        companyFactors: [
          { label: 'Weak', probabilityBps: 3000, multiplierBps: 5000 },
          { label: 'Strong', probabilityBps: 7000, multiplierBps: 12_000 },
        ],
        ...over,
      }),
    ],
    spending: { essentialMonthlyCents: 300_000, discretionaryMonthlyCents: 150_000 },
    debts: [card(), loan()],
    assets: { cashCents: 500_000, traditionalCents: 2_000_000 },
    simulation: { returnMeanBps: 700, returnSdBps: 1500 },
  });

const metricsOf = (r: { strategies: Array<{ id: string; metrics: unknown; overallScore: number }> }) =>
  r.strategies.map((s) => ({ id: s.id, metrics: s.metrics, overallScore: s.overallScore }));
const variant = (r: ReturnType<typeof simulate>, id: string) => r.sensitivity!.variants.find((v) => v.id === id);

describe('sensitivity runs', () => {
  it('reruns the scorecard per variant over the same seed, at most 200 runs, beside the base over those same runs', () => {
    const inputs = risky();
    const results = simulate(inputs, { runs: 6, seed: 3, sensitivity: { runs: 4 } });
    expect(results.sensitivity!.runs).toBe(4);
    // The base over the same 4 runs is what a 4-run simulation scores.
    expect(results.sensitivity!.base).toEqual(metricsOf(simulate(inputs, { runs: 4, seed: 3 })));

    // Each variant is the scorecard of the changed inputs over those runs.
    const low = risky();
    low.simulation.returnMeanBps = 500;
    expect(variant(results, 'returnsLow')!.strategies.map(({ id, metrics, overallScore }) => ({ id, metrics, overallScore }))).toEqual(
      metricsOf(simulate(low, { runs: 4, seed: 3 })),
    );
    expect(variant(results, 'returnsHigh')!.label).toBe('Returns at 9% (2 points higher)');

    expect(simulate(inputs, { runs: 6, seed: 3 }).sensitivity).toBeUndefined();
    expect(simulate(inputs, { deterministic: true, sensitivity: true }).sensitivity!.runs).toBe(1);
  });

  it(`caps the sensitivity runs at ${SENSITIVITY_RUNS}`, () => {
    const short = makeInputs({ earners: [earner({ grossSalaryCents: 6_000_000, age: 40, retirementAge: 41 })], debts: [loan()] });
    expect(simulate(short, { runs: SENSITIVITY_RUNS + 50, sensitivity: true }).sensitivity!.runs).toBe(SENSITIVITY_RUNS);
  });

  const variantOf = (inputs: ReturnType<typeof risky>, id: string) => sensitivityVariants(inputs, timeline(inputs)).find((v) => v.id === id);

  it('forces the bonus to 0×, 1× and the top rating times the top company factor every year, and skips them without a bonus', () => {
    const inputs = risky();
    const tl = timeline(inputs);
    const drawn = drawPaths(inputs, tl, mulberry32(1));
    const forced = (id: string) => variantOf(inputs, id)!.draws!(drawn).bonusMultiplierBps[0]!;
    expect(forced('bonus0').every((x) => x === 0)).toBe(true);
    expect(forced('bonus1').every((x) => x === 10_000)).toBe(true);
    // 1.3 × 1.2
    expect(forced('bonusMax').every((x) => x === 15_600)).toBe(true);
    expect(variantOf(inputs, 'bonusMax')!.label).toBe('Bonus at 1.56× every year');
    // Nothing else about the run changes.
    expect(variantOf(inputs, 'bonus0')!.draws!(drawn).marketReturns).toEqual(drawn.marketReturns);

    // At 0× it's the same as having no bonus at all.
    const results = simulate(inputs, { runs: 3, seed: 2, sensitivity: true });
    expect(variant(results, 'bonus0')!.strategies.map(({ id, metrics, overallScore }) => ({ id, metrics, overallScore }))).toEqual(
      metricsOf(simulate(risky({ bonusTargetCents: 0 }), { runs: 3, seed: 2 })),
    );

    expect(variantOf(risky({ bonusTargetCents: 0 }), 'bonus0')).toBeUndefined();
  });

  it('moves only the mean return: the same run keeps its job losses, bonuses and income', () => {
    const inputs = risky();
    const tl = timeline(inputs);
    const base = drawPaths(inputs, tl, mulberry32(5));
    const high = drawPaths(variantOf(inputs, 'returnsHigh')!.inputs, tl, mulberry32(5));
    expect(high.outOfWork).toEqual(base.outOfWork);
    expect(high.bonusMultiplierBps).toEqual(base.bonusMultiplierBps);
    // Month by month the spread moves a little too, but over the horizon it grows faster.
    const growth = (returns: number[]) => returns.reduce((g, r) => g * (1 + r), 1);
    expect(growth(high.marketReturns)).toBeGreaterThan(growth(base.marketReturns));
    const income = (i: typeof inputs, d: typeof base) => runPath(i, 'avalanche', d).months.map((m) => m.grossPayCents + m.bonusGrossCents);
    expect(income(variantOf(inputs, 'returnsHigh')!.inputs, high)).toEqual(income(inputs, base));
  });

  it('puts the highest-paid earner out of work from the first month, or switches random job losses off', () => {
    const inputs = makeInputs({
      earners: [
        earner({ userId: 'u_low', name: 'Sam', grossSalaryCents: 4_000_000, jobLossProbabilityBps: 3000, jobLossMonths: 3 }),
        earner({
          userId: 'u_high',
          name: 'Alex',
          grossSalaryCents: 9_000_000,
          jobLossProbabilityBps: 3000,
          jobLossMonths: 4,
          jobEnd: { month: '2028-06', extensionChanceBps: 0 },
        }),
      ],
    });
    const tl = timeline(inputs);
    const drawn = drawPaths(inputs, tl, mulberry32(9));
    const on = variantOf(inputs, 'jobLossOn')!;
    expect(on.label).toBe('Alex out of work for 4 months from Jan 2027');
    const forced = on.draws!(drawn).outOfWork;
    expect(forced[1]!.slice(0, 4)).toEqual([true, true, true, true]);
    // On top of the random draws; the other earner is untouched.
    drawn.outOfWork[1]!.forEach((out, m) => out && expect(forced[1]![m]).toBe(true));
    expect(forced[0]).toEqual(drawn.outOfWork[0]);

    const off = variantOf(inputs, 'jobLossOff')!;
    expect(off.inputs.earners.map((e) => e.jobLossProbabilityBps)).toEqual([0, 0]);
    // A known contract end still happens.
    const quiet = drawPaths(off.inputs, tl, mulberry32(9));
    expect(quiet.outOfWork[0]!.some(Boolean)).toBe(false);
    expect(quiet.outOfWork[1]!.some(Boolean)).toBe(true);
  });

  /** Planned car loans in these months; the horizon runs Jan 2027 – Dec 2029. */
  const plans = (months: string[]) =>
    makeInputs({
      earners: [earner({ age: 40, retirementAge: 43 })],
      credit: {
        scores: [{ userId: null, model: 'FICO 8', score: 700 }],
        rateTable: [{ loanType: 'auto', band: 'good', aprBps: 700 }],
        plannedBorrowing: months.map((month) => ({ type: 'auto' as const, amountCents: 2_000_000, month, termMonths: 48 })),
      },
    });

  it('moves planned borrowing a year earlier and later within the horizon, and skips it without any', () => {
    // A loan in 2031 is beyond the horizon and stays put.
    const inputs = plans(['2027-06', '2028-03', '2031-01']);
    const moved = (id: string) => variantOf(inputs, id)!.inputs.credit.plannedBorrowing.map((p) => p.month);
    expect(moved('borrowEarlier')).toEqual(['2027-01', '2027-03', '2031-01']);
    expect(moved('borrowLater')).toEqual(['2028-06', '2029-03', '2031-01']);
    expect(variantOf(plans([]), 'borrowEarlier')).toBeUndefined();
    expect(variantOf(plans(['2031-01']), 'borrowEarlier')).toBeUndefined();
  });

  it('labels moved borrowing with the months it really moved, and skips a run that would move nothing', () => {
    const run = (months: string[], id: string) => {
      const v = variantOf(plans(months), id);
      return v && { label: v.label, months: v.inputs.credit.plannedBorrowing.map((p) => p.month) };
    };
    // Room for the whole year both ways.
    expect(run(['2028-06'], 'borrowEarlier')).toEqual({ label: 'Planned borrowing 12 months earlier', months: ['2027-06'] });
    expect(run(['2028-06'], 'borrowLater')).toEqual({ label: 'Planned borrowing 12 months later', months: ['2029-06'] });
    // Near the start: the 5th month moves 4, the 2nd moves 1, the first can't move.
    expect(run(['2027-05'], 'borrowEarlier')).toEqual({ label: 'Planned borrowing 4 months earlier', months: ['2027-01'] });
    expect(run(['2027-02'], 'borrowEarlier')).toEqual({ label: 'Planned borrowing 1 month earlier', months: ['2027-01'] });
    expect(run(['2027-01'], 'borrowEarlier')).toBeUndefined();
    expect(run(['2027-01'], 'borrowLater')!.label).toBe('Planned borrowing 12 months later');
    // Near the end: June 2029 moves 6, the last month can't move.
    expect(run(['2029-06'], 'borrowLater')).toEqual({ label: 'Planned borrowing 6 months later', months: ['2029-12'] });
    expect(run(['2029-12'], 'borrowLater')).toBeUndefined();
    expect(run(['2029-12'], 'borrowEarlier')!.label).toBe('Planned borrowing 12 months earlier');
  });

  it('gives the range when planned loans move by different amounts', () => {
    const label = (months: string[], id: string) => variantOf(plans(months), id)?.label;
    expect(label(['2028-03', '2027-06'], 'borrowEarlier')).toBe('Planned borrowing 5 to 12 months earlier');
    expect(label(['2028-03', '2029-06'], 'borrowLater')).toBe('Planned borrowing 6 to 12 months later');
    // One loan that can't move doesn't hide the other's move.
    expect(label(['2027-01', '2027-05'], 'borrowEarlier')).toBe('Planned borrowing 0 to 4 months earlier');
    // Several moving alike, and a loan beyond the horizon, which isn't simulated, leave one figure.
    expect(label(['2027-05', '2027-05', '2031-01'], 'borrowEarlier')).toBe('Planned borrowing 4 months earlier');
    expect(label(['2027-01', '2027-01', '2031-01'], 'borrowEarlier')).toBeUndefined();
  });

  it('keeps median total debt over time for each bonus outcome, for the bonus charts', () => {
    const results = simulate(risky(), { runs: 3, seed: 4, sensitivity: true });
    for (const v of results.sensitivity!.variants) {
      for (const s of v.strategies) {
        if (v.group === 'bonus') expect(s.totalDebt).toHaveLength(results.months.length);
        else expect(s.totalDebt).toBeUndefined();
      }
    }
    expect(results.sensitivity!.variants.map((v) => v.id)).toEqual(['bonus0', 'bonus1', 'bonusMax', 'returnsLow', 'returnsHigh', 'jobLossOn', 'jobLossOff']);
  });

  it('takes the top bonus multiplier from the outcomes entered, even when every one is under 1×', () => {
    const inputs = risky({
      bonusRatings: [{ label: 'Low', probabilityBps: 10_000, multiplierBps: 8000 }],
      companyFactors: [{ label: 'Strong', probabilityBps: 10_000, multiplierBps: 12_000 }],
    });
    expect(variantOf(inputs, 'bonusMax')!.label).toBe('Bonus at 0.96× every year');
  });

  it('leaves out the lower-returns variant when 2 points lower would reach −100%', () => {
    const inputs = risky();
    inputs.simulation.returnMeanBps = -9900;
    expect(variantOf(inputs, 'returnsLow')).toBeUndefined();
    expect(variantOf(inputs, 'returnsHigh')).toBeDefined();
  });
});
