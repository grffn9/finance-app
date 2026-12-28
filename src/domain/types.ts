/**
 * Provider-agnostic shapes. Everything above the providers/ directory speaks only these;
 * nothing outside providers/ should ever import a Plaid type.
 */

export type ProviderName = 'plaid';

/**
 * Connection.provider for debts added by hand (an IRS plan, a lender no aggregator reaches). One
 * such connection per user; it has no bank behind it, no access token, and is never synced.
 */
export const MANUAL_PROVIDER = 'manual';
export const MANUAL_INSTITUTION_NAME = 'Added by hand';

/** Connection.institutionName while the provider can't say which bank it is. Later syncs look the name up again. */
export const UNKNOWN_INSTITUTION_NAME = 'Unknown institution';

export interface Institution {
  institutionId: string | null;
  institutionName: string | null;
}

export type AccountType = 'depository' | 'credit' | 'loan' | 'investment' | 'other';

export type ConnectionStatus = 'active' | 'reauth_required' | 'disconnected' | 'error';

export const DEBT_ACCOUNT_TYPES: ReadonlySet<AccountType> = new Set(['credit', 'loan']);

const SAVINGS_SUBTYPES: ReadonlySet<string> = new Set(['savings', 'money market', 'cd']);

/** Whether a deposit account's subtype is savings, for the household plan and the simulation alike. */
export const isSavingsSubtype = (subtype: string | null): boolean => SAVINGS_SUBTYPES.has(subtype?.toLowerCase() ?? '');

/** Deposit accounts whose money can't be spent on just anything: neither checking nor savings. */
const RESTRICTED_SUBTYPES: ReadonlySet<string> = new Set(['hsa', 'ebt']);

/** Whether an account holds cash that can be spent on anything, for the household plan and "Can I buy this?" alike. */
export const isSpendableDeposit = (account: { type: string; subtype: string | null }): boolean =>
  account.type === 'depository' && !RESTRICTED_SUBTYPES.has(account.subtype?.toLowerCase() ?? '');

/**
 * What a deposit account really has to spend. The bank's available figure already takes off what is pending, but may
 * add an overdraft: use the lower one, or whichever is known.
 */
export const inHandCents = ({ currentBalanceCents: current, availableBalanceCents: available }: { currentBalanceCents: number | null; availableBalanceCents: number | null }): number =>
  Math.min(current ?? available ?? 0, available ?? current ?? 0);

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
  /** Interest-bearing deposit accounts: annual percentage yield in basis points (4.25% = 425). */
  apyBps: number | null;
  supportsTransactions: boolean;
}

export interface NormalizedTransaction {
  externalId: string;
  /** The id of the pending transaction this posted one replaces, when the provider gives it a new id. */
  pendingExternalId?: string | null;
  accountExternalId: string;
  /** Positive = money out of the account (purchase/withdrawal); negative = money in. */
  amountCents: number;
  currency: string;
  date: string; // YYYY-MM-DD
  description: string;
  merchantName: string | null;
  /** Primary personal-finance category (e.g. INCOME, FOOD_AND_DRINK). */
  category: string | null;
  /** Detailed personal-finance category (e.g. INCOME_WAGES, FOOD_AND_DRINK_GROCERIES). */
  categoryDetailed: string | null;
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
  /** Mortgage or student loan details from Plaid Liabilities. Null for every other debt. */
  loanDetails: NormalizedLoanDetails | null;
}

export interface NormalizedMortgageDetails {
  kind: 'mortgage';
  rateType: 'fixed' | 'variable' | null;
  /** As reported, e.g. "30 year". */
  loanTerm: string | null;
  loanTypeDescription: string | null;
  originationDate: string | null;
  originationPrincipalCents: number | null;
  maturityDate: string | null;
  hasPmi: boolean | null;
  hasPrepaymentPenalty: boolean | null;
  escrowBalanceCents: number | null;
  currentLateFeeCents: number | null;
  ytdInterestPaidCents: number | null;
}

export interface NormalizedStudentLoanDetails {
  kind: 'student';
  loanName: string | null;
  guarantor: string | null;
  originationDate: string | null;
  originationPrincipalCents: number | null;
  expectedPayoffDate: string | null;
  outstandingInterestCents: number | null;
  ytdInterestPaidCents: number | null;
  /** e.g. repayment, deferment, forbearance. */
  loanStatusType: string | null;
  loanStatusEndDate: string | null;
  /** e.g. standard, income-driven repayment. */
  repaymentPlanType: string | null;
  repaymentPlanDescription: string | null;
  pslfPaymentsMade: number | null;
  pslfPaymentsRemaining: number | null;
  pslfEligibilityDate: string | null;
}

export type NormalizedLoanDetails = NormalizedMortgageDetails | NormalizedStudentLoanDetails;

/** A cursor-based change set: exact adds/modifies/removes since the previous cursor. */
export interface TransactionSyncResult {
  upserted: NormalizedTransaction[];
  removedExternalIds: string[];
  nextCursor: string;
}
