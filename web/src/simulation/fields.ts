import { formatCents } from '../format';

/** Basis points → "24.99%", "3%" (no trailing zeros). */
export function formatPercent(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

/**
 * How a form value is typed and stored. Stored units match the server: cents for money, basis
 * points for percentages (4.25% → 425), YYYY-MM for months, YYYY-MM-DD for dates.
 */
export type Kind = 'money' | 'percent' | 'signedPercent' | 'int' | 'month' | 'date' | 'text' | 'state' | 'monthList';

export type Parsed = { value: unknown } | { error: string };
export interface Range {
  min?: number;
  max?: number;
}

const decimal = /^-?\d+(\.\d+)?$|^-?\.\d+$/;

function parseDecimal(text: string, scale: number, allowNegative: boolean, what: string): Parsed {
  const clean = text.replace(/[$,%\s]/g, '');
  if (!decimal.test(clean)) return { error: `Enter ${what}.` };
  const n = Number(clean);
  if (n < 0 && !allowNegative) return { error: 'Must not be negative.' };
  return { value: Math.round(n * scale) };
}

/** Parses what the user typed. Blank means "not entered" (null). */
export function parseInput(kind: Kind, text: string, range: Range = {}): Parsed {
  const t = text.trim();
  if (t === '') return { value: null };
  switch (kind) {
    case 'money':
      return parseDecimal(t, 100, false, 'a dollar amount');
    case 'percent':
      return parseDecimal(t, 100, false, 'a percentage');
    case 'signedPercent':
      return parseDecimal(t, 100, true, 'a percentage');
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
      return /^\d{4}-\d{2}-\d{2}$/.test(t) && !Number.isNaN(Date.parse(t)) ? { value: t } : { error: 'Use YYYY-MM-DD.' };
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

/** A stored value as editable text (the inverse of parseInput). */
export function toText(kind: Kind, value: unknown): string {
  if (value === null || value === undefined) return '';
  switch (kind) {
    case 'money':
    case 'percent':
    case 'signedPercent':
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
      return formatPercent(value as number);
    default:
      return toText(kind, value);
  }
}
