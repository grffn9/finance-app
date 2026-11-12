import type {
  Band,
  DebtForm,
  DerivedDebt,
  DerivedHousehold,
  EarnerForm,
  MetricDef,
  MetricId,
  PathMonth,
  PathView,
  RunView,
  SensitivityResults,
  SensitivityStrategy,
  SimulationDefaults,
  SimulationForm,
  SimulationResults,
  SimulationView,
  Stat,
  StrategyResult,
} from '../simulation/types';

const nulls = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, null])) as Record<K, null>;

export const blankEarner = (userId: string): EarnerForm => ({
  userId,
  ...nulls([
    'grossSalaryCents', 'payFrequency', 'annualRaiseBps', 'bonusTargetCents', 'bonusMonths', 'bonusRatings', 'companyFactors',
    'jobLossProbabilityBps', 'jobLossMonths', 'jobEndMonth', 'jobExtensionChanceBps', 'unemploymentWeeklyCents', 'unemploymentMaxWeeks', 'severanceWeeks',
    'disabilityBenefitBps', 'disabilityWaitingDays', 'age', 'retirementAge', 'socialSecurityMonthlyCents', 'contributionBps',
    'traditionalShareBps', 'matchBps', 'matchCapBps', 'vestingYears', 'vestingSchedule', 'hireMonth', 'matchOnBonus', 'matchTrueUp', 'planOffersLoans', 'additionalPlans',
  ] as const),
});

export const blankDebt = (accountId: string): DebtForm => ({
  accountId,
  ...nulls([
    'aprBps', 'minimumPaymentCents', 'statementDay', 'dueDay', 'remainingTermMonths', 'paidInFull', 'minimumRule', 'minimumPercentBps',
    'minimumFloorCents', 'promoAprBps', 'promoEndDate', 'deferredInterest', 'penaltyAprBps', 'lateFeeCents', 'variableIndex',
    'variableMarginBps', 'secured', 'collateralValueCents', 'collateralDepreciationBps', 'prepaymentPenalty', 'taxDeductible',
    'studentLoanType', 'repaymentPlan', 'pslfPaymentsMade', 'homeValueCents', 'pmiMonthlyCents', 'pmiDropLtvBps', 'escrowMonthlyCents',
  ] as const),
});

export const card = (over: Partial<DerivedDebt> = {}): DerivedDebt => ({
  accountId: 'acc_venture',
  ownerUserId: 'u_alex',
  name: 'Venture',
  institutionName: 'Capital One',
  mask: '9999',
  type: 'credit',
  subtype: 'credit card',
  balanceCents: 120_000,
  creditLimitCents: 500_000,
  aprBps: 2499,
  aprSource: 'provider',
  aprs: [{ type: 'purchase_apr', bps: 2499, balanceSubjectCents: 120_000 }],
  minimumPaymentCents: 4_000,
  minimumPaymentSource: 'provider',
  nextPaymentDueDate: '2026-11-20',
  dueDateSource: 'provider',
  statementDay: 25,
  dueDay: 20,
  isOverdue: false,
  paidInFull: false,
  remainingTermMonths: null,
  loanDetails: null,
  ...over,
});

export const studentLoan = (): DerivedDebt =>
  card({
    accountId: 'acc_loan',
    ownerUserId: 'u_sam',
    name: 'Direct Loan',
    institutionName: 'Nelnet',
    mask: null,
    type: 'loan',
    subtype: 'student',
    balanceCents: 2_500_000,
    creditLimitCents: null,
    aprBps: 525,
    aprs: [],
    minimumPaymentCents: 21_000,
    paidInFull: null,
    remainingTermMonths: 105,
    statementDay: null,
    loanDetails: {
      kind: 'student', loanName: 'Direct Consolidated', guarantor: 'DEPT OF ED', repaymentPlanType: 'income-driven repayment',
      repaymentPlanDescription: 'SAVE', loanStatusType: 'repayment', pslfPaymentsMade: 60, pslfPaymentsRemaining: 60,
    },
  });

export const derivedHousehold = (over: Partial<DerivedHousehold> = {}): DerivedHousehold => ({
  asOf: '2026-11-05',
  users: [
    { id: 'u_alex', displayName: 'Alex' },
    { id: 'u_sam', displayName: 'Sam' },
  ],
  incomeStreams: [
    {
      key: 'acc_chk:ACME PAYROLL', payer: 'ACME PAYROLL', accountId: 'acc_chk', ownerUserId: 'u_alex', accountName: 'Checking',
      institutionName: 'Charles Schwab', frequency: 'BIWEEKLY', netPayCents: 210_000, monthlyNetCents: 455_000, paychecks: 20,
      lastDate: '2026-10-30', bonuses: [{ date: '2026-03-13', amountCents: 900_000 }],
    },
  ],
  spending: { essentialMonthlyCents: 300_000, discretionaryMonthlyCents: 100_000, monthsOfData: 12, seasonalBills: [{ month: 12, extraCents: 90_000 }] },
  debts: [card(), studentLoan()],
  assets: {
    cashCents: 2_000_000,
    cashAccounts: [],
    savingsApyBps: 400,
    buckets: { traditional: 0, roth: 0, taxable: 0, hsa: 0 },
    investmentAccounts: [],
  },
  credit: { utilizationBps: 2400, anyOverdue: false },
  ...over,
});

export const defaults: SimulationDefaults = {
  earner: {
    annualRaiseBps: 300,
    bonusRatings: [
      { label: 'Below expectations', probabilityBps: 1000, multiplierBps: 5000 },
      { label: 'Meets expectations', probabilityBps: 7000, multiplierBps: 10_000 },
      { label: 'Exceeds expectations', probabilityBps: 2000, multiplierBps: 13_000 },
    ],
    companyFactors: [
      { label: 'Normal year', probabilityBps: 8000, multiplierBps: 10_000 },
      { label: 'Weak year', probabilityBps: 2000, multiplierBps: 5000 },
    ],
    jobLossProbabilityBps: 300,
    jobLossMonths: 4,
    traditionalShareBps: 10_000,
    vestingSchedule: 'graded',
  },
  spending: { cuttableBps: 5000, expenseInflationBps: 300 },
  assets: { minimumCheckingCents: 100_000, savingsApyBps: 0 },
  taxes: { dependents: 0, stateTaxBps: 500, localTaxBps: 0, deduction: 'auto', retirementTaxRateBps: 1500 },
  simulation: {
    returnMeanBps: 700, returnSdBps: 1500, feesBps: 20, inflationBps: 250, shortfallAprBps: 2500,
    correlationMarketLayoffBps: 3000, correlationMarketBonusBps: 4000, correlationLayoffBonusBps: 3000, runs: 1000, seed: 42, goalWeight: 5,
  },
  strategies: {
    emergencyFundMonths: 3, investSpreadThresholdAprBps: 700, bonusRule: 'same', bonusSplit: { debtBps: 5000, emergencyBps: 3000, spendBps: 2000 },
    refundRule: 'same_as_bonus', refinance: 'never', refinanceMinSavingsCents: 50_000, preBorrowingMonths: 6,
  },
  cardMinimum: { rule: 'percent_plus_interest', percentBps: 100, floorCents: 2500 },
};

export const blankForm = (h: DerivedHousehold = derivedHousehold()): SimulationForm => ({
  version: 1,
  earners: h.users.map((u) => blankEarner(u.id)),
  incomeAssignments: {},
  spending: nulls(['essentialMonthlyCents', 'discretionaryMonthlyCents', 'cuttableBps', 'expenseInflationBps', 'seasonalBills', 'plannedExpenses', 'recurringExpenses', 'healthcareOopMaxCents'] as const),
  debts: h.debts.map((d) => blankDebt(d.accountId)),
  assets: nulls(['cashCents', 'minimumCheckingCents', 'savingsApyBps', 'traditionalCents', 'rothCents', 'taxableCents', 'hsaCents', 'hsaInvested'] as const),
  taxes: nulls(['filingStatus', 'dependents', 'state', 'stateTaxBps', 'localTaxBps', 'deduction', 'retirementTaxRateBps'] as const),
  credit: nulls(['scores', 'latePayments', 'oldestAccountYears', 'accountCount', 'hardInquiries', 'plannedBorrowing', 'rateTable', 'refinanceOffers'] as const),
  simulation: {
    ...nulls(['returnMeanBps', 'returnSdBps', 'feesBps', 'inflationBps', 'shortfallAprBps', 'correlationMarketLayoffBps', 'correlationMarketBonusBps', 'correlationLayoffBonusBps', 'runs', 'seed'] as const),
    goalWeights: {},
  },
  strategies: nulls(['emergencyFundMonths', 'investSpreadThresholdAprBps', 'bonusRule', 'bonusSplit', 'refundRule', 'refundSplit', 'refinance', 'refinanceMinSavingsCents', 'preBorrowingMonths'] as const),
});

export const simulationView = (over: Partial<SimulationView> = {}): SimulationView => ({
  derived: derivedHousehold(),
  form: blankForm(),
  saved: false,
  defaults,
  missing: [
    { path: 'earners.u_alex.grossSalaryCents', label: 'Alex: gross salary' },
    { path: 'taxes.state', label: 'State' },
  ],
  ...over,
});

// ─── Results ─────────────────────────────────────────────────────────────────

const stat = (p10: number | null, p50: number | null, p90: number | null): Stat => ({ p10, p50, p90 });
const flat = (n: number | null): Stat => stat(n, n, n);
const band = (values: number[]): Band => ({ p10: values.map((v) => v * 0.9), p50: values, p90: values.map((v) => v * 1.1) });

export const METRIC_DEFS: MetricDef[] = [
  { id: 'interest', label: 'Total interest', unit: 'cents', better: 'lower', goal: 'interest' },
  { id: 'debtFreeMonth', label: 'Debt-free (not counting the mortgage)', unit: 'month', better: 'lower', goal: 'debtFree' },
  { id: 'firstPayoffMonth', label: 'First debt paid off', unit: 'month', better: 'lower', goal: 'motivation' },
  { id: 'payoffsYear1', label: 'Debts paid off in year 1', unit: 'count', better: 'higher', goal: 'motivation' },
  { id: 'lowestBuffer', label: 'Lowest cash buffer', unit: 'months', better: 'higher', goal: 'safety' },
  { id: 'missedPaymentRuns', label: 'Runs with a missed payment', unit: 'percent', better: 'lower', goal: 'safety', rate: true },
  { id: 'tapped401kRuns', label: 'Runs that tap the 401(k)', unit: 'percent', better: 'lower', goal: 'safety', rate: true },
  { id: 'shortfallBorrowing', label: 'Shortfall borrowing', unit: 'cents', better: 'lower', goal: 'safety' },
  { id: 'retirement', label: 'Retirement savings after tax', unit: 'cents', better: 'higher', goal: 'retirement' },
  { id: 'retirementReadiness', label: 'Retirement income vs. today’s spending', unit: 'percent', better: 'higher', goal: 'retirement' },
  { id: 'netWorth5y', label: 'Net worth at 5 years', unit: 'cents', better: 'higher', goal: 'wealth' },
  { id: 'netWorth10y', label: 'Net worth at 10 years', unit: 'cents', better: 'higher', goal: 'wealth' },
  { id: 'netWorthEnd', label: 'Net worth at retirement', unit: 'cents', better: 'higher', goal: 'wealth' },
  { id: 'monthsOver30Utilization', label: 'Months over 30% card utilization', unit: 'months', better: 'lower', goal: 'credit' },
  { id: 'plannedLoanScore', label: 'Credit score at the planned loan', unit: 'score', better: 'higher', goal: 'credit', optional: true },
  { id: 'plannedLoanInterest', label: 'Interest on planned loans', unit: 'cents', better: 'lower', goal: 'credit', optional: true },
];

/**
 * Two strategies over two years: avalanche pays less interest, minimums only never clears its
 * debt. A car loan in March 2028; avalanche's score climbs faster.
 */
export const simulationResults = (): SimulationResults => {
  const months = Array.from({ length: 24 }, (_, i) => `${2027 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`);
  const metrics = (over: Partial<Record<MetricId, Stat | null>>): Partial<Record<MetricId, Stat | null>> => ({
    interest: stat(1_000_000, 1_200_000, 1_500_000),
    debtFreeMonth: null,
    firstPayoffMonth: flat(6),
    payoffsYear1: flat(1),
    lowestBuffer: stat(0.8, 1.5, 2.2),
    missedPaymentRuns: flat(10),
    tapped401kRuns: flat(4),
    shortfallBorrowing: flat(0),
    retirement: stat(20_000_000, 25_000_000, 30_000_000),
    retirementReadiness: stat(70, 85, 102),
    netWorth5y: null,
    netWorth10y: null,
    netWorthEnd: stat(10_000_000, 12_000_000, 14_000_000),
    flexibleMonth: flat(12),
    monthsOver30Utilization: flat(24),
    plannedLoanScore: stat(690, 712, 731),
    plannedLoanInterest: stat(300_000, 320_000, 350_000),
    ...over,
  });
  const strategy = (id: string, label: string, over: Partial<Record<MetricId, Stat | null>>, debt: number[], overall: number, climb: number): StrategyResult => ({
    id,
    label,
    description: `${label} description`,
    metrics: metrics(over),
    overallScore: overall,
    series: {
      totalDebt: band(debt),
      netWorth: band(debt.map((d) => 5_000_000 - d)),
      bufferMonths: band(months.map(() => 1.5)),
      obligations: band(months.map(() => 40_000)),
      creditScore: band(months.map((_, i) => 690 + Math.round(i * climb))),
    },
  });
  const minimumsDebt = months.map((_, i) => 3_000_000 - i * 50_000);
  const avalancheDebt = months.map((_, i) => Math.max(0, 3_000_000 - i * 160_000));
  const avalancheOver: Partial<Record<MetricId, Stat | null>> = {
    debtFreeMonth: stat(18, 20, null),
    monthsOver30Utilization: flat(12),
    plannedLoanScore: flat(745),
    plannedLoanInterest: stat(250_000, 270_000, 290_000),
  };
  const minimumsOver: Partial<Record<MetricId, Stat | null>> = { interest: stat(2_500_000, 2_800_000, 3_300_000) };
  /** A strategy in a sensitivity variant: the base's metrics with `over` applied. */
  const variantRow = (id: string, over: Partial<Record<MetricId, Stat | null>>, overallScore: number, totalDebt?: number[]): SensitivityStrategy => ({
    id,
    metrics: metrics({ ...(id === 'avalanche' ? avalancheOver : minimumsOver), ...over }),
    overallScore,
    ...(totalDebt ? { totalDebt } : {}),
  });
  const sensitivity: SensitivityResults = {
    runs: 200,
    base: [variantRow('minimums-only', {}, 20), variantRow('avalanche', {}, 80)],
    variants: [
      {
        id: 'bonus0',
        group: 'bonus',
        label: 'No bonus (0×)',
        strategies: [
          variantRow('minimums-only', { interest: stat(2_700_000, 3_000_000, 3_500_000) }, 20, minimumsDebt.map((d) => d + 100_000)),
          variantRow('avalanche', { interest: stat(1_200_000, 1_400_000, 1_700_000), debtFreeMonth: stat(20, 22, null) }, 80, avalancheDebt),
        ],
      },
      {
        id: 'bonus1',
        group: 'bonus',
        label: 'Bonus at target (1×) every year',
        strategies: [variantRow('minimums-only', {}, 20, minimumsDebt), variantRow('avalanche', {}, 80, avalancheDebt)],
      },
      {
        id: 'bonusMax',
        group: 'bonus',
        label: 'Bonus at 1.56× every year',
        strategies: [
          variantRow('minimums-only', { interest: stat(2_300_000, 2_600_000, 3_000_000) }, 20, minimumsDebt.map((d) => Math.max(0, d - 100_000))),
          variantRow('avalanche', { interest: stat(900_000, 1_000_000, 1_200_000) }, 80, avalancheDebt),
        ],
      },
      {
        id: 'returnsLow',
        group: 'returns',
        label: 'Returns at 5% (2 points lower)',
        strategies: [
          variantRow('minimums-only', { retirement: stat(17_000_000, 22_000_000, 27_000_000) }, 20),
          variantRow('avalanche', { retirement: stat(17_000_000, 22_000_000, 27_000_000) }, 80),
        ],
      },
    ],
  };
  return {
    version: 1,
    asOf: '2026-12-15',
    months,
    runs: 1000,
    seed: 42,
    deterministic: false,
    metrics: METRIC_DEFS,
    strategies: [
      strategy('minimums-only', 'Minimums only', minimumsOver, minimumsDebt, 20, 1),
      strategy('avalanche', 'Avalanche', avalancheOver, avalancheDebt, 80, 3),
    ],
    winners: {
      interest: ['avalanche'], debtFreeMonth: ['avalanche'], firstPayoffMonth: [], payoffsYear1: [], lowestBuffer: [], missedPaymentRuns: [],
      tapped401kRuns: [], shortfallBorrowing: [], retirement: [], netWorth5y: [], netWorth10y: [], netWorthEnd: [], flexibleMonth: [], monthsOver30Utilization: ['avalanche'],
      plannedLoanScore: ['avalanche'], plannedLoanInterest: ['avalanche'], overall: ['avalanche'],
    },
    plannedLoans: [{ month: '2028-03', label: 'Auto loan' }],
    notes: ['Credit scores are estimated from rules of thumb, starting from the lowest score entered.'],
    sensitivity,
  };
};

export const runView = (over: Partial<RunView> = {}): RunView => ({
  runId: 'run_1',
  status: 'done',
  createdAt: '2026-11-05T12:00:00.000Z',
  results: simulationResults(),
  error: null,
  ...over,
});

const noEvents = { missedPayments: [], shortfallBorrowingCents: 0, tapped401k: false, newLoans: [], refinanced: [], pmiRemoved: [] };

/** One month of a replayed path: a card and a loan, $5,000 take-home pay. */
export const pathMonth = (i: number, over: Partial<PathMonth> = {}): PathMonth => ({
  month: `2027-${String(i + 1).padStart(2, '0')}`,
  debts: {
    card: { balanceCents: 300_000 - i * 100_000, interestCents: 6_000, paidCents: 100_000 },
    loan: { balanceCents: 1_000_000, interestCents: 5_000, paidCents: 30_000 },
  },
  totalDebtCents: 1_300_000 - i * 100_000,
  openDebts: 2,
  interestCents: 11_000,
  interestAfterTaxCents: 10_000,
  cumulativeInterestCents: 11_000 * (i + 1),
  cumulativeInterestAfterTaxCents: 10_000 * (i + 1),
  obligationsCents: 60_000,
  utilizationBps: 3000 - i * 1000,
  creditScore: 700 + i,
  scoreBand: 'good',
  grossPayCents: 700_000,
  bonusGrossCents: 0,
  bonusNetCents: 0,
  taxRefundCents: 0,
  taxOwedCents: 0,
  taxCents: 200_000,
  netPayCents: 500_000,
  leftoverCents: 100_000,
  matchCents: 20_000,
  unvestedMatchCents: 0,
  cashCents: 1_000_000,
  bufferMonths: 2.5,
  traditionalCents: 5_000_000,
  rothCents: 1_000_000,
  taxableCents: 0,
  hsaCents: 0,
  netWorthCents: 5_700_000,
  events: noEvents,
  ...over,
});

/** Avalanche's expected path over three months; the second month misses a card payment and drops PMI. */
export const pathView = (over: Partial<PathView> = {}): PathView => ({
  runId: 'run_1',
  strategyId: 'avalanche',
  label: 'Avalanche',
  run: null,
  runs: 1000,
  debts: [
    { id: 'card', name: 'Venture' },
    { id: 'loan', name: 'Direct Loan' },
  ],
  deflators: [1, 1.25, 1.5],
  months: [
    pathMonth(0),
    pathMonth(1, { events: { ...noEvents, missedPayments: ['card'], pmiRemoved: ['loan'], shortfallBorrowingCents: 125_000, tapped401k: true } }),
    pathMonth(2),
  ],
  ...over,
});
