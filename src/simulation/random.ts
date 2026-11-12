import type { Timeline } from './engine.js';
import type { SimulationInputs } from './resolve.js';

/**
 * Random paths for the Monte Carlo runs (spec section 3, "draw random paths up front"), and the
 * deterministic path used to check the engine against hand-worked numbers.
 */

/**
 * One Monte Carlo path: everything random, drawn up front so every strategy in a run sees the same
 * world (spec section 3). Deterministic mode uses `deterministicDraws`.
 */
export interface Draws {
  /** Each month's return on invested money, after fees, as a fraction. */
  marketReturns: number[];
  /** [earner][month]: out of work (a job loss, or a contract that ended). */
  outOfWork: boolean[][];
  /**
   * [earner][month]: the job held before this month ended (a job loss, or a contract that wasn't
   * extended), whether or not time out of work follows. Unvested match goes with it.
   */
  jobEnded: boolean[][];
  /** [earner][calendar year − start year]: bonus multiplier in bps (rating × company factor). */
  bonusMultiplierBps: number[][];
}

/**
 * The deterministic world: expected returns every month, the target bonus every year, and no job
 * loss beyond a contract that is more likely than not to end on schedule.
 */
export function deterministicDraws(inputs: SimulationInputs, tl: Timeline): Draws {
  const { returnMeanBps, feesBps } = inputs.simulation;
  // Fees come off the balance, as on random paths: (1 + mean) × (1 − fees) a year.
  const monthly = ((1 + returnMeanBps / 10_000) * (1 - feesBps / 10_000)) ** (1 / 12) - 1;
  const years = tl.calendar(tl.months - 1).year - tl.startYear + 1;
  const outOfWork = inputs.earners.map(() => Array<boolean>(tl.months).fill(false));
  const jobEnded = inputs.earners.map(() => Array<boolean>(tl.months).fill(false));
  inputs.earners.forEach((e, i) => {
    if (e.jobEnd && e.jobEnd.extensionChanceBps < 5000) endContract(outOfWork[i]!, jobEnded[i]!, tl.monthIndexOf(e.jobEnd.month), e.jobLossMonths);
  });
  return {
    marketReturns: Array<number>(tl.months).fill(monthly),
    outOfWork,
    jobEnded,
    bonusMultiplierBps: inputs.earners.map(() => Array<number>(years).fill(10_000)),
  };
}

/** Ends a contract after its last paid month: the job ends then, and the months out of work after it. */
function endContract(out: boolean[], ended: boolean[], lastPaidMonth: number, monthsOut: number) {
  if (lastPaidMonth + 1 >= 0 && lastPaidMonth + 1 < ended.length) ended[lastPaidMonth + 1] = true;
  for (let m = Math.max(0, lastPaidMonth + 1); m <= lastPaidMonth + monthsOut && m < out.length; m++) out[m] = true;
}

// ─── Random numbers ───────────────────────────────────────────────────────────

/** A uniform random number in [0, 1). */
export type Rng = () => number;

/** Mulberry32: small, fast and seedable, so a run can be reproduced from its seed. */
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A standard normal draw (Box–Muller). */
export function normal(rng: Rng): number {
  let u = 0;
  while (u === 0) u = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

/** The standard normal CDF (Abramowitz & Stegun 7.1.26; error under 1.5e-7). */
export function normCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** Correlations between market, layoff and bonus draws (spec 1G: bad outcomes tend to arrive together). */
export interface Correlations {
  marketLayoffBps: number;
  marketBonusBps: number;
  layoffBonusBps: number;
}

/**
 * Turns three independent normals into (market, layoff, bonus) normals with the given
 * correlations (a Cholesky factor). A combination no real world could have is softened to the
 * nearest one that works, keeping each draw's variance at 1.
 */
function correlate(zMarket: number, e1: number, e2: number, c: Correlations): [number, number, number] {
  const ml = c.marketLayoffBps / 10_000;
  const mb = c.marketBonusBps / 10_000;
  const lb = c.layoffBonusBps / 10_000;
  const l22 = Math.sqrt(Math.max(0, 1 - ml * ml));
  const l32 = l22 > 0 ? (lb - ml * mb) / l22 : 0;
  const l33 = Math.sqrt(Math.max(0, 1 - mb * mb - l32 * l32));
  const scale = Math.sqrt(mb * mb + l32 * l32 + l33 * l33) || 1;
  return [zMarket, ml * zMarket + l22 * e1, (mb * zMarket + l32 * e1 + l33 * e2) / scale];
}

/** One correlated (market, layoff, bonus) draw. */
export function correlatedNormals(rng: Rng, c: Correlations): [number, number, number] {
  return correlate(normal(rng), normal(rng), normal(rng), c);
}

/** The multiplier of the outcome a uniform draw lands on; low draws land on the worst outcomes. */
function pickOutcome(outcomes: Array<{ probabilityBps: number; multiplierBps: number }>, u: number): number {
  const sorted = [...outcomes].sort((a, b) => a.multiplierBps - b.multiplierBps);
  let cumulative = 0;
  for (const o of sorted) {
    cumulative += o.probabilityBps / 10_000;
    if (u < cumulative) return o.multiplierBps;
  }
  return sorted.at(-1)?.multiplierBps ?? 10_000;
}

/**
 * Draws one Monte Carlo path. Each calendar year gets one correlated (market, layoff, bonus) draw
 * per earner, sharing the market part:
 *  - Market: lognormal yearly returns with the set mean and volatility, spread over the year's
 *    months as a Brownian bridge (each month is still a standard normal), less fees.
 *  - Job loss: a low layoff draw, at the yearly chance, starts a spell of `jobLossMonths` in a
 *    random month of that year. A contract ends unless its extension draw comes up.
 *  - Bonus: a rating drawn at its chances, times a company factor driven by the bonus draw.
 * The number of draws never depends on outcomes, so a seed always gives the same path.
 */
export function drawPaths(inputs: SimulationInputs, tl: Timeline, rng: Rng): Draws {
  const sim = inputs.simulation;
  const mean = sim.returnMeanBps / 10_000;
  const sd = sim.returnSdBps / 10_000;
  const variance = Math.log(1 + (sd / (1 + mean)) ** 2);
  const muMonth = (Math.log(1 + mean) - variance / 2) / 12;
  const sigmaMonth = Math.sqrt(variance / 12);
  const feeFactor = (1 - sim.feesBps / 10_000) ** (1 / 12);
  const correlations = {
    marketLayoffBps: sim.correlationMarketLayoffBps,
    marketBonusBps: sim.correlationMarketBonusBps,
    layoffBonusBps: sim.correlationLayoffBonusBps,
  };
  const years = tl.calendar(tl.months - 1).year - tl.startYear + 1;

  const marketReturns = Array<number>(tl.months).fill(0);
  const outOfWork = inputs.earners.map(() => Array<boolean>(tl.months).fill(false));
  const jobEnded = inputs.earners.map(() => Array<boolean>(tl.months).fill(false));
  const bonusMultiplierBps = inputs.earners.map(() => Array<number>(years).fill(10_000));

  inputs.earners.forEach((e, i) => {
    const extended = rng() * 10_000 < (e.jobEnd?.extensionChanceBps ?? 0);
    if (e.jobEnd && !extended) endContract(outOfWork[i]!, jobEnded[i]!, tl.monthIndexOf(e.jobEnd.month), e.jobLossMonths);
  });

  for (let y = 0; y < years; y++) {
    const first = Math.max(0, tl.monthIndexOf(`${tl.startYear + y}-01`));
    const last = Math.min(tl.months - 1, tl.monthIndexOf(`${tl.startYear + y}-12`));
    const k = last - first + 1;
    const zMarket = normal(rng);
    const u = Array.from({ length: k }, () => normal(rng));
    const uMean = u.reduce((s, x) => s + x, 0) / k;
    for (let j = 0; j < k; j++) {
      const z = zMarket / Math.sqrt(k) + u[j]! - uMean;
      marketReturns[first + j] = Math.exp(muMonth + sigmaMonth * z) * feeFactor - 1;
    }

    inputs.earners.forEach((e, i) => {
      const [, zLayoff, zBonus] = correlate(zMarket, normal(rng), normal(rng), correlations);
      const chance = 1 - (1 - e.jobLossProbabilityBps / 10_000) ** (k / 12);
      const start = first + Math.floor(rng() * k);
      if (normCdf(zLayoff) < chance) {
        jobEnded[i]![start] = true;
        for (let m = start; m < start + e.jobLossMonths && m < tl.months; m++) outOfWork[i]![m] = true;
      }
      const rating = pickOutcome(e.bonusRatings, rng());
      const factor = pickOutcome(e.companyFactors, normCdf(zBonus));
      bonusMultiplierBps[i]![y] = Math.round((rating * factor) / 10_000);
    });
  }
  return { marketReturns, outOfWork, jobEnded, bonusMultiplierBps };
}
