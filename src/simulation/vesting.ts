import type { VESTING_SCHEDULES } from './form.js';

/**
 * Employer-match vesting. Plans vest by years of service, and the vested share applies to all the
 * match from that job (and its earnings), whenever it was paid in.
 */

export type VestingSchedule = (typeof VESTING_SCHEDULES)[number];

/**
 * A plan must fully vest a participant at its normal retirement age, at most 65 (IRC 411(a)), so
 * retiring at 65 or later keeps all the match.
 */
export const NORMAL_RETIREMENT_AGE = 65;

/**
 * The share of match vested after `serviceMonths` at the job, in basis points. Cliff: nothing until
 * `years` full years, then all of it. Graded: an equal share for each full year, rounded down,
 * until all of it at `years`. No vesting period means it vests at once.
 */
export function vestedBps(schedule: VestingSchedule, years: number, serviceMonths: number): number {
  if (years <= 0) return 10_000;
  const done = Math.max(0, Math.floor(serviceMonths / 12));
  if (done >= years) return 10_000;
  return schedule === 'cliff' ? 0 : Math.floor((done * 10_000) / years);
}
