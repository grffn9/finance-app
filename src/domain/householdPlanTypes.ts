/** The household plan as the API returns it (docs/household-plan.md). Types only, shared with web/. */

export type PlanPayFrequency = 'WEEKLY' | 'BIWEEKLY' | 'SEMI_MONTHLY' | 'MONTHLY';
export type PlanStrategyId = 'avalanche' | 'snowball';
export type PlanFundKind = 'tax' | 'travel' | 'car' | 'home' | 'emergency' | 'other';

export interface PlanMemberView {
  userId: string;
  displayName: string;
  status: 'active' | 'pending';
}

export interface PlanIncomeView {
  id: string;
  userId: string;
  ownerDisplayName: string;
  label: string;
  netCents: number;
  payFrequency: PlanPayFrequency;
  anchorPayday: string;
  endsOn: string | null;
  /** First payday on or after today; null once the income has ended. */
  nextPayday: string | null;
  /** Average month: weekly x52/12, biweekly x26/12, semi-monthly x2. */
  monthlyCents: number;
}

export interface PlanFundView {
  id: string;
  name: string;
  kind: PlanFundKind;
  targetCents: number;
  dueDate: string | null;
  monthlyCents: number;
  savedCents: number;
  /** Monthly amount needed to reach the target by dueDate; null without a due date. */
  neededMonthlyCents: number | null;
  onTrack: boolean;
}

export type PaydayItemKind = 'bill' | 'debt' | 'cards' | 'fund' | 'extra';
export interface PaydayItem {
  key: string;
  kind: PaydayItemKind;
  label: string;
  amountCents: number;
  dueDate: string | null;
  /** Ticked by a member, or seen as paid in bank data. */
  done: boolean;
  /** Bank data shows it paid, so it can't be unticked. */
  paidByBank: boolean;
  doneBy: string | null;
}

export interface CardWatch {
  accountId: string;
  name: string;
  ownerDisplayName: string;
  balanceCents: number;
  /** Balance when the plan started; null when no balance was recorded. */
  startBalanceCents: number | null;
  /** balance - start; above 0 means the card is filling back up. */
  changeCents: number | null;
  /** Purchases since the pay period began. */
  newPurchasesCents: number;
}

export interface BonusAllocation {
  kind: 'tax' | 'debt' | 'fund' | 'fun' | 'other';
  label: string;
  amountCents: number;
}
export interface PlanBonusView {
  id: string;
  label: string;
  expectedNetCents: number;
  expectedOn: string;
  allocations: BonusAllocation[];
  unallocatedCents: number;
}

export interface SafeToSpend {
  /** Never below 0; null until there is an income and a shared checking account with a known balance. */
  amountCents: number | null;
  /** Whether a US dollar checking account is shared, even one whose bank sent no balance. */
  checkingShared: boolean;
  /** How far below 0 the figure would be. */
  shortCents: number;
  /** Last day it has to last (the day before the next payday). */
  through: string | null;
  checkingCents: number;
  cushionCents: number;
  /** Fund money that savings accounts don't cover, so checking must. */
  fundsHeldInCheckingCents: number;
  newCardPurchasesCents: number;
  /** The day the projected balance is lowest. */
  tightestDay: string | null;
}

export interface MonthlyPicture {
  incomeCents: number;
  debtMinimumsCents: number;
  billsCents: number;
  everydayTargetsCents: number;
  fundsCents: number;
  extraDebtCents: number;
  /** income minus all of the above; negative = short every month. */
  leftCents: number;
  /** Average of the last three complete months, from shared bank data; null without a complete month. */
  actual: { months: number; moneyInCents: number; spendingCents: number; debtPaymentsCents: number; newCardPurchasesCents: number } | null;
}

export interface PlanWarning {
  kind: 'short' | 'card-rising' | 'tax-fund-missing' | 'fund-behind' | 'income-ending' | 'missing-terms' | 'not-shared' | 'stale-bank' | 'missing-balance' | 'old-balance';
  message: string;
}

export interface HouseholdPlanView {
  asOf: string;
  startDate: string;
  cushionCents: number;
  extraDebtMonthlyCents: number;
  strategyId: PlanStrategyId;
  members: PlanMemberView[];
  incomes: PlanIncomeView[];
  safeToSpend: SafeToSpend;
  period: { start: string; end: string; nextPayday: string } | null;
  payday: PaydayItem[];
  monthly: MonthlyPicture;
  debt: {
    totalOwedCents: number;
    /** Debts others pay that a member cosigned; not part of totalOwedCents. */
    cosignedCents: number;
    debtFreeMonth: string | null;
    totalInterestCents: number | null;
    target: { accountId: string; name: string } | null;
  };
  cards: CardWatch[];
  funds: PlanFundView[];
  bonuses: PlanBonusView[];
  warnings: PlanWarning[];
  /** The viewer's own US dollar accounts the plan can't see because they aren't shared. */
  yourUnsharedAccounts: number;
}

/** GET /api/household-plan. Someone who isn't an active member learns only whether a plan exists. */
export type HouseholdPlanResponse =
  | { membership: 'none' | 'pending'; planExists: boolean; plan: null }
  | { membership: 'active'; planExists: true; plan: HouseholdPlanView };

export interface WhatIfInput {
  /** Debts to get rid of, such as a car sold for less than its loan. */
  removeDebts?: Array<{ accountId: string; cashCostCents: number }>;
  endIncomeIds?: string[];
  cutSpendingMonthlyCents?: number;
  /** On top of the plan's own extra. */
  extraDebtMonthlyCents?: number;
  /** Put toward the target debt now. */
  lumpSumCents?: number;
}
export interface WhatIfOutcome {
  monthlyLeftCents: number;
  totalOwedCents: number;
  debtFreeMonth: string | null;
  totalInterestCents: number | null;
}
export interface WhatIfResult {
  before: WhatIfOutcome;
  after: WhatIfOutcome;
  cashNeededCents: number;
}
