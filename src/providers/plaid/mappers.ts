import { PlaidError, type Plaid } from 'plaid';
import type {
  AccountType,
  NormalizedAccount,
  NormalizedApr,
  NormalizedDebtProfile,
  NormalizedTransaction,
} from '../../domain/types.js';
import { percentToBps, toCents, toCentsOrNull } from '../../lib/money.js';
import { ProviderError, type ProviderErrorKind } from '../types.js';

export function mapPlaidAccountType(type: string): AccountType {
  switch (type) {
    case 'depository':
    case 'credit':
    case 'loan':
    case 'investment':
      return type;
    case 'brokerage': // legacy alias
      return 'investment';
    default:
      return 'other';
  }
}

export function mapPlaidAccount(a: Plaid.AccountBase): NormalizedAccount {
  const type = mapPlaidAccountType(a.type);
  return {
    externalId: a.account_id,
    name: a.name,
    officialName: a.official_name ?? null,
    mask: a.mask ?? null,
    type,
    subtype: a.subtype ?? null,
    currency: a.balances.iso_currency_code ?? a.balances.unofficial_currency_code ?? 'USD',
    isClosed: false,
    // Plaid already uses "positive = owed" for credit/loan current balances.
    currentBalanceCents: toCentsOrNull(a.balances.current),
    availableBalanceCents: toCentsOrNull(a.balances.available),
    creditLimitCents: toCentsOrNull(a.balances.limit),
    apyBps: percentToBps(a.apy),
    supportsTransactions: type === 'depository' || type === 'credit' || type === 'loan',
  };
}

export function mapPlaidTransaction(t: Plaid.Transaction): NormalizedTransaction {
  return {
    externalId: t.transaction_id,
    pendingExternalId: t.pending_transaction_id ?? null,
    accountExternalId: t.account_id,
    amountCents: toCents(t.amount), // Plaid: positive = outflow, which matches our convention.
    currency: t.iso_currency_code ?? t.unofficial_currency_code ?? 'USD',
    date: t.date,
    description: t.name,
    merchantName: t.merchant_name ?? null,
    category: t.personal_finance_category?.primary ?? null,
    categoryDetailed: t.personal_finance_category?.detailed ?? null,
    pending: t.pending,
  };
}

/** The APR that matters for payoff math: purchase APR if present, else the highest. */
export function headlineAprBps(aprs: NormalizedApr[]): number | null {
  if (aprs.length === 0) return null;
  const purchase = aprs.find((a) => a.type === 'purchase_apr');
  return purchase ? purchase.bps : Math.max(...aprs.map((a) => a.bps));
}

export function mapPlaidCreditLiability(c: Plaid.CreditCardLiability): NormalizedDebtProfile | null {
  if (!c.account_id) return null;
  const aprs: NormalizedApr[] = (c.aprs ?? []).map((apr) => ({
    type: apr.apr_type,
    bps: percentToBps(apr.apr_percentage) ?? 0,
    balanceSubjectCents: toCentsOrNull(apr.balance_subject_to_apr),
  }));
  return {
    accountExternalId: c.account_id,
    aprBps: headlineAprBps(aprs),
    aprs,
    minimumPaymentCents: toCentsOrNull(c.minimum_payment_amount),
    nextPaymentDueDate: c.next_payment_due_date ?? null,
    lastStatementBalanceCents: toCentsOrNull(c.last_statement_balance),
    lastStatementDate: c.last_statement_issue_date ?? null,
    lastPaymentCents: toCentsOrNull(c.last_payment_amount),
    lastPaymentDate: c.last_payment_date ?? null,
    isOverdue: c.is_overdue ?? null,
    loanDetails: null,
  };
}

export function mapPlaidMortgage(m: Plaid.MortgageLiability): NormalizedDebtProfile {
  const bps = percentToBps(m.interest_rate?.percentage);
  return {
    accountExternalId: m.account_id,
    aprBps: bps,
    aprs: bps === null ? [] : [{ type: `interest_rate_${m.interest_rate?.type ?? 'unknown'}`, bps, balanceSubjectCents: null }],
    minimumPaymentCents: toCentsOrNull(m.next_monthly_payment),
    nextPaymentDueDate: m.next_payment_due_date ?? null,
    lastStatementBalanceCents: null,
    lastStatementDate: null,
    lastPaymentCents: toCentsOrNull(m.last_payment_amount),
    lastPaymentDate: m.last_payment_date ?? null,
    isOverdue: overdue(m.past_due_amount),
    loanDetails: {
      kind: 'mortgage',
      rateType: rateType(m.interest_rate?.type),
      loanTerm: m.loan_term ?? null,
      loanTypeDescription: m.loan_type_description ?? null,
      originationDate: m.origination_date ?? null,
      originationPrincipalCents: toCentsOrNull(m.origination_principal_amount),
      maturityDate: m.maturity_date ?? null,
      hasPmi: m.has_pmi ?? null,
      hasPrepaymentPenalty: m.has_prepayment_penalty ?? null,
      escrowBalanceCents: toCentsOrNull(m.escrow_balance),
      currentLateFeeCents: toCentsOrNull(m.current_late_fee),
      ytdInterestPaidCents: toCentsOrNull(m.ytd_interest_paid),
    },
  };
}

export function mapPlaidStudentLoan(s: Plaid.StudentLoan): NormalizedDebtProfile | null {
  if (!s.account_id) return null;
  const bps = percentToBps(s.interest_rate_percentage);
  return {
    accountExternalId: s.account_id,
    aprBps: bps,
    aprs: bps === null ? [] : [{ type: 'interest_rate', bps, balanceSubjectCents: null }],
    minimumPaymentCents: toCentsOrNull(s.minimum_payment_amount),
    nextPaymentDueDate: s.next_payment_due_date ?? null,
    lastStatementBalanceCents: toCentsOrNull(s.last_statement_balance),
    lastStatementDate: s.last_statement_issue_date ?? null,
    lastPaymentCents: toCentsOrNull(s.last_payment_amount),
    lastPaymentDate: s.last_payment_date ?? null,
    isOverdue: s.is_overdue ?? null,
    loanDetails: {
      kind: 'student',
      loanName: s.loan_name ?? null,
      guarantor: s.guarantor ?? null,
      originationDate: s.origination_date ?? null,
      originationPrincipalCents: toCentsOrNull(s.origination_principal_amount),
      expectedPayoffDate: s.expected_payoff_date ?? null,
      outstandingInterestCents: toCentsOrNull(s.outstanding_interest_amount),
      ytdInterestPaidCents: toCentsOrNull(s.ytd_interest_paid),
      loanStatusType: s.loan_status?.type ?? null,
      loanStatusEndDate: s.loan_status?.end_date ?? null,
      repaymentPlanType: s.repayment_plan?.type ?? null,
      repaymentPlanDescription: s.repayment_plan?.description ?? null,
      pslfPaymentsMade: s.pslf_status?.payments_made ?? null,
      pslfPaymentsRemaining: s.pslf_status?.payments_remaining ?? null,
      pslfEligibilityDate: s.pslf_status?.estimated_eligibility_date ?? null,
    },
  };
}

/** Auto, personal and other closed-end loans. */
export function mapPlaidLoan(l: Plaid.LoanLiability): NormalizedDebtProfile {
  const bps = percentToBps(l.interest_rate?.percentage);
  // Minimum payments are monthly here. A bank that names no schedule is taken to mean monthly, as with a mortgage.
  const monthly = (l.payment_frequency ?? 'monthly') === 'monthly';
  return {
    accountExternalId: l.account_id,
    aprBps: bps,
    aprs: interestRateApr(l.interest_rate),
    minimumPaymentCents: monthly ? toCentsOrNull(l.next_payment_amount) : null,
    nextPaymentDueDate: l.next_payment_due_date ?? null,
    lastStatementBalanceCents: null,
    lastStatementDate: null,
    lastPaymentCents: toCentsOrNull(l.last_payment_amount),
    lastPaymentDate: l.last_payment_date ?? null,
    isOverdue: null, // Plaid doesn't say for these loans.
    loanDetails: null,
  };
}

export function mapPlaidLineOfCredit(l: Plaid.LineOfCreditLiability): NormalizedDebtProfile {
  const reported: NormalizedApr[] = (l.aprs ?? []).flatMap((apr) => {
    const bps = percentToBps(apr.apr_percentage);
    return bps === null ? [] : [{ type: apr.apr_type, bps, balanceSubjectCents: toCentsOrNull(apr.balance_subject_to_apr) }];
  });
  return {
    accountExternalId: l.account_id,
    aprBps: percentToBps(l.interest_rate?.percentage) ?? headlineAprBps(reported),
    aprs: reported.length > 0 ? reported : interestRateApr(l.interest_rate),
    // Not next_payment_amount, which can be a scheduled payment above the minimum.
    minimumPaymentCents: toCentsOrNull(l.minimum_payment_amount),
    nextPaymentDueDate: l.next_payment_due_date ?? null,
    lastStatementBalanceCents: toCentsOrNull(l.last_statement_balance),
    lastStatementDate: l.last_statement_issue_date ?? null,
    lastPaymentCents: toCentsOrNull(l.last_payment_amount),
    lastPaymentDate: l.last_payment_date ?? null,
    isOverdue: overdue(l.past_due_amount),
    loanDetails: null,
  };
}

function interestRateApr(rate: Plaid.LoanInterestRate | null | undefined): NormalizedApr[] {
  const bps = percentToBps(rate?.percentage);
  return bps === null ? [] : [{ type: `interest_rate_${rate?.type ?? 'unknown'}`, bps, balanceSubjectCents: null }];
}

function overdue(pastDueAmount: number | null | undefined): boolean | null {
  return pastDueAmount === null || pastDueAmount === undefined ? null : pastDueAmount > 0;
}

function rateType(type: string | null | undefined): 'fixed' | 'variable' | null {
  return type === 'fixed' || type === 'variable' ? type : null;
}

interface PlaidErrorBody {
  error_type?: string;
  error_code?: string;
  error_message?: string;
}

// Fixable by the user through Link update mode.
const REAUTH_CODES = new Set([
  'ITEM_LOGIN_REQUIRED',
  'PENDING_EXPIRATION',
  'INSUFFICIENT_CREDENTIALS',
  'INVALID_CREDENTIALS',
  'INVALID_MFA',
  'ITEM_LOCKED',
  'USER_SETUP_REQUIRED',
  'ACCESS_NOT_GRANTED',
  'NO_ACCOUNTS',
]);
// Access is gone; the user has to link again from scratch.
const DISCONNECTED_CODES = new Set([
  'ITEM_NOT_FOUND',
  'INVALID_ACCESS_TOKEN',
  'USER_PERMISSION_REVOKED',
  'INSTITUTION_NO_LONGER_SUPPORTED',
]);
const TRANSIENT_CODES = new Set([
  'INSTITUTION_DOWN',
  'INSTITUTION_NOT_RESPONDING',
  'INTERNAL_SERVER_ERROR',
  'PRODUCT_NOT_READY',
  'PLANNED_MAINTENANCE',
]);

export function plaidErrorBody(err: unknown): PlaidErrorBody | undefined {
  return err instanceof PlaidError ? (err.body as PlaidErrorBody | undefined) : undefined;
}

/** Why a call failed without an error code from Plaid. Leaves out the answer's body, which the SDK puts in its message. */
function failureMessage(err: unknown): string {
  if (err instanceof PlaidError && err.statusCode) return `Plaid request failed with status code ${err.statusCode}`;
  return (err as Error)?.message ?? 'Unknown Plaid error';
}

/** Translate an error from the Plaid SDK into our provider-neutral error. */
export function toPlaidProviderError(err: unknown): ProviderError {
  const body = plaidErrorBody(err);
  if (!body?.error_code) {
    return new ProviderError('plaid', 'transient', 'NETWORK', failureMessage(err));
  }
  const code = body.error_code;
  let kind: ProviderErrorKind = 'fatal';
  if (REAUTH_CODES.has(code)) kind = 'reauth_required';
  else if (DISCONNECTED_CODES.has(code)) kind = 'disconnected';
  else if (body.error_type === 'RATE_LIMIT_EXCEEDED') kind = 'rate_limited';
  else if (TRANSIENT_CODES.has(code) || body.error_type === 'API_ERROR' || body.error_type === 'INSTITUTION_ERROR') kind = 'transient';
  return new ProviderError('plaid', kind, code, body.error_message ?? code);
}
