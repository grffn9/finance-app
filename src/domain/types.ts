/**
 * Provider-agnostic shapes. Everything above the providers/ directory speaks only these;
 * nothing outside providers/ should ever import a Plaid type.
 */

export type ProviderName = 'plaid';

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

/** A cursor-based change set: exact adds/modifies/removes since the previous cursor. */
export interface TransactionSyncResult {
  upserted: NormalizedTransaction[];
  removedExternalIds: string[];
  nextCursor: string;
}
