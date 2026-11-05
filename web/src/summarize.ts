import type { Connection, DebtsResponse } from './types';

export interface NextDue {
  date: string;
  accountName: string;
  institutionName: string;
  minimumPaymentCents: number | null;
}

export interface Summary {
  totalOwedCents: number;
  debtCount: number;
  /** Sum of the minimum payments we know about. */
  minimumDueCents: number;
  /** Debts whose minimum payment is unknown, so `minimumDueCents` is a lower bound. */
  minimumMissingCount: number;
  /** Money in open checking/savings accounts. Investments are not counted as cash. */
  cashCents: number;
  /** The debt with the earliest due date, past or upcoming. */
  nextDue: NextDue | null;
}

export function summarize(connections: Connection[], { totalOwedCents, debts }: DebtsResponse): Summary {
  const cashCents = connections
    .flatMap((c) => c.accounts)
    .filter((a) => a.type === 'depository' && !a.isClosed)
    .reduce((sum, a) => sum + (a.currentBalanceCents ?? 0), 0);

  let minimumDueCents = 0;
  let minimumMissingCount = 0;
  let nextDue: NextDue | null = null;
  for (const d of debts) {
    if (d.minimumPaymentCents === null) minimumMissingCount++;
    else minimumDueCents += d.minimumPaymentCents;
    // YYYY-MM-DD strings sort chronologically.
    if (d.nextPaymentDueDate !== null && (nextDue === null || d.nextPaymentDueDate < nextDue.date)) {
      nextDue = {
        date: d.nextPaymentDueDate,
        accountName: d.name,
        institutionName: d.institutionName,
        minimumPaymentCents: d.minimumPaymentCents,
      };
    }
  }

  return { totalOwedCents, debtCount: debts.length, minimumDueCents, minimumMissingCount, cashCents, nextDue };
}
