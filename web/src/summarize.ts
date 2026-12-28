import { isUsd } from '../../src/domain/currency';
import { assetCategory, isRetirement, linkedCategory } from './accountKinds';
import type { Connection, DebtsResponse, ManualAssetAccount } from './types';

/** Plaid depository subtypes that match the "checking and savings" label. Cash management is used like checking. */
const CASH_SUBTYPES: ReadonlySet<string> = new Set(['checking', 'savings', 'cash management']);

export interface NextDue {
  date: string;
  accountName: string;
  institutionName: string;
  minimumPaymentCents: number | null;
  /** Of `minimumPaymentCents`; null or missing means USD. */
  currency?: string | null;
}

/** Totals are in US dollars: accounts and debts in another currency are left out, except in `nextDue`. */
export interface Summary {
  /** Owed on debts the household pays; cosigned debts somebody else pays are only in `cosignedCents`. */
  totalOwedCents: number;
  cosignedCents: number;
  /** Debts the household pays. */
  debtCount: number;
  /** Sum of the minimum payments we know about, on debts that still owe something. */
  minimumDueCents: number;
  /** Debts whose minimum payment is unknown, so `minimumDueCents` is a lower bound. */
  minimumMissingCount: number;
  /** Money in open checking, cash management and savings accounts only (not CDs, money market or investments), added by hand included. */
  cashCents: number;
  /** Savings, including money market and CDs. The savings accounts are in `cashCents` too. */
  savingsCents: number;
  /** Brokerage and other taxable investments. */
  investmentsCents: number;
  /** 401(k)s, IRAs, HSAs and pensions. */
  retirementCents: number;
  /** The debt with the earliest due date, past or upcoming, among those that still owe something. */
  nextDue: NextDue | null;
}

/** `assets` are the accounts added by hand that belong on this view. */
export function summarize(connections: Connection[], { totalOwedCents, cosignedCents, debts }: DebtsResponse, assets: ManualAssetAccount[] = []): Summary {
  const held = [
    ...connections
      .flatMap((c) => c.accounts)
      .filter((a) => !a.isClosed && isUsd(a))
      .map((a) => ({
        cash: a.type === 'depository' && CASH_SUBTYPES.has(a.subtype ?? ''),
        category: linkedCategory(a),
        cents: a.currentBalanceCents ?? 0,
      })),
    ...assets.map((a) => ({ cash: CASH_SUBTYPES.has(a.kind), category: assetCategory(a), cents: a.balanceCents })),
  ];
  const total = (include: (a: (typeof held)[number]) => boolean) => held.reduce((sum, a) => (include(a) ? sum + a.cents : sum), 0);

  let minimumDueCents = 0;
  let minimumMissingCount = 0;
  let nextDue: NextDue | null = null;
  const paidByUs = debts.filter((d) => d.responsibility === null);
  for (const d of paidByUs) {
    // Nothing owed, nothing due. An unknown balance may still owe something, so it counts.
    if (d.balanceOwedCents !== null && d.balanceOwedCents <= 0) continue;
    // A debt in another currency isn't in the minimums, but its due date still counts below.
    if (isUsd(d)) {
      if (d.minimumPaymentCents === null) minimumMissingCount++;
      else minimumDueCents += d.minimumPaymentCents;
    }
    // YYYY-MM-DD strings sort chronologically.
    if (d.nextPaymentDueDate !== null && (nextDue === null || d.nextPaymentDueDate < nextDue.date)) {
      nextDue = {
        date: d.nextPaymentDueDate,
        accountName: d.name,
        institutionName: d.institutionName,
        minimumPaymentCents: d.minimumPaymentCents,
        currency: d.currency,
      };
    }
  }

  return {
    totalOwedCents,
    cosignedCents,
    debtCount: paidByUs.filter(isUsd).length,
    minimumDueCents,
    minimumMissingCount,
    cashCents: total((a) => a.cash),
    savingsCents: total((a) => a.category === 'savings'),
    investmentsCents: total((a) => a.category === 'taxable'),
    retirementCents: total((a) => isRetirement(a.category)),
    nextDue,
  };
}
