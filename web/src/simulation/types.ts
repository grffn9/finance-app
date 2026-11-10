// JSON shapes of the simulation API (src/simulation/*.ts, src/services/simulationService.ts).
// Units: cents for money, basis points for percentages, YYYY-MM months, YYYY-MM-DD dates.
// null in the form means "not entered": the server uses the bank value, then a default.

import type { AccountType, TermSource } from '../types';

export type PayFrequency = 'WEEKLY' | 'BIWEEKLY' | 'SEMI_MONTHLY' | 'MONTHLY';
export type FilingStatus = 'single' | 'married_joint' | 'married_separate' | 'head_of_household';
export type LoanType = 'auto' | 'mortgage' | 'personal' | 'student' | 'heloc' | 'other';
export type ScoreBand = 'excellent' | 'good' | 'fair' | 'poor';
export type Goal = 'interest' | 'debtFree' | 'motivation' | 'safety' | 'retirement' | 'wealth' | 'flexibility' | 'credit';

export interface Outcome {
  label: string;
  probabilityBps: number;
  multiplierBps: number;
}
export interface Split {
  debtBps: number;
  emergencyBps: number;
  spendBps: number;
}
/** A split as typed: blank parts fall back (bonus → defaults, refund → the bonus split). */
export interface SplitForm {
  debtBps: number | null;
  emergencyBps: number | null;
  spendBps: number | null;
}

export interface EarnerForm {
  userId: string;
  grossSalaryCents: number | null;
  payFrequency: PayFrequency | null;
  annualRaiseBps: number | null;
  bonusTargetCents: number | null;
  bonusMonths: number[] | null;
  bonusRatings: Outcome[] | null;
  companyFactors: Outcome[] | null;
  jobLossProbabilityBps: number | null;
  jobLossMonths: number | null;
  /** A job with a known end (a contract): the last month paid, YYYY-MM. */
  jobEndMonth: string | null;
  jobExtensionChanceBps: number | null;
  unemploymentWeeklyCents: number | null;
  unemploymentMaxWeeks: number | null;
  severanceWeeks: number | null;
  disabilityBenefitBps: number | null;
  disabilityWaitingDays: number | null;
  age: number | null;
  retirementAge: number | null;
  socialSecurityMonthlyCents: number | null;
  contributionBps: number | null;
  traditionalShareBps: number | null;
  matchBps: number | null;
  matchCapBps: number | null;
  vestingYears: number | null;
  matchOnBonus: boolean | null;
  matchTrueUp: boolean | null;
  planOffersLoans: boolean | null;
  additionalPlans: AdditionalPlan[] | null;
}

/** A workplace plan beyond the main one. A 457(b) has its own contribution limit; others share the main plan's. */
export interface AdditionalPlan {
  label: string;
  kind: '457b' | 'shared_limit';
  contributionBps: number;
  traditionalShareBps?: number | null;
  matchBps?: number | null;
  matchCapBps?: number | null;
}

/** A monthly payment over a span of months, on top of monthly spending (a child's loans, a share of someone's debt). */
export interface RecurringExpense {
  label: string;
  monthlyCents: number;
  startMonth: string;
  endMonth?: string | null;
  kind: 'essential' | 'discretionary';
}

export interface DebtForm {
  accountId: string;
  aprBps: number | null;
  minimumPaymentCents: number | null;
  statementDay: number | null;
  dueDay: number | null;
  remainingTermMonths: number | null;
  paidInFull: boolean | null;
  minimumRule: 'fixed' | 'percent' | 'percent_plus_interest' | null;
  minimumPercentBps: number | null;
  minimumFloorCents: number | null;
  promoAprBps: number | null;
  promoEndDate: string | null;
  deferredInterest: boolean | null;
  penaltyAprBps: number | null;
  lateFeeCents: number | null;
  variableIndex: 'prime' | 'sofr' | 'other' | null;
  variableMarginBps: number | null;
  secured: boolean | null;
  collateralValueCents: number | null;
  collateralDepreciationBps: number | null;
  prepaymentPenalty: boolean | null;
  taxDeductible: boolean | null;
  studentLoanType: 'federal' | 'private' | null;
  repaymentPlan: string | null;
  pslfPaymentsMade: number | null;
  homeValueCents: number | null;
  pmiMonthlyCents: number | null;
  pmiDropLtvBps: number | null;
  escrowMonthlyCents: number | null;
}

export interface SeasonalBill {
  month: number;
  amountCents: number;
  label?: string;
}
export interface PlannedExpense {
  label: string;
  amountCents: number;
  month: string;
}
export interface CreditScore {
  userId: string | null;
  model: string;
  score: number;
}
export interface LatePayment {
  month: string;
  description: string;
}
export interface PlannedLoan {
  type: LoanType;
  amountCents: number;
  month: string;
  termMonths: number;
}
export interface RateRow {
  loanType: LoanType;
  band: ScoreBand;
  aprBps: number;
}
export interface RefinanceOffer {
  label: string;
  minScore: number;
  feeBps: number;
  aprBps: number;
  termMonths: number;
}

export interface SimulationForm {
  version: 1;
  earners: EarnerForm[];
  incomeAssignments: Record<string, string>;
  spending: {
    essentialMonthlyCents: number | null;
    discretionaryMonthlyCents: number | null;
    cuttableBps: number | null;
    expenseInflationBps: number | null;
    seasonalBills: SeasonalBill[] | null;
    plannedExpenses: PlannedExpense[] | null;
    recurringExpenses: RecurringExpense[] | null;
    healthcareOopMaxCents: number | null;
  };
  debts: DebtForm[];
  assets: {
    cashCents: number | null;
    minimumCheckingCents: number | null;
    savingsApyBps: number | null;
    traditionalCents: number | null;
    rothCents: number | null;
    taxableCents: number | null;
    hsaCents: number | null;
    hsaInvested: boolean | null;
  };
  taxes: {
    filingStatus: FilingStatus | null;
    dependents: number | null;
    state: string | null;
    /** State income tax as one flat rate. */
    stateTaxBps: number | null;
    localTaxBps: number | null;
    deduction: 'auto' | 'standard' | 'itemize' | null;
    retirementTaxRateBps: number | null;
  };
  credit: {
    scores: CreditScore[] | null;
    latePayments: LatePayment[] | null;
    oldestAccountYears: number | null;
    accountCount: number | null;
    hardInquiries: number | null;
    plannedBorrowing: PlannedLoan[] | null;
    rateTable: RateRow[] | null;
    refinanceOffers: RefinanceOffer[] | null;
  };
  simulation: {
    returnMeanBps: number | null;
    returnSdBps: number | null;
    feesBps: number | null;
    inflationBps: number | null;
    shortfallAprBps: number | null;
    correlationMarketLayoffBps: number | null;
    correlationMarketBonusBps: number | null;
    correlationLayoffBonusBps: number | null;
    runs: number | null;
    seed: number | null;
    goalWeights: Partial<Record<Goal, number>>;
  };
  strategies: {
    emergencyFundMonths: number | null;
    investSpreadThresholdAprBps: number | null;
    bonusRule: 'same' | 'split' | null;
    bonusSplit: SplitForm | null;
    refundRule: 'same_as_bonus' | 'split' | null;
    refundSplit: SplitForm | null;
    refinance: 'never' | 'when_worth_it' | null;
    refinanceMinSavingsCents: number | null;
    preBorrowingMonths: number | null;
  };
}

export interface IncomeStream {
  key: string;
  payer: string;
  accountId: string;
  ownerUserId: string;
  accountName: string;
  institutionName: string;
  frequency: PayFrequency | 'UNKNOWN';
  netPayCents: number;
  monthlyNetCents: number | null;
  paychecks: number;
  lastDate: string;
  bonuses: Array<{ date: string; amountCents: number }>;
}

export interface DerivedDebt {
  accountId: string;
  ownerUserId: string;
  name: string;
  institutionName: string;
  mask: string | null;
  type: AccountType;
  subtype: string | null;
  balanceCents: number;
  creditLimitCents: number | null;
  aprBps: number | null;
  aprSource: TermSource;
  aprs: Array<{ type: string; bps: number; balanceSubjectCents: number | null }>;
  minimumPaymentCents: number | null;
  minimumPaymentSource: TermSource;
  nextPaymentDueDate: string | null;
  dueDateSource: TermSource;
  statementDay: number | null;
  dueDay: number | null;
  isOverdue: boolean | null;
  paidInFull: boolean | null;
  remainingTermMonths: number | null;
  loanDetails:
    | { kind: 'mortgage'; rateType: 'fixed' | 'variable' | null; hasPmi: boolean | null; hasPrepaymentPenalty: boolean | null; escrowBalanceCents: number | null; maturityDate: string | null }
    | { kind: 'student'; loanName: string | null; guarantor: string | null; repaymentPlanType: string | null; repaymentPlanDescription: string | null; loanStatusType: string | null; pslfPaymentsMade: number | null; pslfPaymentsRemaining: number | null }
    | null;
}

export type RetirementBucket = 'traditional' | 'roth' | 'taxable' | 'hsa';

export interface DerivedHousehold {
  asOf: string;
  users: Array<{ id: string; displayName: string }>;
  incomeStreams: IncomeStream[];
  spending: {
    essentialMonthlyCents: number;
    discretionaryMonthlyCents: number;
    monthsOfData: number;
    seasonalBills: Array<{ month: number; extraCents: number }>;
  } | null;
  debts: DerivedDebt[];
  assets: {
    cashCents: number;
    cashAccounts: Array<{ accountId: string; name: string; institutionName: string; balanceCents: number; apyBps: number | null }>;
    savingsApyBps: number | null;
    buckets: Record<RetirementBucket, number>;
    investmentAccounts: Array<{ accountId: string; name: string; institutionName: string; bucket: RetirementBucket; balanceCents: number }>;
  };
  credit: { utilizationBps: number | null; anyOverdue: boolean };
}

/** Assumption defaults the server fills in for blank fields (src/simulation/resolve.ts DEFAULTS). */
export interface SimulationDefaults {
  earner: {
    annualRaiseBps: number;
    bonusRatings: Outcome[];
    companyFactors: Outcome[];
    jobLossProbabilityBps: number;
    jobLossMonths: number;
    traditionalShareBps: number;
  };
  spending: { cuttableBps: number; expenseInflationBps: number };
  assets: { minimumCheckingCents: number; savingsApyBps: number };
  taxes: { dependents: number; stateTaxBps: number; localTaxBps: number; deduction: 'auto' | 'standard' | 'itemize'; retirementTaxRateBps: number };
  simulation: {
    returnMeanBps: number;
    returnSdBps: number;
    feesBps: number;
    inflationBps: number;
    shortfallAprBps: number;
    correlationMarketLayoffBps: number;
    correlationMarketBonusBps: number;
    correlationLayoffBonusBps: number;
    runs: number;
    seed: number;
    goalWeight: number;
  };
  strategies: {
    emergencyFundMonths: number;
    investSpreadThresholdAprBps: number;
    bonusRule: 'same' | 'split';
    bonusSplit: Split;
    refundRule: 'same_as_bonus' | 'split';
    refinance: 'never' | 'when_worth_it';
    refinanceMinSavingsCents: number;
    preBorrowingMonths: number;
  };
  cardMinimum: { rule: 'fixed' | 'percent' | 'percent_plus_interest'; percentBps: number; floorCents: number };
}

export interface MissingInput {
  path: string;
  label: string;
}

export interface SimulationView {
  derived: DerivedHousehold;
  form: SimulationForm;
  saved: boolean;
  defaults: SimulationDefaults;
  missing: MissingInput[];
}

export interface RunAccepted {
  runId: string;
  status: 'running';
}

// ─── Results (src/simulation/scorecard.ts, src/services/simulationService.ts) ───

/** `engine_not_implemented` is left on runs submitted before the engine existed. */
export type RunStatus = 'running' | 'done' | 'failed' | 'engine_not_implemented';

export interface RunView {
  runId: string;
  status: RunStatus;
  createdAt: string;
  results: SimulationResults | null;
  error: string | null;
}

export type MetricId =
  | 'interest'
  | 'debtFreeMonth'
  | 'firstPayoffMonth'
  | 'payoffsYear1'
  | 'lowestBuffer'
  | 'missedPaymentRuns'
  | 'tapped401kRuns'
  | 'shortfallBorrowing'
  | 'retirement'
  | 'netWorth5y'
  | 'netWorth10y'
  | 'netWorthEnd'
  | 'flexibleMonth'
  | 'monthsOver30Utilization'
  | 'plannedLoanScore'
  | 'plannedLoanInterest';

export interface MetricDef {
  id: MetricId;
  label: string;
  /** month: a month number from the start (1 = the first simulated month); months: a duration; score: a credit score. */
  unit: 'cents' | 'month' | 'months' | 'percent' | 'count' | 'score';
  better: 'lower' | 'higher';
  goal: Goal;
  /** Share of runs, the same in every percentile. */
  rate?: true;
  /** Left out of results when no strategy has a value. */
  optional?: true;
}

/** A metric across runs. null where it never happened within the horizon. */
export interface Stat {
  p10: number | null;
  p50: number | null;
  p90: number | null;
}

export type SeriesId = 'totalDebt' | 'netWorth' | 'bufferMonths' | 'obligations' | 'creditScore';

export interface Band {
  p10: Array<number | null>;
  p50: Array<number | null>;
  p90: Array<number | null>;
}

export interface StrategyResult {
  id: string;
  label: string;
  description: string;
  metrics: Record<MetricId, Stat | null>;
  overallScore: number;
  /** `creditScore` is missing from runs saved before scores were modelled. */
  series: Record<Exclude<SeriesId, 'creditScore'>, Band> & { creditScore?: Band };
}

/** Money is in today's dollars (cents). */
export interface SimulationResults {
  version: 1;
  asOf: string;
  months: string[];
  runs: number;
  seed: number;
  deterministic: boolean;
  metrics: MetricDef[];
  strategies: StrategyResult[];
  winners: Record<MetricId | 'overall', string[]>;
  /** Planned loans within the horizon; missing from runs saved before planned borrowing was modelled. */
  plannedLoans?: Array<{ month: string; label: string }>;
  notes: string[];
}
