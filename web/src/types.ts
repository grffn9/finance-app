// JSON shapes returned by the Fastify API (src/http/routes/api.ts). Dates arrive as ISO strings.

export type AccountType = 'depository' | 'credit' | 'loan' | 'investment' | 'other';
export type ConnectionStatus = 'active' | 'reauth_required' | 'disconnected' | 'error';
export type TermSource = 'provider' | 'manual' | null;
export type MissingTerm = 'apr' | 'minimumPayment' | 'dueDate';

export interface User {
  id: string;
  displayName: string;
}

/** Who is signed in. */
export interface SessionUser {
  id: string;
  displayName: string;
  username: string | null;
  isAdmin: boolean;
}

/** A person on the member list, as the admin sees them. */
export interface Member extends SessionUser {
  createdAt: string;
}

export interface NewMember {
  username: string;
  password: string;
  displayName?: string;
  isAdmin?: boolean;
}

export interface AppConfig {
  plaid: { environment: string } | null;
}

/**
 * Every bank, account and debt belongs to one member (`userId`) and is private to them until they
 * share it with the household (`isShared`). Only the owner can change or share it; the server
 * enforces this and leaves out what the signed-in member may not see.
 */
export interface Account {
  id: string;
  /** Owner. */
  userId: string;
  /** Shared with the household on its own. */
  isShared: boolean;
  name: string;
  mask: string | null;
  type: AccountType;
  subtype: string | null;
  /** ISO code; null or missing (servers older than the app) means USD. Anything else is left out of totals. */
  currency?: string | null;
  isClosed: boolean;
  currentBalanceCents: number | null;
  availableBalanceCents: number | null;
  creditLimitCents: number | null;
  balanceAsOf: string | null;
  /** Another linked account you can see that is probably this same one. Missing from servers older than the app. */
  possibleDuplicate?: DuplicateAccount | null;
}

export interface Connection {
  id: string;
  /** Owner. */
  userId: string;
  ownerDisplayName: string;
  /** The whole bank, every account under it, is shared with the household. */
  isShared: boolean;
  provider: string;
  institutionName: string;
  status: ConnectionStatus;
  statusReason: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  /** For another member's bank, only the accounts they shared. */
  accounts: Account[];
}

export interface Debt {
  accountId: string;
  /** Owner. */
  userId: string;
  ownerDisplayName: string;
  /** Shared with the household on its own. */
  isShared: boolean;
  /** Shared because its whole bank is shared. */
  connectionShared: boolean;
  connectionId: string;
  institutionName: string;
  connectionStatus: string;
  name: string;
  mask: string | null;
  type: AccountType;
  /** ISO code of every amount here; null or missing means USD. Anything else is left out of totals. */
  currency?: string | null;
  balanceOwedCents: number | null;
  creditLimitCents: number | null;
  balanceAsOf: string | null;
  aprBps: number | null;
  aprSource: TermSource;
  /** The APRs the bank reports for separate balances; a typed APR replaces them in the payoff plan. */
  aprs?: Array<{ type: string; bps: number; balanceSubjectCents: number | null }>;
  minimumPaymentCents: number | null;
  minimumPaymentSource: TermSource;
  nextPaymentDueDate: string | null;
  dueDateSource: TermSource;
  /** The user's recurring due day as entered; `nextPaymentDueDate` may clamp it (31 → 30). */
  manualPaymentDueDay: number | null;
  lastStatementBalanceCents: number | null;
  isOverdue: boolean | null;
  /** Added by hand rather than reported by a bank: its balance is typed in, and it can be deleted. */
  isManual: boolean;
  /** Text in the bank description of payments on this debt; matching transactions aren't counted as spending. */
  paymentMatch: string | null;
  missing: MissingTerm[];
  /** When its balance reached 0 through linked payments or a sync, while it still owes nothing. */
  paidOffAt: string | null;
  /** Paid off: its minimum rolls on to the next debt in the payoff plan. */
  paidOff: boolean;
  /** The payment cycle today falls in (the month up to the due date, or the calendar month), YYYY-MM-DD. */
  cycleStart: string;
  cycleEnd: string;
  /** Payments linked to this debt within the cycle. */
  paidThisCycleCents: number;
  /** At least the minimum was paid this cycle (or anything, with no minimum), or nothing is owed. */
  paidThisCycle: boolean;
  /** Set when somebody else pays this debt and the owner only cosigned it: listed, but left out of totals. */
  responsibility: { paidBy: string } | null;
}

export interface DebtsResponse {
  /** Without cosigned debts somebody else pays; those are in `cosignedCents`. Both in US dollars only. */
  totalOwedCents: number;
  cosignedCents: number;
  debts: Debt[];
}

/** Manual debt terms. `null` clears a manual value so the bank's value (if any) shows again. */
export interface DebtTermsInput {
  aprBps: number | null;
  minimumPaymentCents: number | null;
  paymentDueDay: number | null;
  /** Optional so existing callers can leave it out; null clears it. */
  paymentMatch?: string | null;
}

/** The largest amount in cents the server stores on an account or its terms (a 32-bit Int: about $21.4M). */
export const MAX_STORED_CENTS = 2_147_483_647;

/** What the debt edit form saves: the terms, and who else pays the debt (left out when unchanged; `null` = nobody else). */
export interface DebtEditInput extends DebtTermsInput {
  paidBy?: string | null;
}

/** Provider "manual": the one login per user that holds debts added by hand. */
export const MANUAL_PROVIDER = 'manual';

/** A debt no bank reports, added by hand. `subtype` is the kind of debt (credit card, auto, other, …). */
export interface ManualDebtInput extends DebtTermsInput {
  name: string;
  type: 'loan' | 'credit';
  subtype: string;
  balanceCents: number;
  creditLimitCents?: number | null;
}

/** What a sharing switch saved. */
export interface SharingResult {
  id: string;
  kind: 'connection' | 'account' | 'transaction' | 'categoryTarget' | 'recurringSeries';
  userId: string;
  isShared: boolean;
}

export interface ManualDebtChanges {
  name?: string;
  balanceCents?: number;
  creditLimitCents?: number | null;
}

export type PayFrequency = 'WEEKLY' | 'BIWEEKLY' | 'SEMI_MONTHLY' | 'MONTHLY';
export type AssetKind = 'checking' | 'savings' | 'investment' | 'retirement';
export type AssetSubtype = 'savings' | 'taxable' | 'traditional' | 'roth' | 'hsa';

export interface FinancialProfile {
  userId: string;
  incomeCents: number | null;
  payFrequency: PayFrequency | null;
  bonusCents: number | null;
  bonusMonths: number[];
  taxState: string | null;
  taxRateOverrideBps: number | null;
  builtinStateTaxBps: number | null;
  effectiveStateTaxBps: number | null;
  setupStep: number;
  setupCompletedAt: string | null;
}

export interface FinancialProfileUpdate {
  incomeCents?: number | null;
  payFrequency?: PayFrequency | null;
  bonusCents?: number | null;
  bonusMonths?: number[] | null;
  taxState?: string | null;
  taxRateOverrideBps?: number | null;
  setupStep?: number;
  completeSetup?: boolean;
}

export interface ManualAssetAccount {
  id: string;
  userId: string;
  name: string;
  kind: AssetKind;
  subtype: AssetSubtype | null;
  balanceCents: number;
  createdAt: string;
  updatedAt: string;
}

export interface ManualAssetAccountInput {
  name: string;
  kind: AssetKind;
  subtype?: AssetSubtype | null;
  balanceCents: number;
}

export interface ManualAssetAccountChanges {
  name?: string;
  kind?: AssetKind;
  subtype?: AssetSubtype | null;
  balanceCents?: number;
}

export interface ProfileData {
  profile: FinancialProfile;
  accounts: ManualAssetAccount[];
}

export type { DuplicateAccount };
export type { Scope } from '../../src/domain/ownership';
export type { TargetCadence } from '../../src/domain/spending';
export type { TransactionSplitView as TransactionSplit, TransactionView as Transaction } from '../../src/services/recordsService';
export type { CategorySource, RuleField, SpendingExclusion } from '../../src/domain/categorization';
export type { DebtLinkSource } from '../../src/domain/debtPayments';
export type { BillStatus, RecurringCadence, RecurringSource, RecurringStatus, RecurringSuggestion } from '../../src/domain/recurring';
export type {
  RecurringBillView as RecurringBill,
  SeriesCreateInput as RecurringBillInput,
  SeriesUpdateInput as RecurringBillChanges,
} from '../../src/services/recurringService';
export type {
  DebtLinkRuleView as DebtLinkRule,
  DebtLinkRuleCreateInput as DebtLinkRuleInput,
  DebtLinkRuleFromLink,
  DebtLinkRuleUpdateInput as DebtLinkRuleChanges,
} from '../../src/services/debtPaymentService';
export type {
  CategorizationInput,
  CategorizationRuleView as CategorizationRule,
  RuleCreateInput as CategorizationRuleInput,
  RuleUpdateInput as CategorizationRuleChanges,
} from '../../src/services/categorizationService';
export type {
  CategoryTargetView as CategoryTarget,
  CategoryTargetSummary,
  ManualTransactionCreateInput as ManualTransactionInput,
  CanIBuyResponse,
  SpendingCapacitySummary,
  SpendingSummaryResponse,
  SpendingTotals,
  TargetCreateInput as CategoryTargetInput,
  TargetUpdateInput as CategoryTargetChanges,
} from '../../src/services/spendingService';
export type { PayoffPlanDebt, PayoffPlanView, PayoffStrategyComparison, PayoffStrategyId } from '../../src/domain/payoff';
export type { PayoffSettings } from '../../src/services/payoffService';

import type { DuplicateAccountView as DuplicateAccount } from '../../src/services/recordsService';
import type { BonusAllocation, PlanBonusView, PlanFundView, PlanIncomeView, HouseholdPlanView } from '../../src/domain/householdPlanTypes';

export type {
  BonusAllocation, CardWatch, HouseholdPlanResponse, HouseholdPlanView, MonthlyPicture, PaydayItem, PaydayItemKind, PlanBonusView, PlanFundKind,
  PlanFundView, PlanIncomeView, PlanMemberView, PlanPayFrequency, PlanStrategyId, PlanWarning, SafeToSpend, WhatIfInput, WhatIfOutcome, WhatIfResult,
} from '../../src/domain/householdPlanTypes';

// Request bodies for the household plan routes (docs/household-plan.md).
export type PlanSettingsChanges = Partial<Pick<HouseholdPlanView, 'cushionCents' | 'extraDebtMonthlyCents' | 'strategyId' | 'startDate'>>;
export type PlanIncomeInput = Pick<PlanIncomeView, 'label' | 'netCents' | 'payFrequency' | 'anchorPayday' | 'endsOn'>;
export type PlanIncomeChanges = Partial<PlanIncomeInput>;
export type PlanFundInput = Pick<PlanFundView, 'name' | 'kind' | 'targetCents' | 'dueDate' | 'monthlyCents'>;
export type PlanFundChanges = Partial<PlanFundInput & { isArchived: boolean }>;
export interface PlanFundEntryInput {
  /** Below 0 = taken out. */
  amountCents: number;
  date: string;
  note?: string | null;
}
export interface PlanBonusInput extends Pick<PlanBonusView, 'label' | 'expectedNetCents' | 'expectedOn'> {
  allocations: BonusAllocation[];
}
export type PlanBonusChanges = Partial<PlanBonusInput>;
