import type { DerivedDebt, DerivedHousehold, EarnerForm, DebtForm, SimulationDefaults, SimulationForm, SimulationView } from '../simulation/types';

const nulls = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, null])) as Record<K, null>;

export const blankEarner = (userId: string): EarnerForm => ({
  userId,
  ...nulls([
    'grossSalaryCents', 'payFrequency', 'annualRaiseBps', 'bonusTargetCents', 'bonusMonths', 'bonusRatings', 'companyFactors',
    'jobLossProbabilityBps', 'jobLossMonths', 'jobEndMonth', 'jobExtensionChanceBps', 'unemploymentWeeklyCents', 'unemploymentMaxWeeks', 'severanceWeeks',
    'disabilityBenefitBps', 'disabilityWaitingDays', 'age', 'retirementAge', 'socialSecurityMonthlyCents', 'contributionBps',
    'traditionalShareBps', 'matchBps', 'matchCapBps', 'vestingYears', 'matchOnBonus', 'matchTrueUp', 'planOffersLoans', 'additionalPlans',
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
  },
  spending: { cuttableBps: 5000, expenseInflationBps: 300 },
  assets: { minimumCheckingCents: 100_000, savingsApyBps: 0 },
  taxes: { dependents: 0, localTaxBps: 0, deduction: 'auto', retirementTaxRateBps: 1500 },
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
  taxes: nulls(['filingStatus', 'dependents', 'state', 'localTaxBps', 'deduction', 'retirementTaxRateBps'] as const),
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
  strategies: [
    {
      id: 'avalanche',
      label: 'Avalanche',
      description: 'Put every spare dollar on the highest-APR debt first. Least interest paid.',
      steps: ['Extra payments on debts, highest APR first', 'Save or invest the rest'],
    },
    {
      id: 'snowball',
      label: 'Snowball',
      description: 'Put every spare dollar on the smallest balance first. Fastest early payoffs.',
      steps: ['Extra payments on debts, smallest balance first', 'Save or invest the rest'],
    },
    {
      id: 'hybrid',
      label: 'Hybrid',
      description: 'Get the match, keep one month of essentials, pay down debts by highest APR, then finish the emergency fund.',
      steps: [
        'Get the full employer match',
        'Emergency fund to 1 month of essentials',
        'Extra payments on debts, highest APR first',
        'Emergency fund to 3 months of essentials',
        'Save or invest the rest',
      ],
    },
  ],
  ...over,
});
