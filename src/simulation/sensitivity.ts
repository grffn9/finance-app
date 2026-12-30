import type { Timeline } from './engine.js';
import type { Draws } from './random.js';
import type { SimulationInputs } from './resolve.js';

/**
 * Sensitivity runs (spec section 4): the scorecard again with one input changed at a time. Every
 * variant uses the base run's seed, so its runs see the same world apart from that one change, and
 * is compared with the base over the same runs.
 */

/** Each variant runs this many Monte Carlo runs at most (fewer when the simulation itself has fewer). */
export const SENSITIVITY_RUNS = 200;
/** Returns are moved this far either side of the mean. */
export const RETURN_SHIFT_BPS = 200;
/** Planned borrowing is moved this many months earlier and later, or as far as the horizon allows. */
export const BORROWING_SHIFT_MONTHS = 12;

export const VARIANT_GROUPS = ['bonus', 'returns', 'jobLoss', 'borrowing'] as const;
export type VariantGroup = (typeof VARIANT_GROUPS)[number];

export interface Variant {
  id: string;
  group: VariantGroup;
  label: string;
  /** The inputs this variant runs on. */
  inputs: SimulationInputs;
  /** What this variant changes in each run's draws, after they're drawn from `inputs`. */
  draws?: (draws: Draws) => Draws;
}

/** "7%", "7.5%". */
const percent = (bps: number) => `${Math.round(bps) / 100}%`;
/** "1×", "1.56×". */
const times = (bps: number) => `${Math.round(bps / 100) / 100}×`;

/** Every year's bonus multiplier for each earner, forced to `multiplierBps(earner index)`. */
const forceBonus = (multiplierBps: (earner: number) => number) => (draws: Draws): Draws => ({
  ...draws,
  bonusMultiplierBps: draws.bonusMultiplierBps.map((years, i) => years.map(() => multiplierBps(i))),
});

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2027-01" → "Jan 2027". */
const monthName = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

/** Bonus at 0×, 1× and the top multiplier (the best rating times the best company factor), when anyone has a bonus. */
function bonusVariants(inputs: SimulationInputs): Variant[] {
  const hasBonus = inputs.earners.map((e) => (e.bonusTargetCents ?? 0) > 0 && e.bonusMonths.length > 0);
  if (!hasBonus.some(Boolean)) return [];
  // The best outcome entered, even if it's under target; the target only when none are entered.
  const top = (rows: Array<{ multiplierBps: number }>) => (rows.length ? Math.max(...rows.map((r) => r.multiplierBps)) : 10_000);
  const tops = inputs.earners.map((e) => Math.round((top(e.bonusRatings) * top(e.companyFactors)) / 10_000));
  const withBonus = tops.filter((_, i) => hasBonus[i]);
  const same = withBonus.every((t) => t === withBonus[0]);
  return [
    { id: 'bonus0', group: 'bonus', label: 'No bonus (0×)', inputs, draws: forceBonus(() => 0) },
    { id: 'bonus1', group: 'bonus', label: 'Bonus at target (1×) every year', inputs, draws: forceBonus(() => 10_000) },
    {
      id: 'bonusMax',
      group: 'bonus',
      label: same ? `Bonus at ${times(withBonus[0]!)} every year` : 'Bonus at each earner’s top multiplier every year',
      inputs,
      draws: forceBonus((i) => tops[i]!),
    },
  ];
}

/**
 * Job loss forced on: the highest-paid earner is out of work from the first month for their usual
 * spell, on top of the random draws. Forced off: no random job losses (a known contract end, which
 * isn't random, still happens). Off is skipped when nobody has a chance of losing their job.
 */
function jobLossVariants(inputs: SimulationInputs, tl: Timeline): Variant[] {
  if (!inputs.earners.length) return [];
  const salaries = inputs.earners.map((e) => e.grossSalaryCents ?? 0);
  const who = salaries.indexOf(Math.max(...salaries));
  const earner = inputs.earners[who]!;
  const spell = Math.max(1, earner.jobLossMonths);
  const variants: Variant[] = [
    {
      id: 'jobLossOn',
      group: 'jobLoss',
      label: `${earner.name} out of work for ${spell} month${spell === 1 ? '' : 's'} from ${monthName(tl.labels[0]!)}`,
      inputs,
      draws: (draws) => ({
        ...draws,
        outOfWork: draws.outOfWork.map((months, i) => (i === who ? months.map((out, m) => out || m < spell) : months)),
      }),
    },
  ];
  if (inputs.earners.some((e) => e.jobLossProbabilityBps > 0)) {
    variants.push({
      id: 'jobLossOff',
      group: 'jobLoss',
      label: 'No job losses (a known contract end still happens)',
      inputs: { ...inputs, earners: inputs.earners.map((e) => ({ ...e, jobLossProbabilityBps: 0 })) },
    });
  }
  return variants;
}

/** [4, 4] → "4 months", [1] → "1 month", [5, 12] → "5 to 12 months". */
function monthsMoved(moves: number[]): string {
  const least = Math.min(...moves);
  const most = Math.max(...moves);
  return `${least === most ? '' : `${least} to `}${most} month${most === 1 ? '' : 's'}`;
}

/**
 * Planned loans within the horizon moved a year earlier and later, kept inside it. Loans beyond it
 * stay put. The label gives how far they really moved (a range when that differs between loans), and
 * a variant that would move none of them is skipped.
 */
function borrowingVariants(inputs: SimulationInputs, tl: Timeline): Variant[] {
  const last = tl.months - 1;
  const inHorizon = (m: number) => m >= 0 && m <= last;
  const variant = (id: string, by: number, direction: string): Variant[] => {
    const moves: number[] = [];
    const plannedBorrowing = inputs.credit.plannedBorrowing.map((p) => {
      const from = tl.monthIndexOf(p.month);
      if (!inHorizon(from)) return p;
      const to = Math.min(last, Math.max(0, from + by));
      moves.push(Math.abs(to - from));
      return { ...p, month: tl.labels[to]! };
    });
    if (!moves.some((n) => n > 0)) return [];
    const label = `Planned borrowing ${monthsMoved(moves)} ${direction}`;
    return [{ id, group: 'borrowing', label, inputs: { ...inputs, credit: { ...inputs.credit, plannedBorrowing } } }];
  };
  return [
    ...variant('borrowEarlier', -BORROWING_SHIFT_MONTHS, 'earlier'),
    ...variant('borrowLater', BORROWING_SHIFT_MONTHS, 'later'),
  ];
}

/** The variants that apply to this household, in display order. */
export function sensitivityVariants(inputs: SimulationInputs, tl: Timeline): Variant[] {
  const withMean = (bps: number): SimulationInputs => ({ ...inputs, simulation: { ...inputs.simulation, returnMeanBps: bps } });
  const mean = inputs.simulation.returnMeanBps;
  // The return model takes the log of 1 + the mean, so a mean at or under -100% can't be drawn.
  const lowAndHigh: Variant[] = [
    {
      id: 'returnsLow',
      group: 'returns',
      label: `Returns at ${percent(mean - RETURN_SHIFT_BPS)} (${RETURN_SHIFT_BPS / 100} points lower)`,
      inputs: withMean(mean - RETURN_SHIFT_BPS),
    },
    {
      id: 'returnsHigh',
      group: 'returns',
      label: `Returns at ${percent(mean + RETURN_SHIFT_BPS)} (${RETURN_SHIFT_BPS / 100} points higher)`,
      inputs: withMean(mean + RETURN_SHIFT_BPS),
    },
  ];
  const returnVariants = lowAndHigh.filter((v) => v.inputs.simulation.returnMeanBps > -10_000);
  return [
    ...bonusVariants(inputs),
    ...returnVariants,
    ...jobLossVariants(inputs, tl),
    ...borrowingVariants(inputs, tl),
  ];
}
