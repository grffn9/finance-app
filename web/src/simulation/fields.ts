import { parseHundredths } from '../amounts';
import { formatCents } from '../format';

/** Basis points → "24.99%", "3%" (no trailing zeros). */
export function formatPercent(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

/**
 * How a form value is typed and stored. Stored units match the server: cents for money, basis
 * points for percentages (4.25% → 425), YYYY-MM for months, YYYY-MM-DD for dates.
 *
 * Percent kinds carry the server's limits (src/simulation/form.ts):
 * - percent: shares and probabilities, 0–100%
 * - signedPercent: returns and correlations, −100% to 100%
 * - rate: APRs, payout multipliers and match rates, 0–1000%
 */
export type Kind = 'money' | 'percent' | 'signedPercent' | 'rate' | 'int' | 'month' | 'date' | 'text' | 'state' | 'monthList';

export type Parsed = { value: unknown } | { error: string };
export interface Range {
  min?: number;
  max?: number;
}

/** Limits in stored units (bps / cents), matching the server's Zod schema. */
const LIMITS: Partial<Record<Kind, Required<Range>>> = {
  money: { min: 0, max: 100_000_000_000 },
  percent: { min: 0, max: 10_000 },
  signedPercent: { min: -10_000, max: 10_000 },
  rate: { min: 0, max: 100_000 },
};

function parseScaled(kind: 'money' | 'percent' | 'signedPercent' | 'rate', text: string): Parsed {
  const value = parseHundredths(kind === 'money' ? 'dollars' : 'percent', text);
  if (value === null) return { value };
  if (Number.isNaN(value)) return { error: kind === 'money' ? 'Enter a dollar amount.' : 'Enter a percentage.' };
  const { min, max } = LIMITS[kind]!;
  if (value < min && min === 0) return { error: 'Must not be negative.' };
  if (value < min || value > max) {
    return { error: kind === 'money' ? `Must be at most ${formatCents(max)}.` : `Must be between ${min / 100}% and ${max / 100}%.` };
  }
  return { value };
}

/** True when YYYY-MM-DD names a real day (no rolling 2027-02-30 into March). */
function isCalendarDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Parses what the user typed. Blank means "not entered" (null). */
export function parseInput(kind: Kind, text: string, range: Range = {}): Parsed {
  const t = text.trim();
  if (t === '') return { value: null };
  switch (kind) {
    case 'money':
    case 'percent':
    case 'signedPercent':
    case 'rate':
      return parseScaled(kind, t);
    case 'int': {
      if (!/^-?\d+$/.test(t)) return { error: 'Enter a whole number.' };
      const n = Number(t);
      if ((range.min !== undefined && n < range.min) || (range.max !== undefined && n > range.max)) {
        return { error: `Must be between ${range.min ?? '−∞'} and ${range.max ?? '∞'}.` };
      }
      return { value: n };
    }
    case 'month':
      return /^\d{4}-(0[1-9]|1[0-2])$/.test(t) ? { value: t } : { error: 'Use YYYY-MM, e.g. 2027-05.' };
    case 'date':
      if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return { error: 'Use YYYY-MM-DD.' };
      return isCalendarDate(t) ? { value: t } : { error: 'Not a real date.' };
    case 'state':
      return /^[a-z]{2}$/i.test(t) ? { value: t.toUpperCase() } : { error: 'Use the two-letter code, e.g. OH.' };
    case 'monthList': {
      const parts = t.split(/[,\s]+/).filter(Boolean).map(Number);
      if (parts.some((n) => !Number.isInteger(n) || n < 1 || n > 12)) return { error: 'List month numbers 1–12, e.g. 3, 12.' };
      return { value: [...new Set(parts)].sort((a, b) => a - b) };
    }
    case 'text':
      return { value: t };
  }
}

/**
 * The on-screen keyboard to ask for. Phones' decimal keypads have no minus sign or hyphen, so
 * anything that may need one (dates, months, signed values) gets the full keyboard.
 */
export function inputModeFor(kind: Kind): 'decimal' | 'numeric' | 'text' {
  switch (kind) {
    case 'money':
    case 'percent':
    case 'rate':
      return 'decimal';
    case 'int':
      return 'numeric';
    default:
      return 'text';
  }
}

/** A stored value as editable text (the inverse of parseInput). */
export function toText(kind: Kind, value: unknown): string {
  if (value === null || value === undefined) return '';
  switch (kind) {
    case 'money':
    case 'percent':
    case 'signedPercent':
    case 'rate':
      return String((value as number) / 100);
    case 'monthList':
      return (value as number[]).join(', ');
    default:
      return String(value);
  }
}

/** A stored value formatted for reading ("$4,550.00", "24.99%"). */
export function display(kind: Kind, value: unknown): string {
  if (value === null || value === undefined) return '—';
  switch (kind) {
    case 'money':
      return formatCents(value as number);
    case 'percent':
    case 'signedPercent':
    case 'rate':
      return formatPercent(value as number);
    default:
      return toText(kind, value);
  }
}
