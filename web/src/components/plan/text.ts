import { isoDayToUtcDate, localIsoDay } from '../../../../src/domain/spending';
import type { BonusAllocation, PlanFundKind, PlanPayFrequency, PlanStrategyId } from '../../types';

const thisYear = (iso: string) => iso.slice(0, 4) === localIsoDay().slice(0, 4);

/** "Dec 26", with the year when it isn't this one. */
export const dayText = (iso: string) =>
  isoDayToUtcDate(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(thisYear(iso) ? {} : { year: 'numeric' }), timeZone: 'UTC' });

/** "Saturday, Dec 26". */
export const weekdayText = (iso: string) => `${isoDayToUtcDate(iso).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })}, ${dayText(iso)}`;

/** "Aug 2031", for a YYYY-MM month. */
export const monthText = (month: string) =>
  isoDayToUtcDate(`${month.slice(0, 7)}-01`).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });

/** The amount taken off, without turning 0 into "-$0.00". */
export const minus = (cents: number) => (cents === 0 ? 0 : -cents);

const wholeUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
/** Estimates read better without cents: "$1,235". */
export const wholeDollars = (cents: number) => wholeUsd.format(Math.round(cents / 100));

export const FUND_KINDS: ReadonlyArray<readonly [PlanFundKind, string]> = [
  ['tax', 'Taxes'], ['travel', 'Travel'], ['car', 'Car'], ['home', 'Home'], ['emergency', 'Emergencies'], ['other', 'Something else'],
];

export const PAY_FREQUENCIES: ReadonlyArray<readonly [PlanPayFrequency, string]> = [
  ['WEEKLY', 'Every week'], ['BIWEEKLY', 'Every two weeks'], ['SEMI_MONTHLY', 'Twice a month'], ['MONTHLY', 'Once a month'],
];
export const payFrequencyText = (f: PlanPayFrequency) => PAY_FREQUENCIES.find(([id]) => id === f)![1].toLowerCase();

export const STRATEGIES: ReadonlyArray<readonly [PlanStrategyId, string]> = [
  ['avalanche', 'Highest interest first (costs the least)'], ['snowball', 'Smallest balance first (quicker wins)'],
];

export const ALLOCATION_KINDS: ReadonlyArray<readonly [BonusAllocation['kind'], string]> = [
  ['tax', 'Taxes'], ['debt', 'Debt'], ['fund', 'Set aside'], ['fun', 'Something fun'], ['other', 'Something else'],
];
