import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { Db } from '../db.js';
import { isOwnCharge, matchKey, RULE_FIELDS, type RuleField } from '../domain/categorization.js';
import { isUsd, usdOnly } from '../domain/currency.js';
import { type DebtLinkSource, MAX_TOLERANCE_CENTS, paidOffChange, paymentCents, pickDebtLinkRule } from '../domain/debtPayments.js';
import { ownedAccount, type Viewer } from '../domain/ownership.js';
import { localIsoDay } from '../domain/spending.js';
import { DEBT_ACCOUNT_TYPES, MANUAL_PROVIDER } from '../domain/types.js';
import { HttpError } from './connectionService.js';
import type { RecordsService, TransactionView } from './recordsService.js';

/** The app's client, or the client inside an interactive transaction (sync writes through one). */
type DbLike = Db | Prisma.TransactionClient;
type Tx = Prisma.TransactionClient;

const MAX_STORED_CENTS = 2_147_483_647;
/** Attempts at a conditional balance update before giving up on a debt that keeps changing underneath. */
const MAX_UPDATE_ATTEMPTS = 5;
const id = z.string().min(1).max(64);
const isDuplicate = (err: unknown) => (err as { code?: string } | null)?.code === 'P2002';

const ruleFields = {
  pattern: z.string().trim().min(1, 'Enter the text to look for').max(80),
  field: z.enum(RULE_FIELDS),
  /** The usual payment; null = any amount. */
  amountCents: z.number().int().min(1).max(MAX_STORED_CENTS).nullable(),
  amountToleranceCents: z.number().int().min(0).max(MAX_TOLERANCE_CENTS),
};

export const debtLinkRuleCreateSchema = z.object({
  debtAccountId: id,
  pattern: ruleFields.pattern,
  field: ruleFields.field.default('any'),
  amountCents: ruleFields.amountCents.optional(),
  amountToleranceCents: ruleFields.amountToleranceCents.optional(),
});
export type DebtLinkRuleCreateInput = z.input<typeof debtLinkRuleCreateSchema>;

/** A rule saved along with a link: it links future payments like this one to the same debt. */
const linkRuleSchema = debtLinkRuleCreateSchema.omit({ debtAccountId: true });
export type DebtLinkRuleFromLink = z.input<typeof linkRuleSchema>;

export const debtLinkSchema = z
  .object({
    /** One of the owner's open debts, or null to unlink. */
    debtAccountId: id.nullable(),
    /** Also save a rule linking future synced payments like this one to the same debt (in the same transaction). */
    rule: linkRuleSchema.optional(),
  })
  .refine((b) => b.rule === undefined || b.debtAccountId !== null, 'A rule needs the debt to link payments to');
export type DebtLinkInput = z.input<typeof debtLinkSchema>;

export const debtLinkRuleUpdateSchema = z.object({
  debtAccountId: id.optional(),
  pattern: ruleFields.pattern.optional(),
  field: ruleFields.field.optional(),
  amountCents: ruleFields.amountCents.optional(),
  amountToleranceCents: ruleFields.amountToleranceCents.optional(),
});
export type DebtLinkRuleUpdateInput = z.infer<typeof debtLinkRuleUpdateSchema>;

export interface DebtLinkRuleView {
  id: string;
  userId: string;
  debtAccountId: string;
  debtName: string;
  field: RuleField;
  pattern: string;
  /** The usual payment in cents; null = any amount. */
  amountCents: number | null;
  amountToleranceCents: number;
  createdAt: string;
  updatedAt: string;
}

const ruleInclude = { debtAccount: { select: { name: true } } } as const;
type RuleRow = Prisma.DebtLinkRuleGetPayload<{ include: typeof ruleInclude }>;

function toRuleView({ debtAccount, patternKey: _key, ...r }: RuleRow): DebtLinkRuleView {
  return { ...r, field: r.field as RuleField, debtName: debtAccount.name, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() };
}

/** A new rule's row: `rule` already parsed (or parseable) by `linkRuleSchema`. */
function ruleData(userId: string, debtAccountId: string, rule: DebtLinkRuleFromLink) {
  const parsed = linkRuleSchema.parse(rule);
  return {
    userId,
    debtAccountId,
    field: parsed.field,
    pattern: parsed.pattern,
    patternKey: matchKey(parsed.pattern),
    amountCents: parsed.amountCents ?? null,
    amountToleranceCents: parsed.amountToleranceCents ?? 0,
  };
}

const duplicateRule = (pattern: string) => new HttpError(409, `You already have a payment rule for "${pattern.trim()}"`);

/** A debt a payment can be linked to. */
export interface LinkableDebt {
  id: string;
  /** Added by hand: linking a payment lowers its balance (a bank reports its own debts' balances). */
  isManual: boolean;
  /** The day its balance was last typed in (YYYY-MM-DD): that balance already reflects earlier payments. */
  balanceTypedOn: string;
}

/** The day a manual debt's balance was last typed in: when it was corrected, or else when it was added. */
const balanceTypedOn = (a: { createdAt: Date; balanceTypedAt: Date | null }) => localIsoDay(a.balanceTypedAt ?? a.createdAt);

/** One of `ownerId`'s open debts, or null. */
export async function ownOpenDebt(db: DbLike, ownerId: string, debtAccountId: string): Promise<LinkableDebt | null> {
  const row = await db.account.findFirst({
    where: { AND: [{ id: debtAccountId }, ownedAccount(ownerId), { isClosed: false, type: { in: [...DEBT_ACCOUNT_TYPES] } }] },
    select: { id: true, createdAt: true, balanceTypedAt: true, connection: { select: { provider: true } } },
  });
  return row ? { id: row.id, isManual: row.connection.provider === MANUAL_PROVIDER, balanceTypedOn: balanceTypedOn(row) } : null;
}

/**
 * Changes a debt added by hand by `deltaCents` (negative pays it down, never below 0) and appends a
 * BalanceSnapshot read back from the written row. The write is conditional on the balance it read, so
 * a concurrent change is retried rather than overwritten. Returns the change actually made.
 */
async function adjustManualBalance(tx: Tx, accountId: string, deltaCents: number, now: Date): Promise<number> {
  for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
    const a = await tx.account.findUniqueOrThrow({ where: { id: accountId }, select: { currentBalanceCents: true, paidOffAt: true } });
    const before = a.currentBalanceCents ?? 0;
    const after = deltaCents < 0 ? (before > 0 ? Math.max(0, before + deltaCents) : before) : Math.min(MAX_STORED_CENTS, before + deltaCents);
    if (after === before) return 0;
    const { count } = await tx.account.updateMany({
      where: { id: accountId, currentBalanceCents: a.currentBalanceCents },
      data: { currentBalanceCents: after, balanceAsOf: now, paidOffAt: paidOffChange(before, after, a.paidOffAt, now) },
    });
    if (count === 0) continue;
    const row = await tx.account.findUniqueOrThrow({ where: { id: accountId }, select: { currentBalanceCents: true, creditLimitCents: true } });
    await tx.balanceSnapshot.create({ data: { accountId, currentCents: row.currentBalanceCents, limitCents: row.creditLimitCents, capturedAt: now } });
    return after - before;
  }
  throw new HttpError(409, 'This debt was changed by another request; try again');
}

/**
 * Links a payment to a debt (it must not be linked yet). On a debt added by hand the payment comes
 * off the balance, never below 0, and the amount taken off is kept on the transaction so unlinking
 * can put it back. A rule leaves the balance alone when it already reflects the payment: one dated
 * before the day the balance was last typed in (`debtLinkAppliedCents` null), or one that came off it
 * before its bank was removed and added again (`debtLinkAppliedCents` as it was). So does a payment in
 * another currency, since that balance is in US dollars (`debtLinkAppliedCents` null). False when it isn't
 * a payment toward that debt or something linked it first.
 */
export async function linkPayment(
  tx: Tx,
  payment: { id: string; amountCents: number; currency: string; accountId: string | null; date: string },
  debt: LinkableDebt,
  source: DebtLinkSource,
  ruleId: string | null,
  now: Date,
): Promise<boolean> {
  const paid = paymentCents(payment, debt.id);
  if (paid === null) return false;
  const { count } = await tx.transaction.updateMany({
    where: { id: payment.id, linkedDebtAccountId: null },
    data: { linkedDebtAccountId: debt.id, debtLinkSource: source, debtLinkRuleId: ruleId, debtLinkedAt: now, debtLinkAppliedCents: 0 },
  });
  if (count === 0) return false;
  if (debt.isManual) {
    if (!isUsd(payment)) {
      await tx.transaction.update({ where: { id: payment.id }, data: { debtLinkAppliedCents: null } });
      return true;
    }
    if (source === 'rule') {
      const counted = await takeRemovedPayment(tx, debt.id, payment);
      if (counted || payment.date < debt.balanceTypedOn) {
        await tx.transaction.update({ where: { id: payment.id }, data: { debtLinkAppliedCents: counted?.appliedCents ?? null } });
        return true;
      }
    }
    const change = await adjustManualBalance(tx, debt.id, -paid, now);
    if (change !== 0) await tx.transaction.update({ where: { id: payment.id }, data: { debtLinkAppliedCents: -change } });
  }
  return true;
}

/**
 * Call before deleting a bank: remembers which of its payments were linked to debts added by hand.
 * Those balances keep what the payments took off, so a rule must not take it off again if the bank is
 * added back and imports them under new ids.
 */
export async function rememberRemovedPayments(tx: Tx, connectionId: string): Promise<void> {
  const rows = await tx.transaction.findMany({
    where: { ...usdOnly, account: { connectionId }, linkedDebt: { connection: { provider: MANUAL_PROVIDER } } },
    select: { linkedDebtAccountId: true, date: true, amountCents: true, debtLinkAppliedCents: true },
  });
  await tx.removedDebtPayment.createMany({
    data: rows.map((r) => ({ debtAccountId: r.linkedDebtAccountId!, date: r.date, amountCents: r.amountCents, appliedCents: r.debtLinkAppliedCents })),
  });
}

/** The remembered payment `payment` is a re-import of, or null. Each one stands for a single payment, so it is used up. */
async function takeRemovedPayment(tx: Tx, debtAccountId: string, payment: { date: string; amountCents: number }) {
  const found = await tx.removedDebtPayment.findFirst({
    where: { debtAccountId, date: payment.date, amountCents: payment.amountCents },
    orderBy: { id: 'asc' },
  });
  if (found) await tx.removedDebtPayment.delete({ where: { id: found.id } });
  return found;
}

const linkSelect = {
  date: true, pending: true, accountId: true, amountCents: true,
  linkedDebtAccountId: true, debtLinkSource: true, debtLinkedAt: true, debtLinkAppliedCents: true,
  linkedDebt: { select: { createdAt: true, balanceTypedAt: true, connection: { select: { provider: true } } } },
} as const;
type LinkRow = Prisma.TransactionGetPayload<{ select: typeof linkSelect }>;

/**
 * Whether a manual debt's balance was typed in again after this linked payment and so already
 * reflects it: that balance stands, whatever then happens to the payment. Not so for a payment
 * linked by hand after the balance was typed in, which did come off it, nor for a pending one, which
 * may post with a later date and then count.
 */
function typedBalanceReflects(row: LinkRow): boolean {
  const debt = row.linkedDebt;
  if (!debt?.balanceTypedAt || row.pending || row.date >= balanceTypedOn(debt)) return false;
  // A rule never takes such a payment off the balance typed in; a link by hand does if it came later.
  return row.debtLinkSource === 'rule' || (row.debtLinkedAt !== null && row.debtLinkedAt < debt.balanceTypedAt);
}

/**
 * Unlinks a payment, putting back what it took off a manual debt's balance (with a new snapshot)
 * unless a balance typed in since already reflects it. `source` "user" records that the owner
 * unlinked it, so rules never link it again; null (the payment is going away, or is no longer a
 * payment) lets them.
 */
export async function unlinkPayment(tx: Tx, transactionId: string, now: Date, source: 'user' | null): Promise<void> {
  const row = await tx.transaction.findUnique({ where: { id: transactionId }, select: linkSelect });
  if (!row) return;
  if (row.linkedDebtAccountId === null) {
    if (source !== null) await tx.transaction.update({ where: { id: transactionId }, data: { debtLinkSource: source } });
    return;
  }
  const { count } = await tx.transaction.updateMany({
    where: { id: transactionId, linkedDebtAccountId: row.linkedDebtAccountId },
    data: { linkedDebtAccountId: null, debtLinkSource: source, debtLinkRuleId: null, debtLinkAppliedCents: null, debtLinkedAt: null },
  });
  const applied = row.debtLinkAppliedCents ?? 0;
  if (count === 0 || applied === 0 || row.linkedDebt?.connection.provider !== MANUAL_PROVIDER) return;
  // Unlinked by hand, a pending payment won't count once it posts: rules leave it alone.
  if (typedBalanceReflects(source === 'user' ? { ...row, pending: false } : row)) return;
  await adjustManualBalance(tx, row.linkedDebtAccountId, applied, now);
}

/**
 * Clears links that name the account the charge itself is on, saved before they were refused: the
 * purchase stays, as spending. Only synced accounts have transactions, so no balance added by hand
 * moves. The source goes too, so a rule for another debt may still link the charge.
 */
export async function clearOwnChargeLinks(tx: Tx, accountIds: Iterable<string>): Promise<void> {
  for (const accountId of accountIds) {
    await tx.transaction.updateMany({
      where: { accountId, linkedDebtAccountId: accountId, amountCents: { gt: 0 } },
      data: { linkedDebtAccountId: null, debtLinkSource: null, debtLinkRuleId: null, debtLinkAppliedCents: null, debtLinkedAt: null },
    });
  }
}

/**
 * Moves a linked payment to a new amount, keeping its link: on a debt added by hand, the difference
 * comes off the balance or goes back on (never below 0). It is unlinked when the new amount is no
 * longer a payment. The balance stays when it doesn't count the payment (null applied) or was typed in
 * since and already reflects it. Call before the new amount is written, but after the date and pending
 * status it came with; does nothing when the amount hasn't changed.
 */
export async function changeLinkedAmount(tx: Tx, transactionId: string, amountCents: number, now: Date): Promise<void> {
  const row = await tx.transaction.findUnique({ where: { id: transactionId }, select: linkSelect });
  if (!row || row.linkedDebtAccountId === null || row.amountCents === amountCents) return;
  const paid = paymentCents({ amountCents, accountId: row.accountId }, row.linkedDebtAccountId);
  if (paid === null) return unlinkPayment(tx, transactionId, now, null);
  const applied = row.debtLinkAppliedCents;
  if (applied === null || row.linkedDebt?.connection.provider !== MANUAL_PROVIDER || typedBalanceReflects(row)) return;
  const change = await adjustManualBalance(tx, row.linkedDebtAccountId, applied - paid, now);
  if (change !== 0) await tx.transaction.update({ where: { id: transactionId }, data: { debtLinkAppliedCents: applied - change } });
}

export interface AutoLink {
  ruleId: string;
  debt: LinkableDebt;
}

/**
 * Loads `userId`'s payment rules (those for their open debts) and returns the function sync uses on
 * each incoming payment: the debt the matching rule links it to, or null. Deterministic text and
 * amount matching only.
 */
export async function loadAutoLinker(
  db: DbLike,
  userId: string,
): Promise<(tx: { description: string; merchantName: string | null; amountCents: number; accountId: string | null }) => AutoLink | null> {
  const rules = await db.debtLinkRule.findMany({
    where: { userId, debtAccount: { AND: [ownedAccount(userId), { isClosed: false }] } },
    select: {
      id: true, field: true, patternKey: true, amountCents: true, amountToleranceCents: true, createdAt: true, debtAccountId: true,
      debtAccount: { select: { createdAt: true, balanceTypedAt: true, connection: { select: { provider: true } } } },
    },
  });
  if (rules.length === 0) return () => null;
  return (tx) => {
    const rule = pickDebtLinkRule(rules, tx);
    if (!rule) return null;
    const { debtAccount } = rule;
    const isManual = debtAccount.connection.provider === MANUAL_PROVIDER;
    return { ruleId: rule.id, debt: { id: rule.debtAccountId, isManual, balanceTypedOn: balanceTypedOn(debtAccount) } };
  };
}

/**
 * Linking payments (synced or logged by hand) to debts, and each member's rules that link future
 * synced payments automatically. Only the owner of a payment links it, and only to their own debts;
 * rules are private to their owner.
 */
export class DebtPaymentService {
  constructor(
    private readonly db: Db,
    private readonly records: RecordsService,
  ) {}

  /**
   * Links a transaction to one of its owner's debts, moves it to another, or unlinks it (null). A
   * linked payment is a debt payment: it never counts toward a category, and on a debt added by hand
   * it lowers the balance (unless it is in another currency). A rule never relinks a payment its owner linked or unlinked by hand.
   */
  async link(viewer: Viewer, transactionId: string, input: DebtLinkInput, claimedUserId?: string, now: Date = new Date()): Promise<TransactionView> {
    const { debtAccountId, rule } = debtLinkSchema.parse(input);
    const ownerId = await this.records.authorize(viewer, 'transaction', transactionId, 'modify', claimedUserId);
    const debt = debtAccountId === null ? null : await ownOpenDebt(this.db, ownerId, debtAccountId);
    if (debtAccountId !== null && !debt) throw new HttpError(404, 'Debt not found');
    const payment = await this.db.transaction.findUniqueOrThrow({
      where: { id: transactionId },
      select: { id: true, amountCents: true, currency: true, accountId: true, date: true, linkedDebtAccountId: true },
    });
    if (debt && isOwnCharge(payment, debt.id)) {
      throw new HttpError(400, 'This is a charge on that debt, not a payment to it. Link the payment from the account it was paid from, or the payment the debt received');
    }
    if (debt && paymentCents(payment, debt.id) === null) {
      throw new HttpError(400, 'Only payments can be linked to a debt: money out of an account, or a payment the debt itself received');
    }

    try {
      // One transaction: the rule, the link and the balance it lowers are all saved, or none are.
      await this.db.$transaction(async (tx) => {
        if (rule && debt) await tx.debtLinkRule.create({ data: ruleData(ownerId, debt.id, rule) });
        await tx.transaction.update({ where: { id: transactionId }, data: { userId: ownerId } });
        if (debt && payment.linkedDebtAccountId === debt.id) {
          // Already linked there: it is now the owner's choice, so rules leave it alone. If the balance
          // was typed in since and reflects the payment, record that it doesn't count it: the source and
          // link date no longer tell once a rule's link becomes the owner's.
          const row = await tx.transaction.findUniqueOrThrow({ where: { id: transactionId }, select: linkSelect });
          await tx.transaction.update({
            where: { id: transactionId },
            data: { debtLinkSource: 'user', debtLinkRuleId: null, ...(typedBalanceReflects(row) ? { debtLinkAppliedCents: null } : {}) },
          });
          return;
        }
        await unlinkPayment(tx, transactionId, now, 'user');
        if (debt && !(await linkPayment(tx, payment, debt, 'user', null, now))) {
          throw new HttpError(409, 'This payment was linked by another request; try again');
        }
      });
    } catch (err) {
      if (rule && isDuplicate(err)) throw duplicateRule(rule.pattern);
      throw err;
    }
    const [view] = await this.records.listTransactions(viewer, { transactionId, limit: 1 });
    if (!view) throw new HttpError(404, 'Transaction not found');
    return view;
  }

  /** The owner of a rule `viewer` may change, or a 404: rules are never visible to anyone else. */
  private async authorizeRule(viewer: Viewer, ruleId: string, claimedUserId?: string): Promise<string> {
    const rule = await this.db.debtLinkRule.findUnique({ where: { id: ruleId }, select: { userId: true } });
    const allowed =
      rule !== null &&
      (viewer.kind === 'apiKey' ? claimedUserId === undefined || claimedUserId === rule.userId : viewer.userId === rule.userId);
    if (!allowed) throw new HttpError(404, 'Rule not found');
    if (viewer.kind === 'user' && claimedUserId !== undefined && claimedUserId !== viewer.userId) {
      throw new HttpError(403, 'You can only change your own records');
    }
    return rule.userId;
  }

  private async requireOwnDebt(ownerId: string, debtAccountId: string) {
    if (!(await ownOpenDebt(this.db, ownerId, debtAccountId))) throw new HttpError(404, 'Debt not found');
  }

  /** The viewer's own payment rules (APP_API_KEY: everyone's, or `ownerId`'s). Never another member's. */
  async listRules(viewer: Viewer, ownerId?: string): Promise<DebtLinkRuleView[]> {
    if (viewer.kind === 'user' && ownerId !== undefined && ownerId !== viewer.userId) {
      throw new HttpError(403, 'Payment rules are private to their owner');
    }
    const userId = viewer.kind === 'user' ? viewer.userId : ownerId;
    const rows = await this.db.debtLinkRule.findMany({
      where: userId === undefined ? {} : { userId },
      include: ruleInclude,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toRuleView);
  }

  async createRule(userId: string, input: DebtLinkRuleCreateInput): Promise<DebtLinkRuleView> {
    const parsed = debtLinkRuleCreateSchema.parse(input);
    if (!(await this.db.user.findUnique({ where: { id: userId }, select: { id: true } }))) throw new HttpError(404, 'User not found');
    await this.requireOwnDebt(userId, parsed.debtAccountId);
    try {
      const row = await this.db.debtLinkRule.create({ data: ruleData(userId, parsed.debtAccountId, parsed), include: ruleInclude });
      return toRuleView(row);
    } catch (err) {
      if (isDuplicate(err)) throw duplicateRule(parsed.pattern);
      throw err;
    }
  }

  async updateRule(viewer: Viewer, ruleId: string, changes: DebtLinkRuleUpdateInput, claimedUserId?: string): Promise<DebtLinkRuleView> {
    const ownerId = await this.authorizeRule(viewer, ruleId, claimedUserId);
    const { pattern, ...rest } = debtLinkRuleUpdateSchema.parse(changes);
    if (rest.debtAccountId !== undefined) await this.requireOwnDebt(ownerId, rest.debtAccountId);
    try {
      const row = await this.db.debtLinkRule.update({
        where: { id: ruleId },
        data: { ...rest, ...(pattern === undefined ? {} : { pattern, patternKey: matchKey(pattern) }) },
        include: ruleInclude,
      });
      return toRuleView(row);
    } catch (err) {
      if (isDuplicate(err)) throw duplicateRule(pattern ?? '');
      throw err;
    }
  }

  /** Deletes a rule. Payments it already linked stay linked. */
  async deleteRule(viewer: Viewer, ruleId: string, claimedUserId?: string): Promise<void> {
    await this.authorizeRule(viewer, ruleId, claimedUserId);
    await this.db.debtLinkRule.deleteMany({ where: { id: ruleId } });
  }
}
