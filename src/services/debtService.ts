import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import type { Prisma } from '@prisma/client';
import { API_KEY_VIEWER, ownedAccount, type Scope, type Viewer, visibleAccounts } from '../domain/ownership.js';
import { DEBT_ACCOUNT_TYPES, MANUAL_INSTITUTION_NAME, MANUAL_PROVIDER, type AccountType, type NormalizedApr } from '../domain/types.js';
import { parseAprs } from '../domain/aprs.js';
import { isUsd } from '../domain/currency.js';
import { cycleStatus, isPaidOff, linkedPayments } from '../domain/debtPayments.js';
import { localIsoDay } from '../domain/spending.js';

export type TermSource = 'provider' | 'manual' | null;

export interface DebtView {
  accountId: string;
  /** Owner of the debt. Only they can change it or its sharing. */
  userId: string;
  ownerDisplayName: string;
  /** Shared with the household on its own (the owner's switch). */
  isShared: boolean;
  /** Shared because its whole bank is shared. */
  connectionShared: boolean;
  connectionId: string;
  institutionName: string;
  connectionStatus: string;
  name: string;
  mask: string | null;
  type: AccountType;
  /** ISO code of every amount here. A debt in anything but USD is listed, but left out of totals, minimums and plans. */
  currency: string;
  balanceOwedCents: number | null;
  creditLimitCents: number | null;
  balanceAsOf: Date | null;
  aprBps: number | null;
  aprSource: TermSource;
  /** The APRs the bank reports for separate balances. A typed APR (`aprSource` manual) replaces them in the payoff plan and the simulation. */
  aprs: NormalizedApr[];
  minimumPaymentCents: number | null;
  minimumPaymentSource: TermSource;
  nextPaymentDueDate: string | null;
  dueDateSource: TermSource;
  /** The user's recurring "due on the Nth" rule, as entered. `nextPaymentDueDate` may clamp it (31 → 30). */
  manualPaymentDueDay: number | null;
  lastStatementBalanceCents: number | null;
  isOverdue: boolean | null;
  /** Added by hand rather than reported by a bank: its balance is typed in, and it can be deleted. */
  isManual: boolean;
  /** Text in the bank description of payments on this debt; matching transactions aren't counted as spending. */
  paymentMatch: string | null;
  /** Fields the payoff planner needs but nobody has filled in yet, so prompt the user. */
  missing: Array<'apr' | 'minimumPayment' | 'dueDate'>;
  /** When the balance reached 0, while it still owes nothing; null otherwise. */
  paidOffAt: Date | null;
  /** Its balance reached 0 and it owes nothing: its minimum rolls on to the next debt in the payoff plan. */
  paidOff: boolean;
  /** The payment cycle today falls in (the month up to the due date, or the calendar month), YYYY-MM-DD. */
  cycleStart: string;
  cycleEnd: string;
  /** Payments linked to this debt, dated within the cycle. */
  paidThisCycleCents: number;
  /** At least the minimum (or anything, with no minimum known) was paid this cycle, or nothing is owed after paying. */
  paidThisCycle: boolean;
  /** Set when somebody else pays this debt and the owner only cosigned it: listed, but left out of totals, minimums and payoff plans. */
  responsibility: { paidBy: string } | null;
}

/** A debt the household pays itself, not one somebody else pays. */
export const paidByHousehold = (d: Pick<DebtView, 'responsibility'>) => d.responsibility === null;

/** A debt that goes into dollar totals and payoff plans: the household pays it, and it is in US dollars. */
export const countsInTotals = (d: Pick<DebtView, 'responsibility' | 'currency'>) => paidByHousehold(d) && isUsd(d);

export interface ManualTermsInput {
  aprBps?: number | null;
  minimumPaymentCents?: number | null;
  paymentDueDay?: number | null;
  paymentMatch?: string | null;
  notes?: string | null;
}

export interface ManualDebtInput extends ManualTermsInput {
  /** Private unless the owner shares it with the household. */
  isShared?: boolean;
  name: string;
  type: 'loan' | 'credit';
  subtype?: string | null;
  balanceCents: number;
  creditLimitCents?: number | null;
}

export interface ManualDebtChanges {
  name?: string;
  balanceCents?: number;
  creditLimitCents?: number | null;
}

/**
 * Next occurrence of a "due on the Nth" rule, clamped to short months (31st → Feb 28/29).
 * Counted from the local day, as payment cycles are. UTC below is only for calendar arithmetic.
 */
export function nextDueDateFromDay(day: number, today: Date = new Date()): string {
  const y = today.getFullYear();
  const m = today.getMonth();
  // Date.UTC normalizes month overflow (month 12 → next January), so year rollover is free.
  const clamp = (year: number, month: number) => Math.min(day, new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  const todayUtc = Date.UTC(y, m, today.getDate());
  let candidate = Date.UTC(y, m, clamp(y, m));
  if (candidate < todayUtc) candidate = Date.UTC(y, m + 1, clamp(y, m + 1));
  return new Date(candidate).toISOString().slice(0, 10);
}

function pick<T>(manual: T | null | undefined, provider: T | null | undefined): [T | null, TermSource] {
  if (manual !== null && manual !== undefined) return [manual, 'manual'];
  if (provider !== null && provider !== undefined) return [provider, 'provider'];
  return [null, null];
}

/** Read model for the debt dashboard: provider data merged with the user's manual entries. */
export class DebtService {
  constructor(private readonly db: Db) {}

  /** `userId`'s open debts that `viewer` may see: all of them for the owner and APP_API_KEY, only shared ones for anyone else. */
  listDebts(userId: string, today: Date = new Date(), viewer: Viewer = API_KEY_VIEWER): Promise<DebtView[]> {
    return this.query(visibleAccounts(viewer, 'household', userId), today);
  }

  /** Every open debt `viewer` may see: their own, plus (household scope) what other members shared. */
  listVisibleDebts(viewer: Viewer, scope: Scope, today: Date = new Date()): Promise<DebtView[]> {
    return this.query(visibleAccounts(viewer, scope), today);
  }

  private async query(visible: Prisma.AccountWhereInput, today: Date): Promise<DebtView[]> {
    const day = localIsoDay(today);
    // A cycle never reaches back further than this (a due date long past starts the cycle after it).
    const since = localIsoDay(new Date(today.getTime() - PAYMENT_LOOKBACK_DAYS * 86_400_000));
    const accounts = await this.db.account.findMany({
      where: { AND: [visible, { isClosed: false, type: { in: [...DEBT_ACCOUNT_TYPES] } }] },
      include: {
        connection: { include: { user: { select: { displayName: true } } } },
        debtProfile: true,
        manualDebtTerms: true,
        debtResponsibility: { select: { paidBy: true } },
        linkedPayments: { where: { date: { gte: since } }, select: { amountCents: true, currency: true, accountId: true, date: true } },
      },
      orderBy: [{ currentBalanceCents: 'desc' }],
    });

    return accounts.map((a) => {
      const p = a.debtProfile;
      const m = a.manualDebtTerms;
      const [aprBps, aprSource] = pick(m?.aprBps, p?.aprBps);
      const [minimumPaymentCents, minimumPaymentSource] = pick(m?.minimumPaymentCents, p?.minimumPaymentCents);
      const [nextPaymentDueDate, dueDateSource] = pick(
        m?.paymentDueDay ? nextDueDateFromDay(m.paymentDueDay, today) : null,
        p?.nextPaymentDueDate,
      );
      const missing: DebtView['missing'] = [];
      if (aprBps === null) missing.push('apr');
      if (minimumPaymentCents === null) missing.push('minimumPayment');
      if (nextPaymentDueDate === null) missing.push('dueDate');
      const payments = linkedPayments(a.linkedPayments.filter((t) => t.currency === a.currency), a.id);
      const manualPaymentDueDay = m?.paymentDueDay ?? null;
      const cycle = cycleStatus({ nextPaymentDueDate, manualPaymentDueDay, minimumPaymentCents, balanceOwedCents: a.currentBalanceCents }, payments, day);
      const paidOff = isPaidOff({ paidOffAt: a.paidOffAt, balanceOwedCents: a.currentBalanceCents });

      return {
        accountId: a.id,
        userId: a.userId ?? a.connection.userId,
        ownerDisplayName: a.connection.user.displayName,
        isShared: a.isShared,
        connectionShared: a.connection.isShared,
        connectionId: a.connectionId,
        institutionName: a.connection.institutionName,
        connectionStatus: a.connection.status,
        name: a.name,
        mask: a.mask,
        type: a.type as AccountType,
        currency: a.currency,
        balanceOwedCents: a.currentBalanceCents,
        creditLimitCents: a.creditLimitCents,
        balanceAsOf: a.balanceAsOf,
        aprBps,
        aprSource,
        aprs: parseAprs(p?.aprsJson),
        minimumPaymentCents,
        minimumPaymentSource,
        nextPaymentDueDate,
        dueDateSource,
        manualPaymentDueDay,
        lastStatementBalanceCents: p?.lastStatementBalanceCents ?? null,
        isOverdue: p?.isOverdue ?? null,
        isManual: a.connection.provider === MANUAL_PROVIDER,
        paymentMatch: m?.paymentMatch ?? null,
        missing,
        paidOffAt: paidOff ? a.paidOffAt : null,
        paidOff,
        cycleStart: cycle.start,
        cycleEnd: cycle.end,
        paidThisCycleCents: cycle.paidThisCycleCents,
        paidThisCycle: cycle.paidThisCycle,
        responsibility: a.debtResponsibility,
      };
    });
  }

  /** Null unless the account is `userId`'s. */
  async setManualTerms(userId: string, accountId: string, input: ManualTermsInput) {
    const account = await this.db.account.findFirst({ where: { AND: [{ id: accountId }, ownedAccount(userId)] } });
    if (!account) return null;
    return this.db.manualDebtTerms.upsert({
      where: { accountId },
      create: { accountId, ...input },
      update: input,
    });
  }

  /** Records who pays a debt `userId` only cosigned, or clears it (null). Null unless it is `userId`'s open debt. */
  async setResponsibility(userId: string, accountId: string, paidBy: string | null, now: Date = new Date()): Promise<DebtView | null> {
    if (!(await this.getDebt(userId, accountId, now))) return null;
    if (paidBy === null) await this.db.debtResponsibility.deleteMany({ where: { accountId } });
    else await this.db.debtResponsibility.upsert({ where: { accountId }, create: { accountId, paidBy }, update: { paidBy } });
    return this.getDebt(userId, accountId, now);
  }

  /**
   * Adds a debt no bank reports (an IRS plan, a private lender). It goes under the user's one
   * "Added by hand" connection, created on first use. Null when the user doesn't exist.
   */
  async addManualDebt(userId: string, input: ManualDebtInput, now: Date = new Date()): Promise<DebtView | null> {
    if (!(await this.db.user.findUnique({ where: { id: userId } }))) return null;
    const { name, type, subtype, balanceCents, creditLimitCents, isShared, ...terms } = input;
    const hasTerms = Object.values(terms).some((v) => v !== null && v !== undefined);

    const account = await this.db.$transaction(async (tx) => {
      const conn = await tx.connection.upsert({
        where: { provider_externalId: { provider: MANUAL_PROVIDER, externalId: `${MANUAL_PROVIDER}:${userId}` } },
        create: { userId, provider: MANUAL_PROVIDER, externalId: `${MANUAL_PROVIDER}:${userId}`, institutionName: MANUAL_INSTITUTION_NAME, status: 'active' },
        update: {},
      });
      return tx.account.create({
        data: {
          connectionId: conn.id,
          userId,
          isShared: isShared ?? false,
          externalId: randomUUID(),
          name,
          type,
          subtype: subtype ?? null,
          currentBalanceCents: balanceCents,
          creditLimitCents: creditLimitCents ?? null,
          balanceAsOf: now,
          createdAt: now, // payment rules compare payments to this day, until a new balance is typed in
          balances: { create: { currentCents: balanceCents, limitCents: creditLimitCents ?? null, capturedAt: now } },
          ...(hasTerms ? { manualDebtTerms: { create: terms } } : {}),
        },
      });
    });
    return this.getDebt(userId, account.id, now);
  }

  /**
   * Renames a debt added by hand or records its new balance or limit. Null unless it's this user's
   * and added by hand. The write comes first and the snapshot is read back from the written row in
   * the same transaction, so a concurrent update can never put a stale balance into the history.
   */
  async updateManualDebt(userId: string, accountId: string, changes: ManualDebtChanges, now: Date = new Date()): Promise<DebtView | null> {
    const amountsChanged = changes.balanceCents !== undefined || changes.creditLimitCents !== undefined;
    const found = await this.db.$transaction(async (tx) => {
      const { count } = await tx.account.updateMany({
        where: manualAccount(userId, accountId),
        data: {
          name: changes.name,
          currentBalanceCents: changes.balanceCents,
          creditLimitCents: changes.creditLimitCents,
          ...(amountsChanged ? { balanceAsOf: now } : {}),
          ...(changes.balanceCents !== undefined ? { balanceTypedAt: now } : {}), // even the same balance: it was confirmed today
        },
      });
      if (count === 0) return false;
      if (amountsChanged) {
        const a = await tx.account.findUniqueOrThrow({ where: { id: accountId } });
        await tx.balanceSnapshot.create({ data: { accountId, currentCents: a.currentBalanceCents, limitCents: a.creditLimitCents, capturedAt: now } });
        // A balance typed in is a correction, not a payment: it never marks the debt paid off (linked
        // payments do), but one above 0 means a paid-off debt owes again.
        if (a.paidOffAt !== null && (a.currentBalanceCents ?? 0) > 0) await tx.account.update({ where: { id: accountId }, data: { paidOffAt: null } });
      }
      return true;
    });
    return found ? this.getDebt(userId, accountId, now) : null;
  }

  /** Deletes a debt added by hand, and the "Added by hand" connection once it holds nothing. False if not found. */
  deleteManualDebt(userId: string, accountId: string): Promise<boolean> {
    // One transaction: of two deletes at once, the second finds nothing rather than failing.
    return this.db.$transaction(async (tx) => {
      const account = await tx.account.findFirst({ where: manualAccount(userId, accountId), select: { connectionId: true } });
      if (!account) return false;
      const { count } = await tx.account.deleteMany({ where: { id: accountId } });
      if (count === 0) return false;
      if ((await tx.account.count({ where: { connectionId: account.connectionId } })) === 0) {
        await tx.connection.deleteMany({ where: { id: account.connectionId } });
      }
      return true;
    });
  }

  private async getDebt(userId: string, accountId: string, today: Date) {
    return (await this.query({ AND: [{ id: accountId }, ownedAccount(userId)] }, today))[0] ?? null;
  }
}

/** How far back linked payments are read for paid-this-cycle status. */
const PAYMENT_LOOKBACK_DAYS = 400;

/** A debt this user added by hand. */
const manualAccount = (userId: string, accountId: string) => ({ id: accountId, connection: { userId, provider: MANUAL_PROVIDER } });
