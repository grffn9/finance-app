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
  vestingSchedule: VestingSchedule | null;
  /** When the current job started, YYYY-MM: service toward vesting counts from here. */
  hireMonth: string | null;
  matchOnBonus: boolean | null;
  matchTrueUp: boolean | null;
  planOffersLoans: boolean | null;
  additionalPlans: AdditionalPlan[] | null;
}

/** Cliff: no match vests until the full vesting period, then all of it. Graded: an equal share each full year. */
export type VestingSchedule = 'cliff' | 'graded';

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
  /** The bank never sent a balance, so `balanceCents` is 0. */
  balanceMissing?: boolean;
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
    /** A null balance is one the bank never sent; the totals count it as 0. */
    cashAccounts: Array<{ accountId: string; name: string; institutionName: string; balanceCents: number | null; apyBps: number | null }>;
    savingsApyBps: number | null;
    buckets: Record<RetirementBucket, number>;
    investmentAccounts: Array<{ accountId: string; name: string; institutionName: string; bucket: RetirementBucket; balanceCents: number | null }>;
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
    vestingSchedule: VestingSchedule;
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

export interface ProfilePrefillSummary {
  userId: string;
  incomeCents: number | null;
  payFrequency: PayFrequency | null;
  bonusCents: number | null;
  bonusMonths: number[];
  taxState: string | null;
  effectiveStateTaxBps: number | null;
  manualAssets: {
    cashCents: number;
    taxableCents: number;
    traditionalCents: number;
    rothCents: number;
    hsaCents: number;
  };
}

export interface SimulationView {
  derived: DerivedHousehold;
  form: SimulationForm;
  saved: boolean;
  defaults: SimulationDefaults;
  missing: MissingInput[];
  profile?: ProfilePrefillSummary | null;
}

export interface RunAccepted {
  runId: string;
  status: 'running';
}

// ─── Results (src/simulation/scorecard.ts, src/services/simulationService.ts) ───

/** `engine_not_implemented` is left on runs submitted before the engine existed. */
/** `hidden`: the run includes another member's debt that is no longer shared; `error` says so. */
export type RunStatus = 'running' | 'done' | 'failed' | 'hidden' | 'engine_not_implemented';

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
  | 'debtFreeAllMonth'
  | 'firstPayoffMonth'
  | 'payoffsYear1'
  | 'lowestBuffer'
  | 'missedPaymentRuns'
  | 'tapped401kRuns'
  | 'shortfallBorrowing'
  | 'retirement'
  | 'retirementReadiness'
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
  /** Left out of results unless the household has or plans a mortgage. */
  mortgageOnly?: true;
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
  /** Older runs lack metrics added since; a run only shows the metrics in its own `metrics` list. */
  metrics: Partial<Record<MetricId, Stat | null>>;
  overallScore: number;
  /** `creditScore` is missing from runs saved before scores were modelled. */
  series: Record<Exclude<SeriesId, 'creditScore'>, Band> & { creditScore?: Band };
}

/** One strategy's scorecard in a sensitivity variant. */
export interface SensitivityStrategy {
  id: string;
  /** Older runs may lack metrics added since. */
  metrics: Partial<Record<MetricId, Stat | null>>;
  overallScore: number;
  /** Median total debt over time; bonus variants only. */
  totalDebt?: Array<number | null>;
}

export type SensitivityGroup = 'bonus' | 'returns' | 'jobLoss' | 'borrowing';

/** The scorecard rerun with one input changed at a time, against the base over the same runs. */
export interface SensitivityResults {
  runs: number;
  base: SensitivityStrategy[];
  variants: Array<{ id: string; group: SensitivityGroup; label: string; strategies: SensitivityStrategy[] }>;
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
  winners: Partial<Record<MetricId, string[]>> & { overall: string[] };
  /** Planned loans within the horizon; missing from runs saved before planned borrowing was modelled. */
  plannedLoans?: Array<{ month: string; label: string }>;
  notes: string[];
  /** Missing from runs saved before sensitivity runs were added. */
  sensitivity?: SensitivityResults;
}

// ─── One replayed path (GET /api/simulation/runs/:id/paths/:strategyId) ──────

/** One month of one strategy's path (src/simulation/engine.ts MonthRecord). Money in that month's dollars. */
export interface PathMonth {
  month: string;
  debts: Record<string, { balanceCents: number; interestCents: number; paidCents: number }>;
  totalDebtCents: number;
  openDebts: number;
  interestCents: number;
  interestAfterTaxCents: number;
  cumulativeInterestCents: number;
  cumulativeInterestAfterTaxCents: number;
  obligationsCents: number;
  utilizationBps: number | null;
  creditScore: number | null;
  scoreBand: ScoreBand | null;
  grossPayCents: number;
  /** Withholding on pay and on any bonus. */
  taxCents: number;
  netPayCents: number;
  /** A bonus paid this month, before and after deferrals and withholding; kept apart from `netPayCents`. */
  bonusGrossCents: number;
  bonusNetCents: number;
  /** April: last year's income tax settled. A refund goes by the refund rule; an amount owed comes out of `leftoverCents`. */
  taxRefundCents: number;
  taxOwedCents: number;
  leftoverCents: number;
  matchCents: number;
  /** Match paid in during the simulation and not yet vested (part of the Traditional balance). */
  unvestedMatchCents: number;
  cashCents: number;
  bufferMonths: number | null;
  traditionalCents: number;
  rothCents: number;
  taxableCents: number;
  hsaCents: number;
  netWorthCents: number;
  events: {
    missedPayments: string[];
    shortfallBorrowingCents: number;
    tapped401k: boolean;
    newLoans: string[];
    refinanced: string[];
    pmiRemoved: string[];
  };
}

export interface PathView {
  runId: string;
  strategyId: string;
  label: string;
  /** The Monte Carlo run replayed (1 = the first), or null for the expected (deterministic) path. */
  run: number | null;
  runs: number;
  /** Every debt in `months[].debts`, with its name. */
  debts: Array<{ id: string; name: string }>;
  /** Divide a month's money by its deflator for today's dollars. */
  deflators: number[];
  months: PathMonth[];
}
