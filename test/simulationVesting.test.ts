import { describe, expect, it } from 'vitest';
import { runPath, timeline } from '../src/simulation/engine.js';
import { deterministicDraws, type Draws, drawPaths, mulberry32 } from '../src/simulation/random.js';
import type { SimulationInputs } from '../src/simulation/resolve.js';
import { vestedBps } from '../src/simulation/vesting.js';
import { earner, type EarnerInput, makeInputs } from './simulationFixtures.js';

describe('vesting schedules', () => {
  it('vests nothing under a cliff until the full years of service, then everything', () => {
    expect([0, 11, 12, 35, 36, 120].map((months) => vestedBps('cliff', 3, months))).toEqual([0, 0, 0, 0, 10_000, 10_000]);
  });

  it('vests an equal share for each full year of service under a graded schedule', () => {
    expect([0, 11, 12, 23, 24, 48, 60, 61].map((months) => vestedBps('graded', 5, months))).toEqual([
      0, 0, 2000, 2000, 4000, 8000, 10_000, 10_000,
    ]);
    // Shares are rounded down to the basis point.
    expect(vestedBps('graded', 3, 12)).toBe(3333);
  });

  it('vests at once with no vesting period, and counts no service before the job starts', () => {
    expect(vestedBps('cliff', 0, 0)).toBe(10_000);
    expect(vestedBps('graded', 0, -5)).toBe(10_000);
    expect(vestedBps('graded', 2, -5)).toBe(0);
  });
});

/**
 * $10,000 of pay a month, 6% deferred and matched at 50%: $300 of match a month. The first simulated
 * month is January 2027, so a January 2025 hire starts with two years of service.
 */
const matched = (over: Partial<EarnerInput> = {}) =>
  earner({ contributionBps: 600, matchBps: 5000, matchCapBps: 600, vestingYears: 3, vestingSchedule: 'cliff', hireMonth: '2025-01', ...over });
const MATCH = 30_000;
const DEFERRAL = 60_000;

/** Deterministic draws with the first earner out of work in the given months. */
const outIn = (inputs: SimulationInputs, months: number[]): Draws => {
  const draws = deterministicDraws(inputs, timeline(inputs));
  for (const m of months) draws.outOfWork[0]![m] = true;
  return draws;
};

describe('unvested match over time', () => {
  it('holds match back under a cliff until the anniversary, then counts all of it as vested', () => {
    const months = runPath(makeInputs({ earners: [matched()] }), 'minimums-only').months;
    expect(months.every((m) => m.matchCents === MATCH)).toBe(true);
    expect(months.slice(0, 13).map((m) => m.unvestedMatchCents)).toEqual([...Array.from({ length: 12 }, (_, i) => (i + 1) * MATCH), 0]);
    // Unvested match is still in the account: the balance counts it.
    expect(months[11]!.traditionalCents).toBe(12 * (DEFERRAL + MATCH));
    // Once vested, new match vests as it's paid.
    expect(months.slice(12).every((m) => m.unvestedMatchCents === 0)).toBe(true);
  });

  it('vests a share each full year under a graded schedule', () => {
    // Hired July 2025: 25% vested in January 2027, 50% from July 2027, 75% from July 2028, all from July 2029.
    const months = runPath(makeInputs({ earners: [matched({ vestingYears: 4, vestingSchedule: 'graded', hireMonth: '2025-07' })] }), 'minimums-only').months;
    expect(months[0]!.unvestedMatchCents).toBe(22_500);
    expect(months[5]!.unvestedMatchCents).toBe(135_000);
    expect(months[6]!.unvestedMatchCents).toBe(105_000);
    expect(months[17]!.unvestedMatchCents).toBe(270_000);
    expect(months[18]!.unvestedMatchCents).toBe(142_500);
    expect(months[29]!.unvestedMatchCents).toBe(225_000);
    expect(months[30]!.unvestedMatchCents).toBe(0);
  });

  it('grows unvested match with the market, as part of the account', () => {
    const months = runPath(makeInputs({ earners: [matched()], simulation: { returnMeanBps: 1200 } }), 'minimums-only').months;
    expect(months[1]!.unvestedMatchCents).toBeGreaterThan(2 * MATCH);
    // Match is a third of what goes in, so a third of the balance, give or take rounding.
    const m = months[11]!;
    expect(Math.abs(3 * m.unvestedMatchCents - m.traditionalCents)).toBeLessThanOrEqual(36);
  });

  it('treats match as vested at once with no vesting period, or a hire month long enough ago', () => {
    for (const over of [{ vestingYears: 0 }, { hireMonth: '2020-01' }, { hireMonth: null }]) {
      const months = runPath(makeInputs({ earners: [matched(over)] }), 'minimums-only').months;
      expect(months.every((m) => m.unvestedMatchCents === 0)).toBe(true);
    }
  });

  it('counts service from a hire month after the start', () => {
    // Starts in March 2027 with a one-year cliff: unvested until March 2028.
    const months = runPath(makeInputs({ earners: [matched({ vestingYears: 1, hireMonth: '2027-03' })] }), 'minimums-only').months;
    expect(months[13]!.unvestedMatchCents).toBe(14 * MATCH);
    expect(months[14]!.unvestedMatchCents).toBe(0);
  });

  it('applies the schedule to match in other workplace plans too', () => {
    const plan = { label: 'Old 401(k)', kind: 'shared_limit' as const, contributionBps: 200, traditionalShareBps: 10_000, matchBps: 10_000, matchCapBps: 200 };
    const months = runPath(makeInputs({ earners: [matched({ additionalPlans: [plan] })] }), 'minimums-only').months;
    // $300 from the main plan plus 100% of 2% of pay.
    expect(months[0]!).toMatchObject({ matchCents: MATCH + 20_000, unvestedMatchCents: MATCH + 20_000 });
  });

  it('tracks match the match step adds by raising deferrals', () => {
    const inputs = makeInputs({ earners: [matched({ contributionBps: 0 })] });
    const m = runPath(inputs, 'match-first').months[0]!;
    expect(m.matchCents).toBe(MATCH);
    expect(m.unvestedMatchCents).toBe(MATCH);
  });
});

describe('unvested match on leaving a job', () => {
  it('forfeits unvested match on a job loss, and starts service over at the next job', () => {
    const inputs = makeInputs({ earners: [matched()] });
    const months = runPath(inputs, 'minimums-only', outIn(inputs, [5, 6, 7])).months;
    expect(months[4]).toMatchObject({ unvestedMatchCents: 5 * MATCH, traditionalCents: 5 * (DEFERRAL + MATCH) });
    // Out from June 2027: the five months of match go; the deferrals stay.
    expect(months[5]).toMatchObject({ unvestedMatchCents: 0, traditionalCents: 5 * DEFERRAL });
    // Back in September 2027 at a new job: three years from then, not from 2025.
    expect(months[8]!.unvestedMatchCents).toBe(MATCH);
    expect(months[12]!.unvestedMatchCents).toBe(5 * MATCH);
    expect(months[34]!.unvestedMatchCents).toBe(27 * MATCH);
  });

  it('keeps the vested share of graded match on a job loss', () => {
    // 25% vested: of $900 of match, $675 goes.
    const inputs = makeInputs({ earners: [matched({ vestingYears: 4, vestingSchedule: 'graded', hireMonth: '2025-07' })] });
    const months = runPath(inputs, 'minimums-only', outIn(inputs, [3])).months;
    expect(months[3]).toMatchObject({ unvestedMatchCents: 0, traditionalCents: 3 * (DEFERRAL + MATCH) - 67_500 });
  });

  it('forfeits unvested match when a contract ends', () => {
    const inputs = makeInputs({ earners: [matched({ jobEnd: { month: '2027-03', extensionChanceBps: 0 }, jobLossMonths: 2 })] });
    const months = runPath(inputs, 'minimums-only').months;
    expect(months[3]).toMatchObject({ unvestedMatchCents: 0, traditionalCents: 3 * DEFERRAL });
  });

  it('forfeits unvested match when a contract ends with no time out of work, and starts service over at the next job', () => {
    const contract = (extensionChanceBps: number) =>
      runPath(makeInputs({ earners: [matched({ jobEnd: { month: '2027-03', extensionChanceBps }, jobLossMonths: 0 })] }), 'minimums-only').months;
    const months = contract(0);
    // No gap in pay: April 2027 is the first month at the next job.
    expect(months[3]).toMatchObject({ grossPayCents: 1_000_000, unvestedMatchCents: MATCH, traditionalCents: 4 * DEFERRAL + MATCH });
    expect(months[12]!.unvestedMatchCents).toBe(10 * MATCH);
    // Extended: the same job, vested on its anniversary in January 2028.
    expect(contract(6000)[12]!.unvestedMatchCents).toBe(0);
  });

  it('marks the month a job ends in random draws, even with no time out of work after it', () => {
    const inputs = makeInputs({
      earners: [matched({ jobLossProbabilityBps: 10_000, jobLossMonths: 0 }), matched({ jobEnd: { month: '2027-03', extensionChanceBps: 0 }, jobLossMonths: 0 })],
    });
    const draws = drawPaths(inputs, timeline(inputs), mulberry32(7));
    expect(draws.outOfWork.flat().some(Boolean)).toBe(false);
    // A job loss every year at a 100% chance.
    expect(draws.jobEnded[0]!.filter(Boolean)).toHaveLength(3);
    expect(draws.jobEnded[1]!.flatMap((ended, m) => (ended ? [m] : []))).toEqual([3]);
  });

  it('settles vesting for whoever retires as the simulation ends, without another month', () => {
    // One earner, so the simulation ends the month before they retire in January 2030.
    const run = (age: number) =>
      runPath(makeInputs({ earners: [matched({ age, retirementAge: age + 3, vestingYears: 5, hireMonth: '2026-01' })] }), 'minimums-only').months;
    const early = run(61);
    expect(early).toHaveLength(36);
    expect(early.at(-1)).toMatchObject({ unvestedMatchCents: 0, traditionalCents: 36 * DEFERRAL });
    expect(run(62).at(-1)).toMatchObject({ unvestedMatchCents: 0, traditionalCents: 36 * (DEFERRAL + MATCH) });
    // Earlier months still show it unvested.
    expect(early.at(-2)!.unvestedMatchCents).toBe(35 * MATCH);
  });

  it('vests everything on retiring at 65 or later, and forfeits unvested match on retiring earlier', () => {
    // A second earner keeps the simulation going past the first one's retirement in January 2030.
    const later = earner({ userId: 'u_sam', name: 'Sam', age: 40, retirementAge: 44 });
    const run = (age: number) =>
      runPath(makeInputs({ earners: [matched({ age, retirementAge: age + 3, vestingYears: 5, hireMonth: '2026-01' }), later] }), 'minimums-only')
        .months;
    for (const [age, kept] of [[62, true], [61, false]] as const) {
      const months = run(age);
      const before = months[35]!;
      expect(before.unvestedMatchCents).toBe(36 * MATCH);
      const after = months[36]!;
      expect(after.unvestedMatchCents).toBe(0);
      expect(after.traditionalCents - before.traditionalCents).toBe(kept ? 0 : -36 * MATCH);
    }
  });
});

describe('unvested match is not the household’s to spend', () => {
  it('leaves unvested match in the account when 401(k) loans and withdrawals cover a shortfall', () => {
    const inputs = makeInputs({ earners: [matched({ planOffersLoans: true })], spending: { essentialMonthlyCents: 1_200_000 } });
    const months = runPath(inputs, 'minimums-only').months.slice(0, 12);
    expect(months.some((m) => m.events.tapped401k)).toBe(true);
    for (const m of months) expect(m.traditionalCents - m.retirementLoanCents).toBeGreaterThanOrEqual(m.unvestedMatchCents);
    // A 401(k) loan is at most half the vested balance: $300 of the first month's $600 of deferrals.
    expect(months[0]!.retirementLoanCents).toBe(DEFERRAL / 2);
  });
});
