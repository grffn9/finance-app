import { isUsd } from '../../src/domain/currency';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const plain = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const DAY_MS = 86_400_000;

export const DASH = '—';

/** Integer cents → "$1,234.56", or "1,234.56 CAD" in another currency (no currency means USD). */
export function formatCents(cents: number | null, currency?: string | null): string {
  if (cents === null) return DASH;
  // Not Intl's own currency style: it refuses codes that aren't three letters, which banks may report.
  return isUsd({ currency }) ? usd.format(cents / 100) : `${plain.format(cents / 100)} ${currency}`;
}

/** Basis points → "24.99%". */
export function formatApr(bps: number | null): string {
  return bps === null ? DASH : `${(bps / 100).toFixed(2)}%`;
}

/** Whole calendar days from `today` (local date) to a YYYY-MM-DD date. */
export function daysUntil(date: string, today: Date = new Date()): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / DAY_MS);
}

/** "Nov 20 · in 15 days". The year is shown only when it isn't the current one. */
export function formatDueDate(date: string | null, today: Date = new Date()): string {
  if (date === null) return DASH;
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const label = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(y !== today.getFullYear() ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  });
  return `${label} · ${relativeDays(daysUntil(date, today))}`;
}

function relativeDays(n: number): string {
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n > 1) return `in ${n} days`;
  return n === -1 ? '1 day ago' : `${-n} days ago`;
}

/** A bank's category code as words: "FOOD_AND_DRINK" → "Food and drink". A name someone typed is left alone. */
export function formatCategory(category: string): string {
  if (!/^[A-Z]+(_[A-Z]+)*$/.test(category)) return category;
  const words = category.toLowerCase().replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
