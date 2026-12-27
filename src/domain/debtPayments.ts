// Linking payments to debts: which transactions are payments, the payment cycle a debt's "paid this
// cycle" status covers, and which saved auto-link rule links a synced payment. Deterministic text and
// amount matching only (no AI). Pure, with no server imports, so the web fakes use the same rules.

import { ruleMatches } from './categorization.js';
import { daysBetween } from './recurring.js';

/** Who linked a payment to a debt: the owner by hand, or a saved rule during sync. */
export type DebtLinkSource = 'user' | 'rule';

/** The largest tolerance a rule may allow, in cents ($1M; any amount is `amountCents: null`). */
export const MAX_TOLERANCE_CENTS = 100_000_000;

interface PaymentLike {
  amountCents: number;
  /** The account the transaction is on; null for a purchase logged by hand. */
  accountId: string | null;
}

/**
 * The amount a transaction paid toward `debtAccountId`, in positive cents, or null when it isn't a
 * payment: money out of any account (or logged by hand), or money in on the debt's own account (a
 * card or loan showing the payment it received).
 */
export function paymentCents(tx: PaymentLike, debtAccountId: string): number | null {
  if (tx.amountCents > 0) return tx.amountCents;
  if (tx.amountCents < 0 && tx.accountId === debtAccountId) return -tx.amountCents;
  return null;
}

/** A link rule as the matcher needs it. */
export interface DebtLinkRuleLike {
  id: string;
  field: string;
  patternKey: string;
  amountCents: number | null;
  amountToleranceCents: number;
  createdAt: Date | string;
  debtAccountId: string;
}

interface IncomingPayment {
  description: string;
  merchantName: string | null;
  amountCents: number;
  accountId: string | null;
}

/** True when `rule` links `tx`: its text appears where the rule looks, and the amount is close enough. */
export function debtLinkRuleMatches(rule: DebtLinkRuleLike, tx: IncomingPayment): boolean {
  const paid = paymentCents(tx, rule.debtAccountId);
  if (paid === null) return false;
  if (!ruleMatches({ field: rule.field, patternKey: rule.patternKey }, tx)) return false;
  return rule.amountCents === null || Math.abs(paid - rule.amountCents) <= Math.max(0, rule.amountToleranceCents);
}

const createdMs = (r: DebtLinkRuleLike) => (typeof r.createdAt === 'string' ? Date.parse(r.createdAt) : r.createdAt.getTime());

/**
 * The rule that links `tx`, or null. Always the same answer for the same rules: the longest matching
 * text wins (the most specific), then a rule with an amount over one for any amount, then the oldest
 * rule, then the smallest id.
 */
export function pickDebtLinkRule<R extends DebtLinkRuleLike>(rules: readonly R[], tx: IncomingPayment): R | null {
  const rank = (r: R) => [-r.patternKey.length, r.amountCents === null ? 1 : 0, createdMs(r)] as const;
  let best: R | null = null;
  for (const rule of rules) {
    if (!debtLinkRuleMatches(rule, tx)) continue;
    if (best === null) {
      best = rule;
      continue;
    }
    const [a, b] = [rank(rule), rank(best)];
    const cmp = a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || (rule.id < best.id ? -1 : rule.id > best.id ? 1 : 0);
    if (cmp < 0) best = rule;
  }
  return best;
}

// ─── Payment cycles ──────────────────────────────────────────────────────────

const toDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const parseDay = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return { y, m: m - 1, d };
};
/**
 * A debt's due date `months` away from `due`, clamped to short months (Jan 31 → Feb 28). `dueDay` is its "due on
 * the Nth" rule: a clamped `due` has lost that day (31st: Feb 28 → Jan 31, not Jan 28). Without one, `due`'s own day.
 */
export function shiftDueDate(due: string, months: number, dueDay: number | null): string {
  const { y, m, d } = parseDay(due);
  const last = new Date(Date.UTC(y, m + months + 1, 0)).getUTCDate();
  return toDay(Date.UTC(y, m + months, Math.min(dueDay ?? d, last)));
}
const addDays = (iso: string, days: number) => {
  const { y, m, d } = parseDay(iso);
  return toDay(Date.UTC(y, m, d + days));
};

export interface PaymentCycle {
  /** First day of the cycle, YYYY-MM-DD. */
  start: string;
  /** Last day of the cycle (the due date when one is known), YYYY-MM-DD. */
  end: string;
}

/**
 * The payment cycle `today` falls in. With a due date, it is the month leading up to that date (the
 * day after the previous due date through the due date); a due date already past starts the next
 * cycle the day after it. Without one, it is the calendar month. `dueDay` is the "due on the Nth" rule
 * the date comes from, if it does.
 */
export function paymentCycle(nextDueDate: string | null, today: string, dueDay: number | null = null): PaymentCycle {
  if (nextDueDate === null) {
    const { y, m } = parseDay(today);
    return { start: toDay(Date.UTC(y, m, 1)), end: toDay(Date.UTC(y, m + 1, 0)) };
  }
  if (nextDueDate < today) return { start: addDays(nextDueDate, 1), end: shiftDueDate(nextDueDate, 1, dueDay) };
  return { start: addDays(shiftDueDate(nextDueDate, -1, dueDay), 1), end: nextDueDate };
}

/**
 * How far apart, in calendar days, the two sides of one payment may be dated: a bank transfer takes up to
 * three business days, which a weekend makes five. Weekly payments of the same amount stay apart.
 */
export const PAYMENT_SIDES_DAYS = 5;

/** Costs more than any difference in days, so as many sides as possible are paired. */
const UNPAIRED = 1_000_000;

/**
 * The dates of the payments behind same-amount rows: `sent` left other accounts, `received` came in on the
 * debt, both sorted. Pairs as many sides as it can (when in doubt, the lower total), then the closest dates,
 * then money sent before it was received. A pair takes its earlier date, so a payment that already counted in
 * a cycle stays there when its other side arrives after the due date.
 */
function mergeSides(sent: readonly string[], received: readonly string[]): string[] {
  type Best = { cost: number; dates: string[] };
  /** For the sent rows after the current one: the best way to pair them with received rows j and later. */
  let after: Best[] = Array.from({ length: received.length + 1 }, (_, j) => ({ cost: 0, dates: received.slice(j) }));
  for (const out of [...sent].reverse()) {
    const row: Best[] = [];
    for (let j = received.length; j >= 0; j--) {
      let best: Best = { cost: after[j]!.cost + UNPAIRED, dates: [out, ...after[j]!.dates] };
      const back = received[j];
      if (back !== undefined) {
        const alone = row[j + 1]!;
        if (alone.cost < best.cost) best = { cost: alone.cost, dates: [back, ...alone.dates] };
        const days = daysBetween(out, back);
        const cost = after[j + 1]!.cost + 2 * Math.abs(days) + (days < 0 ? 1 : 0);
        if (Math.abs(days) <= PAYMENT_SIDES_DAYS && cost < best.cost) best = { cost, dates: [days < 0 ? back : out, ...after[j + 1]!.dates] };
      }
      row[j] = best;
    }
    after = row;
  }
  return after[0]!.dates;
}

/**
 * The payments behind the transactions linked to `debtAccountId`, oldest first, for `cycleStatus`. One payment can
 * be linked on both sides, as money out of checking and as money in on the card: those two rows are one payment.
 * Pass every linked row, not only one cycle's, since the two sides can fall either side of a due date.
 */
export function linkedPayments(rows: ReadonlyArray<PaymentLike & { date: string }>, debtAccountId: string): Array<{ date: string; cents: number }> {
  const sides = new Map<number, { sent: string[]; received: string[]; other: string[] }>();
  for (const row of rows) {
    const cents = paymentCents(row, debtAccountId);
    if (cents === null) continue;
    if (!sides.has(cents)) sides.set(cents, { sent: [], received: [], other: [] });
    const side = row.amountCents < 0 ? 'received' : row.accountId === debtAccountId ? 'other' : 'sent';
    sides.get(cents)![side].push(row.date);
  }
  return [...sides]
    .flatMap(([cents, s]) => [...mergeSides(s.sent.sort(), s.received.sort()), ...s.other].map((date) => ({ date, cents })))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.cents - b.cents));
}

export interface CycleStatus extends PaymentCycle {
  /** Linked payments dated within the cycle, in cents. */
  paidThisCycleCents: number;
  /** Paid at least the minimum this cycle (or anything, when no minimum is known), or nothing is owed after paying. */
  paidThisCycle: boolean;
}

/**
 * Paid-this-cycle status from the debt's linked payments, as `linkedPayments` returns them: positive cents
 * with their dates; only those within the cycle count.
 */
export function cycleStatus(
  debt: { nextPaymentDueDate: string | null; manualPaymentDueDay: number | null; minimumPaymentCents: number | null; balanceOwedCents: number | null },
  payments: ReadonlyArray<{ date: string; cents: number }>,
  today: string,
): CycleStatus {
  const cycle = paymentCycle(debt.nextPaymentDueDate, today, debt.manualPaymentDueDay);
  const paid = payments.filter((p) => p.date >= cycle.start && p.date <= cycle.end).reduce((s, p) => s + p.cents, 0);
  const minimum = debt.minimumPaymentCents ?? 0;
  const paidThisCycle = paid > 0 && (paid >= minimum || (debt.balanceOwedCents ?? 0) <= 0);
  return { ...cycle, paidThisCycleCents: paid, paidThisCycle };
}

/** A debt is paid off once it was marked so (its balance reached 0) and it still owes nothing. */
export const isPaidOff = (debt: { paidOffAt: Date | string | null; balanceOwedCents: number | null }) =>
  debt.paidOffAt !== null && (debt.balanceOwedCents ?? 0) <= 0;

/**
 * When a debt's balance went from `before` to `after`: marked paid off when it reaches 0 (keeping the
 * first time it did), unmarked when it owes again. Undefined leaves the mark as it is.
 */
export function paidOffChange(before: number | null, after: number | null, paidOffAt: Date | null, now: Date): Date | null | undefined {
  if (after === null) return undefined;
  if (after > 0) return paidOffAt === null ? undefined : null;
  if (paidOffAt !== null) return undefined;
  return before !== null && before > 0 ? now : undefined;
}
