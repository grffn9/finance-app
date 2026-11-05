/**
 * Provider-agnostic shapes. Everything above the providers/ directory speaks only these;
 * nothing outside providers/ should ever import a Plaid or Teller type.
 */

export type ProviderName = 'plaid' | 'teller';

export type AccountType = 'depository' | 'credit' | 'loan' | 'investment' | 'other';

export type ConnectionStatus = 'active' | 'reauth_required' | 'disconnected' | 'error';

export const DEBT_ACCOUNT_TYPES: ReadonlySet<AccountType> = new Set(['credit', 'loan']);

export interface NormalizedAccount {
  externalId: string;
  name: string;
  officialName: string | null;
  mask: string | null;
  type: AccountType;
  subtype: string | null;
  currency: string;
  isClosed: boolean;
  /** For credit/loan: positive = amount owed. For assets: positive = money held. */
  currentBalanceCents: number | null;
  availableBalanceCents: number | null;
  creditLimitCents: number | null;
  supportsTransactions: boolean;
}

export interface NormalizedTransaction {
  externalId: string;
  accountExternalId: string;
  /** Positive = money out of the account (purchase/withdrawal); negative = money in. */
  amountCents: number;
  currency: string;
  date: string; // YYYY-MM-DD
  description: string;
  merchantName: string | null;
  category: string | null;
  pending: boolean;
}

export interface NormalizedApr {
  type: string; // purchase_apr | balance_transfer_apr | cash_apr | special | interest_rate ...
  bps: number;
  balanceSubjectCents: number | null;
}

export interface NormalizedDebtProfile {
  accountExternalId: string;
  aprBps: number | null;
  aprs: NormalizedApr[];
  minimumPaymentCents: number | null;
  nextPaymentDueDate: string | null;
  lastStatementBalanceCents: number | null;
  lastStatementDate: string | null;
  lastPaymentCents: number | null;
  lastPaymentDate: string | null;
  isOverdue: boolean | null;
}

/**
 * Two sync models, made explicit instead of papered over:
 *  - delta:  provider gives a cursor and exact add/modify/remove sets (Plaid).
 *  - window: provider returns the full truth for [windowStart, today] and we reconcile
 *            locally — anything we have in that window that it didn't return is gone
 *            (e.g. a pending charge that posted under a new id). (Teller)
 */
export type TransactionSyncResult =
  | {
      kind: 'delta';
      upserted: NormalizedTransaction[];
      removedExternalIds: string[];
      nextCursor: string;
    }
  | {
      kind: 'window';
      upserted: NormalizedTransaction[];
      windowStart: string;
      /** Accounts whose window is authoritative; others are left untouched. */
      accountExternalIds: string[];
      nextCursor: string;
    };
