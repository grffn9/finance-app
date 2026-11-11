import { DASH } from '../format';
import type { MetricDef } from './types';

/** Shared formatting for the simulation results: money, months and scorecard metrics. */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2028-08" → "Aug 2028". */
export const monthName = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

/** Compact dollars from cents: $940, $12k, $1.84M. */
export function money(cents: number | null): string {
  if (cents === null) return DASH;
  const d = cents / 100;
  const sign = d < 0 ? '−' : '';
  const a = Math.abs(d);
  if (a >= 1_000_000) return `${sign}$${(a / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (a >= 10_000) return `${sign}$${Math.round(a / 1000)}k`;
  return `${sign}$${Math.round(a).toLocaleString('en-US')}`;
}

/** A number of months: "3 mo", "1.5 mo". */
export const monthsText = (v: number | null) => (v === null ? DASH : `${Number.isInteger(v) ? v : v.toFixed(1)} mo`);

/** The engine's score bands, best first (src/simulation/credit.ts CREDIT_RULES.bands). */
export const SCORE_BANDS = [
  { name: 'excellent', min: 740 },
  { name: 'good', min: 670 },
  { name: 'fair', min: 580 },
  { name: 'poor', min: 0 },
];

export const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A scorecard value in its metric's unit. `months` turns month numbers (1 = the first simulated month) into dates. */
export function formatMetric(def: MetricDef, v: number | null, months: string[]): string {
  if (v === null) return def.unit === 'month' ? 'Not by retirement' : DASH;
  switch (def.unit) {
    case 'cents':
      return money(v);
    case 'month':
      return months[v - 1] ? monthName(months[v - 1]!) : `month ${v}`;
    case 'months':
      return monthsText(v);
    case 'percent':
      return `${Math.round(v * 10) / 10}%`;
    case 'count':
      return String(v);
    case 'score':
      return `${v} (${SCORE_BANDS.find((b) => v >= b.min)!.name})`;
  }
}

/** How far a variant moved a metric from the base, signed, in the metric's unit: "+$2k", "−3 mo", "+1.5 pts". */
export function formatChange(def: MetricDef, base: number | null, value: number | null): string {
  if (base === null || value === null) return base === value ? 'no change' : value === null ? 'now never' : 'now happens';
  const d = value - base;
  if (Math.abs(d) < 1e-9) return 'no change';
  const sign = d > 0 ? '+' : '−';
  const a = Math.abs(d);
  switch (def.unit) {
    case 'cents':
      return `${sign}${money(a)}`;
    case 'month':
    case 'months':
      return `${sign}${monthsText(Math.round(a * 10) / 10)}`;
    case 'percent':
      return `${sign}${Math.round(a * 10) / 10} pts`;
    case 'count':
    case 'score':
      return `${sign}${Math.round(a * 10) / 10}`;
  }
}
