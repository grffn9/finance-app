import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { DEBT_ACCOUNT_TYPES, MANUAL_INSTITUTION_NAME, MANUAL_PROVIDER, type AccountType } from '../domain/types.js';

export type TermSource = 'provider' | 'manual' | null;

export interface DebtView {
  accountId: string;
  connectionId: string;
  institutionName: string;
  connectionStatus: string;
  name: string;
  mask: string | null;
  type: AccountType;
  balanceOwedCents: number | null;
  creditLimitCents: number | null;
  balanceAsOf: Date | null;
  aprBps: number | null;
  aprSource: TermSource;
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
  /** Fields the payoff planner needs but nobody has filled in yet — prompt the user. */
  missing: Array<'apr' | 'minimumPayment' | 'dueDate'>;
}

export interface ManualTermsInput {
  aprBps?: number | null;
  minimumPaymentCents?: number | null;
  paymentDueDay?: number | null;
  paymentMatch?: string | null;
  notes?: string | null;
}

export interface ManualDebtInput extends ManualTermsInput {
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
 */
export function nextDueDateFromDay(day: number, today: Date = new Date()): string {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  // Date.UTC normalizes month overflow (month 12 → next January), so year rollover is free.
  const clamp = (year: number, month: number) => Math.min(day, new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  const todayUtc = Date.UTC(y, m, today.getUTCDate());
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

  async listDebts(userId: string, today: Date = new Date()): Promise<DebtView[]> {
    const accounts = await this.db.account.findMany({
      where: { isClosed: false, type: { in: [...DEBT_ACCOUNT_TYPES] }, connection: { userId } },
      include: { connection: true, debtProfile: true, manualDebtTerms: true },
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

      return {
        accountId: a.id,
        connectionId: a.connectionId,
        institutionName: a.connection.institutionName,
        connectionStatus: a.connection.status,
        name: a.name,
        mask: a.mask,
        type: a.type as AccountType,
        balanceOwedCents: a.currentBalanceCents,
        creditLimitCents: a.creditLimitCents,
        balanceAsOf: a.balanceAsOf,
        aprBps,
        aprSource,
        minimumPaymentCents,
        minimumPaymentSource,
        nextPaymentDueDate,
        dueDateSource,
        manualPaymentDueDay: m?.paymentDueDay ?? null,
        lastStatementBalanceCents: p?.lastStatementBalanceCents ?? null,
        isOverdue: p?.isOverdue ?? null,
        isManual: a.connection.provider === MANUAL_PROVIDER,
        paymentMatch: m?.paymentMatch ?? null,
        missing,
      };
    });
  }

  async setManualTerms(userId: string, accountId: string, input: ManualTermsInput) {
    const account = await this.db.account.findFirst({ where: { id: accountId, connection: { userId } } });
    if (!account) return null;
    return this.db.manualDebtTerms.upsert({
      where: { accountId },
      create: { accountId, ...input },
      update: input,
    });
  }

  /**
   * Adds a debt no bank reports (an IRS plan, a private lender). It goes under the user's one
   * "Added by hand" connection, created on first use. Null when the user doesn't exist.
   */
  async addManualDebt(userId: string, input: ManualDebtInput, now: Date = new Date()): Promise<DebtView | null> {
    if (!(await this.db.user.findUnique({ where: { id: userId } }))) return null;
    const { name, type, subtype, balanceCents, creditLimitCents, ...terms } = input;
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
          externalId: randomUUID(),
          name,
          type,
          subtype: subtype ?? null,
          currentBalanceCents: balanceCents,
          creditLimitCents: creditLimitCents ?? null,
          balanceAsOf: now,
          balances: { create: { currentCents: balanceCents, limitCents: creditLimitCents ?? null, capturedAt: now } },
          ...(hasTerms ? { manualDebtTerms: { create: terms } } : {}),
        },
      });
    });
    return this.getDebt(userId, account.id, now);
  }

  /** Renames a debt added by hand or records its new balance. Null unless it's this user's and added by hand. */
  async updateManualDebt(userId: string, accountId: string, changes: ManualDebtChanges, now: Date = new Date()): Promise<DebtView | null> {
    const account = await this.findManual(userId, accountId);
    if (!account) return null;
    const balanceChanged = changes.balanceCents !== undefined && changes.balanceCents !== account.currentBalanceCents;
    const limitChanged = changes.creditLimitCents !== undefined && changes.creditLimitCents !== account.creditLimitCents;
    await this.db.account.update({
      where: { id: accountId },
      data: {
        name: changes.name,
        currentBalanceCents: changes.balanceCents,
        creditLimitCents: changes.creditLimitCents,
        ...(balanceChanged || limitChanged
          ? {
              balanceAsOf: now,
              balances: {
                create: {
                  currentCents: changes.balanceCents ?? account.currentBalanceCents,
                  limitCents: changes.creditLimitCents === undefined ? account.creditLimitCents : changes.creditLimitCents,
                  capturedAt: now,
                },
              },
            }
          : {}),
      },
    });
    return this.getDebt(userId, accountId, now);
  }

  /** Deletes a debt added by hand, and the "Added by hand" connection once it holds nothing. False if not found. */
  async deleteManualDebt(userId: string, accountId: string): Promise<boolean> {
    const account = await this.findManual(userId, accountId);
    if (!account) return false;
    await this.db.$transaction(async (tx) => {
      await tx.account.delete({ where: { id: accountId } });
      if ((await tx.account.count({ where: { connectionId: account.connectionId } })) === 0) {
        await tx.connection.delete({ where: { id: account.connectionId } });
      }
    });
    return true;
  }

  private async getDebt(userId: string, accountId: string, today: Date) {
    return (await this.listDebts(userId, today)).find((d) => d.accountId === accountId) ?? null;
  }

  private findManual(userId: string, accountId: string) {
    return this.db.account.findFirst({ where: { id: accountId, connection: { userId, provider: MANUAL_PROVIDER } } });
  }
}
