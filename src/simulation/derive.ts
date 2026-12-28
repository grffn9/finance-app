/**
 * Pure functions that work simulation inputs out of stored bank data (spec source tag P+).
 * No database access here, so each rule can be tested on plain arrays.
 */
import { matchKey, spendingExclusion } from '../domain/categorization.js';

export interface DeriveTxn {
  id: string;
  accountId: string;
  /** Positive = money out, negative = money in (Plaid convention). */
  amountCents: number;
  date: string; // YYYY-MM-DD
  description: string;
  merchantName: string | null;
  category: string | null;
  categoryDetailed: string | null;
  pending: boolean;
  /** The debt this payment went to, or null. */
  linkedDebtAccountId: string | null;
}

export type PayFrequency = 'WEEKLY' | 'BIWEEKLY' | 'SEMI_MONTHLY' | 'MONTHLY' | 'UNKNOWN';

export const PAYCHECKS_PER_YEAR: Record<Exclude<PayFrequency, 'UNKNOWN'>, number> = {
  WEEKLY: 52,
  BIWEEKLY: 26,
  SEMI_MONTHLY: 24,
  MONTHLY: 12,
};

export interface IncomeStream {
  /** Stable id for the stream: account plus normalized payer. */
  key: string;
  payer: string;
  accountId: string;
  frequency: PayFrequency;
  /** Typical take-home pay per paycheck (median of regular paychecks). */
  netPayCents: number;
  /** Net pay converted to a monthly figure; null when the frequency is unknown. */
  monthlyNetCents: number | null;
  /** Regular paychecks found in the last year (bonuses excluded). */
  paychecks: number;
  lastDate: string;
  /** Paychecks well above the usual amount: likely bonuses. */
  bonuses: Array<{ date: string; amountCents: number }>;
}

const DAY_MS = 86_400_000;
const MIN_PAYCHECKS = 3;
/** A paycheck this many times the usual amount counts as a bonus. */
const BONUS_FACTOR = 1.5;

const dayNumber = (date: string) => Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** "ACME CORP PAYROLL PPD ID: 99812" → "ACME CORP PAYROLL PPD ID", so each paycheck groups together. */
export function normalizePayer(t: Pick<DeriveTxn, 'merchantName' | 'description'>): string {
  return (t.merchantName ?? t.description)
    .toUpperCase()
    .replace(/[^A-Z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isWageDeposit(t: DeriveTxn): boolean {
  if (t.pending || t.amountCents >= 0) return false;
  // Detailed category when we have it; older rows only carry the primary one.
  return t.categoryDetailed ? t.categoryDetailed === 'INCOME_WAGES' : t.category === 'INCOME';
}

function frequencyOf(dates: string[]): PayFrequency {
  const days = dates.map(dayNumber).sort((a, b) => a - b);
  const gap = median(days.slice(1).map((d, i) => d - days[i]!));
  if (gap <= 9) return 'WEEKLY';
  if (gap >= 12 && gap <= 17) {
    // Biweekly pay lands on the same weekday; semi-monthly (15th and last day) drifts.
    const counts = new Map<number, number>();
    for (const d of days) counts.set(d % 7, (counts.get(d % 7) ?? 0) + 1);
    return Math.max(...counts.values()) / days.length >= 0.8 ? 'BIWEEKLY' : 'SEMI_MONTHLY';
  }
  if (gap >= 25 && gap <= 35) return 'MONTHLY';
  return 'UNKNOWN';
}

/** Recurring paychecks over the 12 months before `today` (YYYY-MM-DD), grouped by account and payer, largest monthly pay first. */
export function detectIncomeStreams(txns: DeriveTxn[], today: string): IncomeStream[] {
  const since = isoDay(new Date((dayNumber(today) - 365) * DAY_MS));
  const groups = new Map<string, DeriveTxn[]>();
  for (const t of txns) {
    if (!isWageDeposit(t) || t.date < since) continue;
    const key = `${t.accountId}:${normalizePayer(t)}`;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }

  const streams: IncomeStream[] = [];
  for (const [key, group] of groups) {
    const usual = median(group.map((t) => -t.amountCents));
    const isBonus = (t: DeriveTxn) => -t.amountCents > usual * BONUS_FACTOR;
    const regular = group.filter((t) => !isBonus(t));
    if (regular.length < MIN_PAYCHECKS) continue;

    const frequency = frequencyOf(regular.map((t) => t.date));
    const netPayCents = median(regular.map((t) => -t.amountCents));
    streams.push({
      key,
      payer: normalizePayer(group[0]!),
      accountId: group[0]!.accountId,
      frequency,
      netPayCents,
      monthlyNetCents: frequency === 'UNKNOWN' ? null : Math.round((netPayCents * PAYCHECKS_PER_YEAR[frequency]) / 12),
      paychecks: regular.length,
      lastDate: group.map((t) => t.date).sort().at(-1)!,
      bonuses: group
        .filter(isBonus)
        .map((t) => ({ date: t.date, amountCents: -t.amountCents }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    });
  }
  return streams.sort((a, b) => (b.monthlyNetCents ?? 0) - (a.monthlyNetCents ?? 0));
}

// ─── Spending ─────────────────────────────────────────────────────────────────

/** Money coming in, which `spendingExclusion` doesn't cover. */
const INCOME_CATEGORY = 'INCOME';
const ESSENTIAL_PRIMARY = new Set(['RENT_AND_UTILITIES', 'MEDICAL', 'TRANSPORTATION', 'GENERAL_SERVICES', 'GOVERNMENT_AND_NON_PROFIT', 'BANK_FEES']);
const ESSENTIAL_DETAILED = new Set(['FOOD_AND_DRINK_GROCERIES']);

export function isEssential(t: Pick<DeriveTxn, 'category' | 'categoryDetailed'>): boolean {
  if (t.categoryDetailed && ESSENTIAL_DETAILED.has(t.categoryDetailed)) return true;
  return t.category !== null && ESSENTIAL_PRIMARY.has(t.category);
}

export interface MonthSpending {
  month: string; // YYYY-MM
  essentialCents: number;
  discretionaryCents: number;
}

export interface SpendingSummary {
  /** A typical month, with seasonal spikes taken out (they're in `seasonalBills`). */
  essentialMonthlyCents: number;
  discretionaryMonthlyCents: number;
  /** Full months the averages cover (at most 12). */
  monthsOfData: number;
  months: MonthSpending[];
  /**
   * Calendar months (1–12) that run well above average, and how much they cost on top of a
   * typical month. Needs a full year. Baseline × 12 + these extras = the year's spending.
   */
  seasonalBills: Array<{ month: number; extraCents: number }>;
}

/** A month counts as seasonal when its spending is this far above the average month. */
const SEASONAL_FACTOR = 1.25;

const monthKey = (year: number, monthIndex: number) => isoDay(new Date(Date.UTC(year, monthIndex, 1))).slice(0, 7);

/**
 * Average monthly spending over the 12 full calendar months before `today`'s (YYYY-MM-DD), split into essential and
 * discretionary. Refunds net against spending; income is left out, and so are transfers and debt
 * payments (`spendingExclusion`; debts are modelled separately).
 *
 * `paymentMatches` is text that identifies payments on debts the bank doesn't file as loan
 * payments (an IRS installment plan shows up as a tax payment). A transaction whose description or
 * merchant contains one, ignoring case, is a debt payment, so it isn't counted again as spending.
 */
export function summarizeSpending(txns: DeriveTxn[], today: string, paymentMatches: string[] = []): SpendingSummary | null {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const window = Array.from({ length: 12 }, (_, i) => monthKey(y, m - 13 + i));
  const totals = new Map(window.map((k) => [k, { month: k, essentialCents: 0, discretionaryCents: 0 }]));
  const matches = paymentMatches.map(matchKey);

  let earliest: string | null = null;
  for (const t of txns) {
    if (t.pending || t.category === INCOME_CATEGORY || spendingExclusion(t, matches) !== null) continue;
    const bucket = totals.get(t.date.slice(0, 7));
    if (!bucket) continue;
    if (isEssential(t)) bucket.essentialCents += t.amountCents;
    else bucket.discretionaryCents += t.amountCents;
    if (earliest === null || bucket.month < earliest) earliest = bucket.month;
  }
  if (earliest === null) return null;

  const months = window.filter((k) => k >= earliest!).map((k) => totals.get(k)!);
  const n = months.length;
  const total = (x: MonthSpending) => x.essentialCents + x.discretionaryCents;
  const average = months.reduce((s, x) => s + total(x), 0) / n;

  // Spikes only make sense against a full year. The baseline is the typical (non-spike) month, and
  // each spike month's excess over it becomes a seasonal bill, so nothing is counted twice.
  const spike = (x: MonthSpending) => n >= 12 && total(x) > average * SEASONAL_FACTOR;
  const typical = months.filter((x) => !spike(x));
  const mean = (f: (x: MonthSpending) => number) => typical.reduce((s, x) => s + f(x), 0) / typical.length;
  const essential = mean((x) => x.essentialCents);
  const discretionary = mean((x) => x.discretionaryCents);

  return {
    essentialMonthlyCents: Math.round(essential),
    discretionaryMonthlyCents: Math.round(discretionary),
    monthsOfData: n,
    months,
    seasonalBills: months
      .filter(spike)
      .map((x) => ({ month: Number(x.month.slice(5)), extraCents: Math.round(total(x) - essential - discretionary) }))
      .sort((a, b) => a.month - b.month),
  };
}

// ─── Debts and accounts ───────────────────────────────────────────────────────

/**
 * Whether a card's latest statement was paid in full. Only a payment made on or after the statement
 * date counts against it; an earlier payment belongs to the previous cycle, so the answer is
 * unknown (null), as it is whenever the bank didn't report the amounts and dates.
 */
export function cardPaidInFull(p: {
  lastStatementBalanceCents: number | null;
  lastStatementDate: string | null;
  lastPaymentCents: number | null;
  lastPaymentDate: string | null;
}): boolean | null {
  if (p.lastStatementBalanceCents === null) return null;
  if (p.lastStatementBalanceCents <= 0) return true;
  if (p.lastPaymentCents === null || !p.lastPaymentDate || !p.lastStatementDate) return null;
  if (p.lastPaymentDate < p.lastStatementDate) return null;
  return p.lastPaymentCents >= p.lastStatementBalanceCents;
}

export type RetirementBucket = 'traditional' | 'roth' | 'taxable' | 'hsa';
export type ManualAssetBucket = 'cash' | RetirementBucket;

/** Maps a Profile account added by hand into its simulation cash/investment bucket. */
export function inferAssetBucket(account: { name: string; kind: string; subtype: string | null }): ManualAssetBucket {
  if (account.subtype === 'savings') return 'cash';
  if (account.subtype === 'taxable') return 'taxable';
  if (account.subtype === 'roth') return 'roth';
  if (account.subtype === 'hsa') return 'hsa';
  if (account.subtype === 'traditional') return 'traditional';
  if (account.kind === 'checking' || account.kind === 'savings') return 'cash';
  if (account.kind === 'investment') return 'taxable';
  if (/\bhsa\b/i.test(account.name)) return 'hsa';
  if (/\broth\b/i.test(account.name)) return 'roth';
  return 'traditional';
}

const TRADITIONAL = new Set([
  '401a', '401k', '403b', '457b', 'ira', 'sep ira', 'simple ira', 'sarsep', 'keogh', 'pension', 'profit sharing plan', 'retirement', 'thrift savings plan',
]);
/** Includes investment accounts the bank gives no kind ('other', or no subtype), as Accounts does. */
const TAXABLE = new Set(['brokerage', 'mutual fund', 'stock plan', 'crypto exchange', 'trust', 'other', '']);

/** Tax bucket for an account, from Plaid's subtype. Null for anything that isn't retirement or investing money, like a 529 plan. */
export function classifyRetirement(type: string, subtype: string | null): RetirementBucket | null {
  const s = (subtype ?? '').toLowerCase();
  if (s === 'hsa') return 'hsa';
  if (type !== 'investment') return null;
  if (s.startsWith('roth')) return 'roth';
  if (TRADITIONAL.has(s)) return 'traditional';
  if (TAXABLE.has(s)) return 'taxable';
  return null;
}

/** Monthly payments left from `today` through a maturity date, both YYYY-MM-DD (a payment on the maturity day's date each month). */
export function monthsUntil(date: string | null, today: string): number | null {
  if (!date) return null;
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  const diff = (y - ty) * 12 + (m - tm) + (d > td ? 1 : 0);
  return Math.max(0, diff);
}
