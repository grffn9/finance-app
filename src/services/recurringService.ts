import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { Db } from '../db.js';
import { spendingExclusion } from '../domain/categorization.js';
import { isUsd, usdOnly } from '../domain/currency.js';
import { canModify, ownedTransaction, type Scope, type Viewer } from '../domain/ownership.js';
import {
  addCadence,
  addDays,
  billStanding,
  type BillStatus,
  defaultToleranceCents,
  detectRecurring,
  DETECTION_LOOKBACK_DAYS,
  MAX_RECURRING_TOLERANCE_CENTS,
  payeeKey,
  payeeOf,
  pickSeries,
  RECURRING_CADENCES,
  type RecurringCadence,
  type RecurringSource,
  type RecurringStatus,
  type RecurringSuggestion,
  scheduleFromOccurrences,
  seriesMatches,
} from '../domain/recurring.js';
import { isIsoCalendarDay, localIsoDay } from '../domain/spending.js';
import { debtPaymentMatches } from './categorizationService.js';
import { HttpError } from './connectionService.js';

/** The app's client, or the client inside an interactive transaction (sync writes through one). */
type DbLike = Db | Prisma.TransactionClient;

const MAX_STORED_CENTS = 2_147_483_647;
const id = z.string().min(1).max(64);
const day = z.string().refine(isIsoCalendarDay, 'Use a real date written YYYY-MM-DD');
const fields = {
  payee: z.string().trim().min(1, 'Enter who the bill is paid to').max(80),
  cadence: z.enum(RECURRING_CADENCES),
  expectedAmountCents: z.number().int().min(1).max(MAX_STORED_CENTS),
  amountToleranceCents: z.number().int().min(0).max(MAX_RECURRING_TOLERANCE_CENTS),
  nextDueDate: day,
};

/**
 * Marks a payee recurring (`payee` and `expectedAmountCents`), or a transaction (`transactionId`: the
 * payee and amount default to the transaction's). The tolerance defaults to 5% of the amount (at least
 * $1.00); the next due date to one cadence after the latest matching payment (see scheduleFromOccurrences), else today.
 */
export const seriesCreateSchema = z
  .object({
    transactionId: id.optional(),
    payee: fields.payee.optional(),
    cadence: fields.cadence,
    expectedAmountCents: fields.expectedAmountCents.optional(),
    amountToleranceCents: fields.amountToleranceCents.optional(),
    nextDueDate: fields.nextDueDate.optional(),
    isShared: z.boolean().optional(),
  })
  .refine((b) => b.transactionId !== undefined || (b.payee !== undefined && b.expectedAmountCents !== undefined), {
    message: 'Send a transactionId, or a payee and expectedAmountCents',
  });
export type SeriesCreateInput = z.input<typeof seriesCreateSchema>;

export const seriesUpdateSchema = z.object({
  payee: fields.payee.optional(),
  cadence: fields.cadence.optional(),
  expectedAmountCents: fields.expectedAmountCents.optional(),
  amountToleranceCents: fields.amountToleranceCents.optional(),
  nextDueDate: fields.nextDueDate.optional(),
});
export type SeriesUpdateInput = z.input<typeof seriesUpdateSchema>;

export const suggestionActionSchema = z.object({
  key: z.string().min(1).max(200),
  /** The member's local day the suggestion was shown for (defaults to the server's). */
  asOf: day.optional(),
  /** Confirm only: share the new bill with the household. */
  isShared: z.boolean().optional(),
});
export type SuggestionActionInput = z.input<typeof suggestionActionSchema>;

/** A tracked bill (or, for its owner with `includeDismissed`, a dismissed suggestion). */
export interface RecurringBillView {
  id: string;
  /** Owner. */
  userId: string;
  ownerDisplayName: string;
  payee: string;
  cadence: RecurringCadence;
  expectedAmountCents: number;
  amountToleranceCents: number;
  status: RecurringStatus;
  source: RecurringSource;
  /** The latest payment linked to it, YYYY-MM-DD, and its amount; null until one is. */
  lastPaidDate: string | null;
  lastPaidCents: number | null;
  /** Null for a dismissed suggestion. */
  nextDueDate: string | null;
  /** Paid, upcoming, due or overdue as of the requested day; null for a dismissed suggestion. */
  paymentStatus: BillStatus | null;
  daysUntilDue: number | null;
  /** Payments linked to it so far. */
  occurrences: number;
  isShared: boolean;
  createdAt: string;
  updatedAt: string;
}

export type { RecurringSuggestion as RecurringSuggestionView } from '../domain/recurring.js';

const seriesInclude = { user: { select: { displayName: true } }, _count: { select: { transactions: true } } } as const;
type SeriesRow = Prisma.RecurringSeriesGetPayload<{ include: typeof seriesInclude }>;

function toView({ user, _count, payeeKey: _key, dueDateBeforePaid: _before, ...s }: SeriesRow, asOf: string): RecurringBillView {
  const cadence = s.cadence as RecurringCadence;
  const standing = s.status === 'active' && s.nextDueDate !== null ? billStanding({ cadence, lastPaidDate: s.lastPaidDate, nextDueDate: s.nextDueDate }, asOf) : null;
  return {
    ...s,
    cadence,
    status: s.status as RecurringStatus,
    source: s.source as RecurringSource,
    ownerDisplayName: user.displayName,
    paymentStatus: standing?.status ?? null,
    daysUntilDue: standing?.daysUntilDue ?? null,
    occurrences: _count.transactions,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

/** Bills `viewer` may read: their own, plus (household scope) active ones other members shared. */
function visibleSeries(viewer: Viewer, scope: Scope, ownerId?: string): Prisma.RecurringSeriesWhereInput {
  const shared: Prisma.RecurringSeriesWhereInput = { isShared: true, status: 'active' };
  if (viewer.kind === 'apiKey') return ownerId ? { userId: ownerId } : {};
  if (ownerId) return ownerId === viewer.userId ? { userId: ownerId } : { userId: ownerId, ...shared };
  return scope === 'personal' ? { userId: viewer.userId } : { OR: [{ userId: viewer.userId }, shared] };
}

/** Text and amount of a payment, as matching reads it. */
const paymentSelect = { id: true, date: true, amountCents: true, description: true, merchantName: true } as const;

/**
 * Loads `userId`'s active bills and returns the function sync uses on each incoming payment: the id of
 * the bill it is an occurrence of, or null. Deterministic text and amount matching only. Bills are in US
 * dollars, so pass only payments that are.
 */
export async function loadRecurringMatcher(
  db: DbLike,
  userId: string,
): Promise<(tx: { description: string; merchantName: string | null; amountCents: number }) => string | null> {
  const series = await db.recurringSeries.findMany({
    where: { userId, status: 'active' },
    select: { id: true, payeeKey: true, expectedAmountCents: true, amountToleranceCents: true, createdAt: true },
  });
  if (series.length === 0) return () => null;
  return (tx) => pickSeries(series, tx)?.id ?? null;
}

/**
 * Brings each bill's last payment and next due date up to date with the payments linked to it: the
 * latest posted one, and the due date after the one it paid. Run after occurrences are linked, removed or
 * deleted. The first payment's due date is remembered: later ones keep its day, and it is put back when no
 * payments are left, unless `restoreDueDate` is false.
 */
export async function refreshSeries(db: DbLike, seriesIds: Iterable<string>, { restoreDueDate = true } = {}): Promise<void> {
  for (const seriesId of new Set(seriesIds)) {
    const s = await db.recurringSeries.findUnique({
      where: { id: seriesId },
      select: { cadence: true, status: true, lastPaidDate: true, lastPaidCents: true, nextDueDate: true, dueDateBeforePaid: true },
    });
    if (!s || s.status !== 'active') continue;
    const payments = await db.transaction.findMany({
      where: { recurringSeriesId: seriesId, pending: false },
      orderBy: [{ date: 'desc' }, { id: 'desc' }],
      take: 2,
      select: { date: true, amountCents: true },
    });
    const latest = payments[0];
    if ((latest?.date ?? null) === s.lastPaidDate && (latest?.amountCents ?? null) === s.lastPaidCents) continue;
    const dueDateBeforePaid = s.lastPaidDate === null ? s.nextDueDate : s.dueDateBeforePaid;
    await db.recurringSeries.update({
      where: { id: seriesId },
      data: {
        ...scheduleFromOccurrences(s.cadence as RecurringCadence, payments, s.nextDueDate, latest || restoreDueDate ? dueDateBeforePaid : null),
        dueDateBeforePaid,
      },
    });
  }
}

/**
 * Links `ownerId`'s payments not on any bill yet that are occurrences of `seriesId` (it is the best
 * match among their active bills), plus `alsoIds` when they match. Returns how many were linked.
 */
async function linkOccurrences(db: DbLike, ownerId: string, seriesId: string, alsoIds: readonly string[] = []): Promise<number> {
  const all = await db.recurringSeries.findMany({
    where: { userId: ownerId, status: 'active' },
    select: { id: true, payeeKey: true, expectedAmountCents: true, amountToleranceCents: true, createdAt: true },
  });
  const series = all.find((s) => s.id === seriesId);
  if (!series) return 0;
  const candidates = await db.transaction.findMany({
    where: {
      AND: [
        ownedTransaction(ownerId),
        {
          ...usdOnly,
          recurringSeriesId: null,
          pending: false,
          amountCents: { gt: 0, gte: series.expectedAmountCents - series.amountToleranceCents, lte: series.expectedAmountCents + series.amountToleranceCents },
        },
      ],
    },
    select: paymentSelect,
  });
  const ids = candidates.filter((t) => (alsoIds.includes(t.id) ? seriesMatches(series, t) : pickSeries(all, t)?.id === seriesId)).map((t) => t.id);
  if (ids.length === 0) return 0;
  return (await db.transaction.updateMany({ where: { id: { in: ids }, recurringSeriesId: null }, data: { recurringSeriesId: seriesId } })).count;
}

/**
 * Recurring bills and subscriptions: each member's tracked bills (private until shared), the
 * deterministic detector's probable bills for them to confirm or dismiss, and which payments paid them.
 */
export class RecurringService {
  constructor(private readonly db: Db) {}

  /** The owner of a bill `viewer` may read (or change), or a 404/403 like other records. */
  private async authorize(viewer: Viewer, seriesId: string, action: 'read' | 'modify', claimedUserId?: string) {
    const s = await this.db.recurringSeries.findUnique({ where: { id: seriesId }, select: { userId: true, isShared: true, status: true } });
    const visible =
      s !== null &&
      (viewer.kind === 'apiKey'
        ? claimedUserId === undefined || claimedUserId === s.userId
        : s.userId === viewer.userId || (s.isShared && s.status === 'active'));
    if (!visible) throw new HttpError(404, 'Bill not found');
    if (action === 'modify') {
      if (viewer.kind === 'user' && claimedUserId !== undefined && claimedUserId !== viewer.userId) throw new HttpError(403, 'You can only change your own records');
      if (!canModify(viewer, s.userId)) throw new HttpError(403, 'Only its owner can change this bill');
    }
    return s;
  }

  private async view(seriesId: string, asOf: string): Promise<RecurringBillView> {
    return toView(await this.db.recurringSeries.findUniqueOrThrow({ where: { id: seriesId }, include: seriesInclude }), asOf);
  }

  /**
   * Bills `viewer` may see, soonest due first: their own, plus (household scope) what other members
   * shared. Their own dismissed suggestions are included only on request, after the bills.
   */
  async list(
    viewer: Viewer,
    q: { scope?: Scope; ownerId?: string; asOf?: string; includeDismissed?: boolean } = {},
    today: Date = new Date(),
  ): Promise<RecurringBillView[]> {
    const asOf = q.asOf ?? localIsoDay(today);
    const rows = await this.db.recurringSeries.findMany({
      where: { AND: [visibleSeries(viewer, q.scope ?? 'household', q.ownerId), q.includeDismissed ? {} : { status: 'active' }] },
      include: seriesInclude,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const rank = (s: SeriesRow) => (s.status === 'active' ? 0 : 1);
    return rows
      .sort((a, b) => rank(a) - rank(b) || (a.nextDueDate ?? '').localeCompare(b.nextDueDate ?? '') || a.payee.localeCompare(b.payee))
      .map((s) => toView(s, asOf));
  }

  /** The member's probable bills as of `asOf`: deterministic rules over their own payments (see detectRecurring). */
  async suggestions(userId: string, asOf: string): Promise<RecurringSuggestion[]> {
    const [txns, known, matches] = await Promise.all([
      this.db.transaction.findMany({
        where: {
          AND: [ownedTransaction(userId), { ...usdOnly, amountCents: { gt: 0 }, pending: false, recurringSeriesId: null, date: { gte: addDays(asOf, -DETECTION_LOOKBACK_DAYS), lte: asOf } }],
        },
        select: { ...paymentSelect, accountId: true, category: true, linkedDebtAccountId: true },
      }),
      this.db.recurringSeries.findMany({ where: { userId }, select: { payeeKey: true, expectedAmountCents: true, amountToleranceCents: true, status: true } }),
      debtPaymentMatches(this.db, [userId]),
    ]);
    // Payments on the member's debts (their saved payment text too) are tracked on Debt Payoff instead.
    const payments = txns.filter((t) => spendingExclusion(t, matches.get(userId)) === null);
    return detectRecurring(payments, asOf, known.map((k) => ({ ...k, status: k.status as RecurringStatus })));
  }

  /** Marks a payee or one of the member's payments recurring, linking the payments that match it. */
  async create(userId: string, input: SeriesCreateInput, today: Date = new Date()): Promise<RecurringBillView> {
    const parsed = seriesCreateSchema.parse(input);
    const asOf = localIsoDay(today);
    if (!(await this.db.user.findUnique({ where: { id: userId }, select: { id: true } }))) throw new HttpError(404, 'User not found');
    const tx = parsed.transactionId
      ? await this.db.transaction.findFirst({ where: { AND: [{ id: parsed.transactionId }, ownedTransaction(userId)] }, select: { ...paymentSelect, currency: true, recurringSeriesId: true } })
      : null;
    if (parsed.transactionId && !tx) throw new HttpError(404, 'Transaction not found');
    if (tx && tx.amountCents <= 0) throw new HttpError(400, 'Only payments (money out) can be marked recurring');
    if (tx && !isUsd(tx)) throw new HttpError(400, `Only payments in US dollars can be marked recurring; this one is in ${tx.currency}`);
    if (tx?.recurringSeriesId) throw new HttpError(409, 'This payment is already part of a recurring bill');

    const payee = parsed.payee ?? payeeOf(tx!);
    const key = payeeKey(payee);
    if (!key) throw new HttpError(400, 'Enter who the bill is paid to');
    const expectedAmountCents = parsed.expectedAmountCents ?? tx!.amountCents;
    const amountToleranceCents = parsed.amountToleranceCents ?? defaultToleranceCents(expectedAmountCents);
    const series = { payeeKey: key, expectedAmountCents, amountToleranceCents };
    if (tx && !seriesMatches(series, tx)) {
      throw new HttpError(400, `The payee and amount must match this payment: its merchant or description has to contain "${payee}", and the amount be within the difference allowed`);
    }
    const existing = await this.db.recurringSeries.findMany({ where: { userId, status: 'active', payeeKey: key }, select: { expectedAmountCents: true, amountToleranceCents: true } });
    if (existing.some((e) => Math.abs(e.expectedAmountCents - expectedAmountCents) <= Math.max(e.amountToleranceCents, amountToleranceCents))) {
      throw new HttpError(409, `You already track a bill for "${payee}" at about that amount`);
    }

    const seriesId = await this.db.$transaction(async (db) => {
      // Tracking a payee by hand replaces a suggestion for it that was dismissed.
      await db.recurringSeries.deleteMany({ where: { userId, payeeKey: key, status: 'dismissed' } });
      const row = await db.recurringSeries.create({
        data: { userId, payee, ...series, cadence: parsed.cadence, source: 'user', status: 'active', nextDueDate: parsed.nextDueDate, isShared: parsed.isShared ?? false },
      });
      await linkOccurrences(db, userId, row.id, tx ? [tx.id] : []);
      await refreshSeries(db, [row.id]);
      // A due date typed in wins over the one worked out from past payments (until the next payment).
      // Without one there is no earlier due date to put back or keep the day of, and with no payments either it is today.
      if (parsed.nextDueDate) await db.recurringSeries.update({ where: { id: row.id }, data: { nextDueDate: parsed.nextDueDate, dueDateBeforePaid: parsed.nextDueDate } });
      else await db.recurringSeries.updateMany({ where: { id: row.id, nextDueDate: null }, data: { nextDueDate: asOf } });
      return row.id;
    });
    return this.view(seriesId, asOf);
  }

  /** Changes a bill (owner only). A new cadence moves the next due date to one cadence after the last payment. */
  async update(viewer: Viewer, seriesId: string, changes: SeriesUpdateInput, claimedUserId?: string, today: Date = new Date()): Promise<RecurringBillView> {
    const s = await this.authorize(viewer, seriesId, 'modify', claimedUserId);
    if (s.status !== 'active') throw new HttpError(400, 'A dismissed suggestion cannot be changed; delete it to have it suggested again');
    const { payee, ...rest } = seriesUpdateSchema.parse(changes);
    const key = payee === undefined ? undefined : payeeKey(payee);
    await this.db.$transaction(async (db) => {
      const before = await db.recurringSeries.findUniqueOrThrow({ where: { id: seriesId }, select: { cadence: true, lastPaidDate: true, nextDueDate: true } });
      const cadence = rest.cadence ?? (before.cadence as RecurringCadence);
      const newCadence = cadence !== before.cadence;
      const nextDueDate = rest.nextDueDate ?? (newCadence && before.lastPaidDate ? addCadence(before.lastPaidDate, cadence) : undefined);
      // A newly typed due date is the one to keep if the bill's payments are removed. The edit dialog always sends one, so
      // one that didn't change wasn't typed. A new cadence starts over: the old due day says nothing about it.
      const typedDueDate = rest.nextDueDate !== before.nextDueDate ? rest.nextDueDate : undefined;
      const typed = newCadence || typedDueDate !== undefined ? { dueDateBeforePaid: rest.nextDueDate ?? null } : {};
      await db.recurringSeries.update({ where: { id: seriesId }, data: { ...rest, ...(payee === undefined ? {} : { payee, payeeKey: key }), nextDueDate, ...typed } });
      await linkOccurrences(db, s.userId, seriesId);
      // An edit removes no payment. If they are gone, their bank was disconnected, and the date before them may be years old.
      await refreshSeries(db, [seriesId], { restoreDueDate: false });
      // As in create, a typed due date wins over the one worked out from payments this edit linked (until the next payment).
      if (typedDueDate !== undefined) await db.recurringSeries.update({ where: { id: seriesId }, data: { nextDueDate: typedDueDate } });
    });
    return this.view(seriesId, localIsoDay(today));
  }

  /** Shares a bill with the household, or makes it private again. Owners only. */
  async setSharing(viewer: Viewer, seriesId: string, isShared: boolean, claimedUserId?: string) {
    const s = await this.authorize(viewer, seriesId, 'modify', claimedUserId);
    if (s.status !== 'active') throw new HttpError(400, 'Only tracked bills can be shared');
    await this.db.recurringSeries.update({ where: { id: seriesId }, data: { isShared } });
    return { id: seriesId, kind: 'recurringSeries' as const, userId: s.userId, isShared };
  }

  /**
   * Stops tracking a bill (its payments are kept, just no longer linked), or deletes a dismissed
   * suggestion so it can be suggested again. Owners only.
   */
  async remove(viewer: Viewer, seriesId: string, claimedUserId?: string): Promise<void> {
    await this.authorize(viewer, seriesId, 'modify', claimedUserId);
    await this.db.recurringSeries.deleteMany({ where: { id: seriesId } });
  }

  private async suggestion(userId: string, key: string, asOf: string): Promise<RecurringSuggestion> {
    const found = (await this.suggestions(userId, asOf)).find((s) => s.key === key);
    if (!found) throw new HttpError(404, 'That suggestion is no longer offered; reload to see the current ones');
    return found;
  }

  /** Confirms a probable bill: it becomes a tracked bill with the payments it was found in. */
  async confirm(userId: string, input: SuggestionActionInput, today: Date = new Date()): Promise<RecurringBillView> {
    const { key, asOf = localIsoDay(today), isShared = false } = suggestionActionSchema.parse(input);
    const s = await this.suggestion(userId, key, asOf);
    const seriesId = await this.db.$transaction(async (db) => {
      const row = await db.recurringSeries.create({
        data: {
          userId, payee: s.payee, payeeKey: s.payeeKey, cadence: s.cadence, expectedAmountCents: s.expectedAmountCents,
          amountToleranceCents: s.amountToleranceCents, source: 'detected', status: 'active', isShared,
        },
      });
      await linkOccurrences(db, userId, row.id, s.transactionIds);
      // The payments set the next due date. The suggested one isn't stored before them: worked out from them, it is no known due day.
      await refreshSeries(db, [row.id]);
      await db.recurringSeries.updateMany({ where: { id: row.id, nextDueDate: null }, data: { nextDueDate: s.nextDueDate } });
      return row.id;
    });
    return this.view(seriesId, asOf);
  }

  /** Dismisses a probable bill: the detector never offers that payee again (until the dismissal is deleted). */
  async dismiss(userId: string, input: SuggestionActionInput, today: Date = new Date()): Promise<RecurringBillView> {
    const { key, asOf = localIsoDay(today) } = suggestionActionSchema.parse(input);
    const s = await this.suggestion(userId, key, asOf);
    const row = await this.db.recurringSeries.create({
      data: {
        userId, payee: s.payee, payeeKey: s.payeeKey, cadence: s.cadence, expectedAmountCents: s.expectedAmountCents,
        amountToleranceCents: s.amountToleranceCents, source: 'detected', status: 'dismissed', nextDueDate: null,
      },
    });
    return this.view(row.id, asOf);
  }

  /**
   * A purchase logged by hand pays a bill like a synced one: links it when it is an occurrence of one of
   * the owner's bills. Returns that bill, or null.
   */
  async matchPayment(userId: string, transactionId: string): Promise<{ id: string; cadence: RecurringCadence } | null> {
    return this.db.$transaction(async (db) => {
      const tx = await db.transaction.findUnique({ where: { id: transactionId }, select: { ...paymentSelect, pending: true, recurringSeriesId: true } });
      if (!tx || tx.pending || tx.recurringSeriesId) return null;
      const seriesId = (await loadRecurringMatcher(db, userId))(tx);
      if (!seriesId) return null;
      await db.transaction.updateMany({ where: { id: transactionId, recurringSeriesId: null }, data: { recurringSeriesId: seriesId } });
      await refreshSeries(db, [seriesId]);
      const s = await db.recurringSeries.findUniqueOrThrow({ where: { id: seriesId }, select: { id: true, cadence: true } });
      return { id: s.id, cadence: s.cadence as RecurringCadence };
    });
  }
}
