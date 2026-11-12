import type { SimulationInputs } from '../src/simulation/resolve.js';
import { buildStrategies, type StrategySettings } from '../src/simulation/strategies.js';

/**
 * Engine inputs built directly, as `resolveInputs` would return them, for a household small enough
 * to check by hand: one earner, no spending, no taxes beyond what a test sets.
 */

type Inputs = SimulationInputs;
export type EarnerInput = Inputs['earners'][number];
export type DebtInput = Inputs['debts'][number];

export const earner = (over: Partial<EarnerInput> = {}): EarnerInput => ({
  userId: 'u_alex',
  name: 'Alex',
  grossSalaryCents: 12_000_000,
  payFrequency: 'MONTHLY',
  netMonthlyPayCents: null,
  bonusHistory: [],
  annualRaiseBps: 0,
  bonusTargetCents: 0,
  bonusMonths: [],
  bonusRatings: [{ label: 'Meets', probabilityBps: 10_000, multiplierBps: 10_000 }],
  companyFactors: [{ label: 'Normal', probabilityBps: 10_000, multiplierBps: 10_000 }],
  jobLossProbabilityBps: 0,
  jobLossMonths: 0,
  jobEnd: null,
  unemploymentWeeklyCents: null,
  unemploymentMaxWeeks: null,
  severanceWeeks: null,
  disabilityBenefitBps: null,
  disabilityWaitingDays: null,
  age: 40,
  retirementAge: 43,
  socialSecurityMonthlyCents: null,
  contributionBps: 0,
  traditionalShareBps: 10_000,
  matchBps: 0,
  matchCapBps: 0,
  vestingYears: 0,
  vestingSchedule: 'graded',
  hireMonth: null,
  matchOnBonus: false,
  matchTrueUp: false,
  planOffersLoans: false,
  additionalPlans: [],
  ...over,
});

export const loan = (over: Partial<DebtInput> = {}): DebtInput => ({
  accountId: 'loan',
  name: 'Personal loan',
  institutionName: 'Bank',
  type: 'loan',
  subtype: 'personal',
  balanceCents: 1_000_000,
  creditLimitCents: null,
  aprBps: 600,
  aprs: [],
  minimumPaymentCents: 30_422,
  minimumRule: 'fixed',
  minimumPercentBps: null,
  minimumFloorCents: null,
  statementDay: null,
  dueDay: null,
  paidInFull: null,
  isOverdue: false,
  promoAprBps: null,
  promoEndDate: null,
  deferredInterest: false,
  penaltyAprBps: null,
  lateFeeCents: null,
  rateType: 'fixed',
  variableIndex: null,
  variableMarginBps: null,
  remainingTermMonths: 36,
  secured: false,
  collateralValueCents: null,
  collateralDepreciationBps: null,
  prepaymentPenalty: false,
  taxDeductible: false,
  student: null,
  mortgage: null,
  ownerUserId: null,
  ...over,
});

export const card = (over: Partial<DebtInput> = {}): DebtInput =>
  loan({
    accountId: 'card',
    name: 'Card',
    type: 'credit',
    subtype: 'credit card',
    balanceCents: 500_000,
    creditLimitCents: 1_000_000,
    aprBps: 2400,
    minimumPaymentCents: 10_000,
    minimumRule: 'percent_plus_interest',
    minimumPercentBps: 100,
    minimumFloorCents: 2_500,
    paidInFull: false,
    remainingTermMonths: null,
    ...over,
  });

export interface InputsOverrides {
  asOf?: string;
  earners?: EarnerInput[];
  debts?: DebtInput[];
  spending?: Partial<Inputs['spending']>;
  assets?: Partial<Inputs['assets']>;
  taxes?: Partial<Inputs['taxes']>;
  credit?: Partial<Inputs['credit']>;
  simulation?: Partial<Inputs['simulation']>;
  settings?: Partial<StrategySettings>;
}

export function makeInputs(over: InputsOverrides = {}): Inputs {
  const earners = over.earners ?? [earner()];
  const strategySettings: StrategySettings = {
    emergencyFundMonths: 3,
    investSpreadThresholdAprBps: 700,
    bonusRule: 'same',
    bonusSplit: { debtBps: 5000, emergencyBps: 3000, spendBps: 2000 },
    refundRule: 'same_as_bonus',
    refundSplit: { debtBps: 5000, emergencyBps: 3000, spendBps: 2000 },
    refinance: 'never',
    refinanceMinSavingsCents: 50_000,
    preBorrowingMonths: 6,
    ...over.settings,
  };
  return {
    // The first simulated month is the one after asOf: January 2027.
    asOf: over.asOf ?? '2026-12-15',
    earners,
    spending: {
      essentialMonthlyCents: 0,
      discretionaryMonthlyCents: 0,
      cuttableBps: 5000,
      expenseInflationBps: 0,
      seasonalBills: [],
      plannedExpenses: [],
      recurringExpenses: [],
      healthcareOopMaxCents: null,
      ...over.spending,
    },
    debts: over.debts ?? [],
    assets: {
      cashCents: 0,
      minimumCheckingCents: 0,
      savingsApyBps: 0,
      traditionalCents: 0,
      rothCents: 0,
      taxableCents: 0,
      hsaCents: 0,
      hsaInvested: false,
      ...over.assets,
    },
    taxes: {
      filingStatus: 'single',
      dependents: 0,
      state: 'OH',
      stateTaxBps: 0,
      localTaxBps: 0,
      deduction: 'auto',
      retirementTaxRateBps: 1500,
      ...over.taxes,
    },
    credit: {
      utilizationBps: null,
      anyOverdue: false,
      scores: [],
      latePayments: [],
      oldestAccountYears: null,
      accountCount: null,
      hardInquiries: 0,
      plannedBorrowing: [],
      rateTable: [],
      refinanceOffers: [],
      ...over.credit,
    },
    simulation: {
      returnMeanBps: 0,
      returnSdBps: 0,
      feesBps: 0,
      inflationBps: 0,
      shortfallAprBps: 2500,
      correlationMarketLayoffBps: 0,
      correlationMarketBonusBps: 0,
      correlationLayoffBonusBps: 0,
      runs: 1,
      seed: 42,
      goalWeights: { interest: 5, debtFree: 5, motivation: 5, safety: 5, retirement: 5, wealth: 5, flexibility: 5, credit: 5 },
      ...over.simulation,
    },
    strategySettings,
    strategies: buildStrategies({ settings: strategySettings, earners }),
  };
}

/** The standard amortization schedule, interest rounded to the cent each month: balances after each payment. */
export function amortization(balanceCents: number, aprBps: number, paymentCents: number): number[] {
  const out: number[] = [];
  let b = balanceCents;
  while (b > 0) {
    const interest = Math.round((b * aprBps) / 120_000);
    b = b + interest - Math.min(paymentCents, b + interest);
    out.push(b);
  }
  return out;
}
