// Recurring bills and subscriptions: when the next payment is due, whether a bill is paid, which
// payments are occurrences of which bill, and the detector that finds probable bills in a member's
// history. Deterministic rules only (same merchant, amounts within a tolerance, regular gaps between
// dates); no AI. Pure, with no server imports, so the web fakes use the same rules.

import { spendingExclusion, suggestRulePattern } from './categorization.js';
import { utcDayMs } from './spending.js';

export const RECURRING_CADENCES = ['weekly', 'monthly', 'annual'] as const;
export type RecurringCadence = (typeof RECURRING_CADENCES)[number];

/** An active bill, or a dismissed suggestion the detector must not offer again. */
export type RecurringStatus = 'active' | 'dismissed';
/** Marked recurring by hand, or found by the detector and then confirmed (or dismissed). */
export type RecurringSource = 'user' | 'detected';

/**
 * Where a bill stands today:
 *   * paid: the latest payment covers the cycle up to the next due date;
 *   * upcoming: due later, not paid yet this cycle;
 *   * due: due today, or up to `OVERDUE_GRACE_DAYS` ago (a payment can take a few days to post);
 *   * overdue: due longer ago than that, with no payment since.
 */
export type BillStatus = 'paid' | 'upcoming' | 'due' | 'overdue';

/** Days after a due date before an unpaid bill counts as overdue. */
export const OVERDUE_GRACE_DAYS = 3;

/** The largest amount tolerance a bill may allow, in cents ($1M). */
export const MAX_RECURRING_TOLERANCE_CENTS = 100_000_000;

// ─── Calendar days (YYYY-MM-DD, never shifted by time zones) ───────────────────

const DAY_MS = 86_400_000;
const parseDay = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return { y, m, d };
};
const dayMs = (iso: string) => {
  const { y, m, d } = parseDay(iso);
  return utcDayMs(y, m, d);
};
const toDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const addDays = (iso: string, days: number) => toDay(dayMs(iso) + days * DAY_MS);

/** The same day of the month `months` away, clamped to short months (Jan 31 → Feb 28). */
export function addMonths(iso: string, months: number): string {
  const { y, m, d } = parseDay(iso);
  const last = new Date(utcDayMs(y, m + months + 1, 0)).getUTCDate();
  return toDay(utcDayMs(y, m + months, Math.min(d, last)));
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export const daysBetween = (from: string, to: string) => Math.round((dayMs(to) - dayMs(from)) / DAY_MS);

/** `iso` moved `n` cadences forward (or back, for a negative `n`). */
export function addCadence(iso: string, cadence: RecurringCadence, n = 1): string {
  if (cadence === 'weekly') return addDays(iso, 7 * n);
  return addMonths(iso, cadence === 'monthly' ? n : 12 * n);
}

/**
 * How many days before or after a due date a payment still counts as paying it, so the due day is kept. Further away it
 * can't be told which of two due dates was paid, and the next one is counted from the payment. A weekly bill is always
 * counted from its payment.
 */
export const DUE_DATE_WINDOW_DAYS: Record<RecurringCadence, number> = { weekly: 0, monthly: 10, annual: 30 };

/**
 * The due date after the one `paidOn` paid, for a bill with a due date on `dueDate` (any one of them). Every date is
 * counted from `dueDate`, so a bill due on the 31st goes Feb 28, then Mar 31. One cadence after the payment when that
 * is too far from a due date (see DUE_DATE_WINDOW_DAYS).
 */
function dueAfterPayment(paidOn: string, cadence: RecurringCadence, dueDate: string): string {
  if (cadence !== 'weekly') {
    const [paid, due] = [parseDay(paidOn), parseDay(dueDate)];
    const nearest = Math.round(((paid.y - due.y) * 12 + paid.m - due.m) / (cadence === 'monthly' ? 1 : 12));
    for (const n of [nearest - 1, nearest, nearest + 1]) {
      if (Math.abs(daysBetween(addCadence(dueDate, cadence, n), paidOn)) <= DUE_DATE_WINDOW_DAYS[cadence]) return addCadence(dueDate, cadence, n + 1);
    }
  }
  return addCadence(paidOn, cadence);
}

// ─── Payees and occurrences ───────────────────────────────────────────────────

interface TextFields {
  description: string;
  merchantName: string | null;
}

/** Lower-cased with runs of whitespace collapsed: how payee text is compared. */
export function payeeKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Who a payment went to, as shown: its merchant name, else its description without reference numbers. */
export function payeeOf(tx: TextFields): string {
  return suggestRulePattern(tx);
}

/** A tolerance that absorbs small price changes and taxes: 5% of the amount, at least $1.00. */
export function defaultToleranceCents(amountCents: number): number {
  return Math.min(MAX_RECURRING_TOLERANCE_CENTS, Math.max(100, Math.round(Math.abs(amountCents) * 0.05)));
}

/** A bill as matching needs it. */
export interface SeriesLike {
  id: string;
  payeeKey: string;
  expectedAmountCents: number;
  amountToleranceCents: number;
  createdAt: Date | string;
}

interface PaymentLike extends TextFields {
  amountCents: number;
}

/**
 * True when `tx` is an occurrence of the bill: money out, its merchant name or description contains the
 * payee (case- and spacing-insensitive), and its amount is within the bill's tolerance.
 */
export function seriesMatches(series: Pick<SeriesLike, 'payeeKey' | 'expectedAmountCents' | 'amountToleranceCents'>, tx: PaymentLike): boolean {
  if (tx.amountCents <= 0 || !series.payeeKey) return false;
  if (Math.abs(tx.amountCents - series.expectedAmountCents) > Math.max(0, series.amountToleranceCents)) return false;
  return [tx.merchantName ?? '', tx.description].some((text) => payeeKey(text).includes(series.payeeKey));
}

const createdMs = (s: SeriesLike) => (typeof s.createdAt === 'string' ? Date.parse(s.createdAt) : s.createdAt.getTime());

/**
 * The bill `tx` is an occurrence of, or null. Always the same answer for the same bills: the longest
 * payee text wins (the most specific), then the closest expected amount, then the oldest, then the
 * smallest id.
 */
export function pickSeries<S extends SeriesLike>(series: readonly S[], tx: PaymentLike): S | null {
  const rank = (s: S) => [-s.payeeKey.length, Math.abs(tx.amountCents - s.expectedAmountCents), createdMs(s)] as const;
  let best: S | null = null;
  for (const s of series) {
    if (!seriesMatches(s, tx)) continue;
    if (best === null) {
      best = s;
      continue;
    }
    const [a, b] = [rank(s), rank(best)];
    const cmp = a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || (s.id < best.id ? -1 : s.id > best.id ? 1 : 0);
    if (cmp < 0) best = s;
  }
  return best;
}

// ─── Status ───────────────────────────────────────────────────────────────────

export interface BillStanding {
  status: BillStatus;
  /** Days from today to the next due date (negative once it has passed). */
  daysUntilDue: number;
}

/** Where a bill stands on `today` (see BillStatus). */
export function billStanding(
  bill: { cadence: RecurringCadence; lastPaidDate: string | null; nextDueDate: string },
  today: string,
): BillStanding {
  const daysUntilDue = daysBetween(today, bill.nextDueDate);
  if (daysUntilDue > 0) {
    // Paid when the latest payment is for the due date before the next one, which it may be a few days ahead of.
    const paidFrom = addDays(addCadence(bill.nextDueDate, bill.cadence, -1), -DUE_DATE_WINDOW_DAYS[bill.cadence]);
    const covered = bill.lastPaidDate !== null && bill.lastPaidDate <= today && bill.lastPaidDate >= paidFrom;
    return { status: covered ? 'paid' : 'upcoming', daysUntilDue };
  }
  return { status: daysUntilDue >= -OVERDUE_GRACE_DAYS ? 'due' : 'overdue', daysUntilDue };
}

/**
 * The due dates a bill still owes from `today` through `days` days later: its next due date, once if it has
 * already passed, then every later one from today on. Paid cycles are behind the next due date already. Each date
 * is counted from the next due date, not the one before it, so a bill due on the 31st goes Feb 28, then Mar 31.
 */
export function dueDatesWithin(bill: { cadence: RecurringCadence; nextDueDate: string | null }, today: string, days: number): string[] {
  if (bill.nextDueDate === null) return [];
  const last = addDays(today, days);
  const out: string[] = [];
  for (let n = 0, due = bill.nextDueDate; due <= last; due = addCadence(bill.nextDueDate, bill.cadence, ++n)) {
    if (n === 0 || due >= today) out.push(due);
  }
  return out;
}

/**
 * Last paid and next due from a bill's occurrences: the latest one, and the due date after the one it paid, on the same
 * day of the month as `dueDateBeforePaid`. When that isn't known, it is one cadence after the latest payment, back on
 * the day of the payment before if only a short month moved it (Jan 31, Feb 28, then Mar 31). With no occurrences the
 * last payment is cleared and the due date from before them is put back, or the current one kept when that isn't known.
 */
export function scheduleFromOccurrences(
  cadence: RecurringCadence,
  occurrences: ReadonlyArray<{ date: string; amountCents: number }>,
  currentNextDue: string | null,
  dueDateBeforePaid: string | null = null,
): { lastPaidDate: string | null; lastPaidCents: number | null; nextDueDate: string | null } {
  const [latest, previous] = [...occurrences].sort((a, b) => b.date.localeCompare(a.date));
  if (!latest) return { lastPaidDate: null, lastPaidCents: null, nextDueDate: dueDateBeforePaid ?? currentNextDue };
  const onSchedule = previous && addCadence(previous.date, cadence) === latest.date ? previous.date : latest.date;
  return { lastPaidDate: latest.date, lastPaidCents: latest.amountCents, nextDueDate: dueAfterPayment(latest.date, cadence, dueDateBeforePaid ?? onSchedule) };
}

// ─── Detection ────────────────────────────────────────────────────────────────

/** What a run of payments must look like to be offered as a bill with this cadence. */
export const CADENCE_RULES: Record<RecurringCadence, { minGapDays: number; maxGapDays: number; minOccurrences: number; staleAfterDays: number }> = {
  weekly: { minGapDays: 5, maxGapDays: 9, minOccurrences: 3, staleAfterDays: 14 },
  monthly: { minGapDays: 25, maxGapDays: 35, minOccurrences: 3, staleAfterDays: 45 },
  annual: { minGapDays: 350, maxGapDays: 380, minOccurrences: 2, staleAfterDays: 400 },
};

/** How far back the detector looks: enough for two annual payments and a late third. */
export const DETECTION_LOOKBACK_DAYS = 800;

/** A payment the detector reads. */
export interface DetectableTransaction extends TextFields {
  id: string;
  date: string;
  amountCents: number;
  category: string | null;
  pending?: boolean;
  /** The debt it is linked to, and the account it is on (which tells a payment from a charge on that debt). */
  linkedDebtAccountId?: string | null;
  accountId?: string | null;
  /** Already an occurrence of a bill: never offered again. */
  recurringSeriesId?: string | null;
}

/** An existing bill or dismissed suggestion, which suppresses suggestions it covers. */
export interface KnownSeries {
  payeeKey: string;
  expectedAmountCents: number;
  amountToleranceCents: number;
  status: RecurringStatus;
}

/** A probable bill: a run of payments to one payee, at about the same amount, at a regular cadence. */
export interface RecurringSuggestion {
  /** Identifies this suggestion for confirm and dismiss: cadence, expected amount and payee. */
  key: string;
  payee: string;
  payeeKey: string;
  cadence: RecurringCadence;
  /** The latest payment's amount. */
  expectedAmountCents: number;
  /** The default tolerance, widened to cover every payment in the run. */
  amountToleranceCents: number;
  occurrences: number;
  firstDate: string;
  lastDate: string;
  nextDueDate: string;
  /** The payments in the run, oldest first. */
  transactionIds: string[];
}

export const suggestionKey = (s: Pick<RecurringSuggestion, 'cadence' | 'expectedAmountCents' | 'payeeKey'>) =>
  `${s.cadence}:${s.expectedAmountCents}:${s.payeeKey}`;

/**
 * The trailing run of `dated` (oldest first) whose gaps all fit `cadence`, or null when it is too
 * short. Older, irregular payments before the run don't spoil a regular recent one.
 */
function trailingRun<T extends { date: string }>(dated: readonly T[], cadence: RecurringCadence): T[] | null {
  const rule = CADENCE_RULES[cadence];
  let start = dated.length - 1;
  while (start > 0) {
    const gap = daysBetween(dated[start - 1]!.date, dated[start]!.date);
    if (gap < rule.minGapDays || gap > rule.maxGapDays) break;
    start--;
  }
  const run = dated.slice(start);
  return run.length >= rule.minOccurrences ? run : null;
}

/**
 * Probable bills in one member's payments, as of `today`. Payments are grouped by payee (merchant name,
 * else description without reference numbers), then by amount (each group within the default tolerance
 * of its smallest amount), and a group whose latest payments repeat weekly, monthly or annually, and are
 * still recent, is offered. Transfers, debt payments, pending and incoming money never are, nor payments
 * already on a bill. A suggestion is left out when an active bill already covers its payments, or when
 * its payee was dismissed before (whatever the amount or cadence), so a dismissed suggestion never comes
 * back. Always the same answer for the same input.
 */
export function detectRecurring(
  transactions: readonly DetectableTransaction[],
  today: string,
  known: readonly KnownSeries[] = [],
): RecurringSuggestion[] {
  const since = addDays(today, -DETECTION_LOOKBACK_DAYS);
  const dismissed = new Set(known.filter((k) => k.status === 'dismissed').map((k) => k.payeeKey));
  const active = known.filter((k) => k.status === 'active');

  const byPayee = new Map<string, { payee: string; txns: DetectableTransaction[] }>();
  for (const tx of transactions) {
    if (tx.amountCents <= 0 || tx.pending || tx.recurringSeriesId || tx.date > today || tx.date < since) continue;
    if (spendingExclusion({ ...tx, linkedDebtAccountId: tx.linkedDebtAccountId ?? null, accountId: tx.accountId ?? null }) !== null) continue;
    const payee = payeeOf(tx);
    const key = payeeKey(payee);
    if (!key || dismissed.has(key)) continue;
    const group = byPayee.get(key) ?? { payee, txns: [] };
    group.txns.push(tx);
    byPayee.set(key, group);
  }

  const out: RecurringSuggestion[] = [];
  for (const [key, { payee, txns }] of byPayee) {
    // Amount clusters: sorted by amount, each within the default tolerance of its smallest amount.
    const byAmount = [...txns].sort((a, b) => a.amountCents - b.amountCents || a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    const clusters: DetectableTransaction[][] = [];
    for (const tx of byAmount) {
      const current = clusters.at(-1);
      if (current && tx.amountCents - current[0]!.amountCents <= defaultToleranceCents(current[0]!.amountCents)) current.push(tx);
      else clusters.push([tx]);
    }

    for (const cluster of clusters) {
      const dated = [...cluster].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
      for (const cadence of RECURRING_CADENCES) {
        const run = trailingRun(dated, cadence);
        if (!run) continue;
        const last = run.at(-1)!;
        if (daysBetween(last.date, today) > CADENCE_RULES[cadence].staleAfterDays) continue;
        const expected = last.amountCents;
        const tolerance = Math.max(defaultToleranceCents(expected), ...run.map((t) => Math.abs(t.amountCents - expected)));
        if (active.some((s) => run.some((t) => seriesMatches(s, t)))) break;
        const suggestion = {
          payee,
          payeeKey: key,
          cadence,
          expectedAmountCents: expected,
          amountToleranceCents: Math.min(MAX_RECURRING_TOLERANCE_CENTS, tolerance),
          occurrences: run.length,
          firstDate: run[0]!.date,
          lastDate: last.date,
          nextDueDate: scheduleFromOccurrences(cadence, run, null).nextDueDate!,
          transactionIds: run.map((t) => t.id),
        };
        out.push({ key: suggestionKey(suggestion), ...suggestion });
        break;
      }
    }
  }
  return out.sort((a, b) => a.payee.localeCompare(b.payee) || a.expectedAmountCents - b.expectedAmountCents || a.key.localeCompare(b.key));
}
