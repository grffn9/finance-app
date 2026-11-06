import type { Db } from '../db.js';
import { DEBT_ACCOUNT_TYPES, type AccountType } from '../domain/types.js';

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
  /** Fields the payoff planner needs but nobody has filled in yet — prompt the user. */
  missing: Array<'apr' | 'minimumPayment' | 'dueDate'>;
}

export interface ManualTermsInput {
  aprBps?: number | null;
  minimumPaymentCents?: number | null;
  paymentDueDay?: number | null;
  notes?: string | null;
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
}
