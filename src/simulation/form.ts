import { z } from 'zod';
import type { DerivedHousehold } from './household.js';
import { profileTaxRateApplies } from './taxTables.js';

/**
 * What the user types into the simulation form (spec section 1, tags M and A, plus overrides of
 * P/P+ values). Every field is nullable: null means "not entered", and the resolver then falls back
 * to the value derived from bank data, then to a default. Units follow the app: integer cents,
 * percentages in basis points (4.25% = 425), dates as YYYY-MM-DD and months as YYYY-MM.
 */

export const FORM_VERSION = 1;

const id = z.string().min(1).max(64);
const label = z.string().trim().min(1).max(80);
const cents = z.number().int().min(0).max(100_000_000_000);
/** 0–100%. */
const pct = z.number().int().min(0).max(10_000);
/** Rates that may exceed 100% (APRs, multipliers). */
const bigPct = z.number().int().min(0).max(100_000);
const signedPct = z.number().int().min(-10_000).max(10_000);
const int = (min: number, max: number) => z.number().int().min(min).max(max);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
/** A real calendar date: 2027-02-30 and 2027-99-99 are rejected, not rolled over. */
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'Not a real date');
const n = <T extends z.ZodType>(t: T) => t.nullable().default(null);
const list = <T extends z.ZodType>(t: T, max = 24) => z.array(t).max(max).nullable().default(null);

export const PAY_FREQUENCIES = ['WEEKLY', 'BIWEEKLY', 'SEMI_MONTHLY', 'MONTHLY'] as const;
export const FILING_STATUSES = ['single', 'married_joint', 'married_separate', 'head_of_household'] as const;
export const LOAN_TYPES = ['auto', 'mortgage', 'personal', 'student', 'heloc', 'other'] as const;
export const SCORE_BANDS = ['excellent', 'good', 'fair', 'poor'] as const;
export const GOALS = ['interest', 'debtFree', 'motivation', 'safety', 'retirement', 'wealth', 'flexibility', 'credit'] as const;

/**
 * Which contribution limit a second workplace plan uses: a 457(b) has its own, so it stacks on a
 * 401(k)/403(b); any other plan shares the main plan's limit.
 */
export const PLAN_KINDS = ['457b', 'shared_limit'] as const;
/** Cliff: no match vests until the full vesting period, then all of it. Graded: an equal share each full year. */
export const VESTING_SCHEDULES = ['cliff', 'graded'] as const;
export const EXPENSE_KINDS = ['essential', 'discretionary'] as const;

/** A workplace retirement plan beyond the main one (e.g. a 457(b) next to a 403(b)). */
const planSchema = z.object({
  label,
  kind: z.enum(PLAN_KINDS),
  contributionBps: pct,
  traditionalShareBps: n(pct),
  matchBps: n(bigPct),
  matchCapBps: n(pct),
});

/** A monthly payment over a span of months: a child's loans after graduation, a share of someone else's debt. */
const recurringExpenseSchema = z
  .object({ label, monthlyCents: cents, startMonth: month, endMonth: n(month), kind: z.enum(EXPENSE_KINDS) })
  .refine((r) => r.endMonth === null || r.endMonth >= r.startMonth, { message: 'The payment ends before it starts', path: ['endMonth'] });

/** A random outcome: bonus rating or company-performance level. */
const outcome = z.object({ label, probabilityBps: pct, multiplierBps: bigPct });
/** Blank parts fall back: a bonus split to the defaults, a refund split to the bonus split. */
const split = z.object({ debtBps: n(pct), emergencyBps: n(pct), spendBps: n(pct) });

const earnerSchema = z.object({
  userId: id,
  // Income (1A)
  grossSalaryCents: n(cents),
  payFrequency: n(z.enum(PAY_FREQUENCIES)),
  annualRaiseBps: n(pct),
  bonusTargetCents: n(cents),
  bonusMonths: list(int(1, 12), 12),
  bonusRatings: list(outcome, 10),
  companyFactors: list(outcome, 10),
  jobLossProbabilityBps: n(pct),
  jobLossMonths: n(int(0, 60)),
  /** A job with a known end (a contract): the last month paid. Out of work for jobLossMonths after it. */
  jobEndMonth: n(month),
  /** Chance the job is extended instead of ending then. */
  jobExtensionChanceBps: n(pct),
  unemploymentWeeklyCents: n(cents),
  unemploymentMaxWeeks: n(int(0, 104)),
  severanceWeeks: n(int(0, 104)),
  disabilityBenefitBps: n(pct),
  disabilityWaitingDays: n(int(0, 730)),
  age: n(int(16, 100)),
  retirementAge: n(int(30, 100)),
  socialSecurityMonthlyCents: n(cents),
  // Workplace retirement plan (1D)
  contributionBps: n(pct),
  traditionalShareBps: n(pct),
  matchBps: n(bigPct),
  matchCapBps: n(pct),
  vestingYears: n(int(0, 10)),
  vestingSchedule: n(z.enum(VESTING_SCHEDULES)),
  /** When the current job started: service toward vesting counts from here. */
  hireMonth: n(month),
  matchOnBonus: n(z.boolean()),
  matchTrueUp: n(z.boolean()),
  planOffersLoans: n(z.boolean()),
  additionalPlans: list(planSchema, 3),
});

const debtSchema = z.object({
  accountId: id,
  // Overrides of bank values
  aprBps: n(bigPct),
  minimumPaymentCents: n(cents),
  statementDay: n(int(1, 31)),
  dueDay: n(int(1, 31)),
  remainingTermMonths: n(int(0, 600)),
  paidInFull: n(z.boolean()),
  // Manual terms (1C)
  minimumRule: n(z.enum(['fixed', 'percent', 'percent_plus_interest'])),
  minimumPercentBps: n(pct),
  minimumFloorCents: n(cents),
  promoAprBps: n(bigPct),
  promoEndDate: n(date),
  deferredInterest: n(z.boolean()),
  penaltyAprBps: n(bigPct),
  lateFeeCents: n(cents),
  variableIndex: n(z.enum(['prime', 'sofr', 'other'])),
  variableMarginBps: n(bigPct),
  secured: n(z.boolean()),
  collateralValueCents: n(cents),
  collateralDepreciationBps: n(pct),
  prepaymentPenalty: n(z.boolean()),
  taxDeductible: n(z.boolean()),
  // Student loans
  studentLoanType: n(z.enum(['federal', 'private'])),
  repaymentPlan: n(z.string().trim().max(80)),
  pslfPaymentsMade: n(int(0, 120)),
  // Mortgages
  homeValueCents: n(cents),
  pmiMonthlyCents: n(cents),
  pmiDropLtvBps: n(pct),
  escrowMonthlyCents: n(cents),
});

export const formSchema = z.object({
  version: z.literal(FORM_VERSION).default(FORM_VERSION),
  earners: z.array(earnerSchema).max(10),
  /** Detected paycheck stream key → the earner it belongs to, or "ignore". Unlisted streams go to the account owner. */
  incomeAssignments: z.record(z.string().max(200), z.string().max(64)).default({}),
  spending: z.object({
    essentialMonthlyCents: n(cents),
    discretionaryMonthlyCents: n(cents),
    cuttableBps: n(pct),
    expenseInflationBps: n(pct),
    seasonalBills: list(z.object({ month: int(1, 12), amountCents: cents, label: label.optional() })),
    plannedExpenses: list(z.object({ label, amountCents: cents, month })),
    recurringExpenses: list(recurringExpenseSchema),
    healthcareOopMaxCents: n(cents),
  }),
  debts: z.array(debtSchema).max(100),
  assets: z.object({
    cashCents: n(cents),
    minimumCheckingCents: n(cents),
    savingsApyBps: n(pct),
    traditionalCents: n(cents),
    rothCents: n(cents),
    taxableCents: n(cents),
    hsaCents: n(cents),
    hsaInvested: n(z.boolean()),
  }),
  taxes: z.object({
    filingStatus: n(z.enum(FILING_STATUSES)),
    dependents: n(int(0, 20)),
    state: n(z.string().regex(/^[A-Z]{2}$/, 'Two-letter state code')),
    /** State income tax as one flat rate (state brackets aren't built in yet). */
    stateTaxBps: n(pct),
    localTaxBps: n(pct),
    deduction: n(z.enum(['auto', 'standard', 'itemize'])),
    retirementTaxRateBps: n(pct),
  }),
  credit: z.object({
    scores: list(z.object({ userId: id.nullable().default(null), model: label, score: int(300, 850) }), 10),
    latePayments: list(z.object({ month, description: label })),
    oldestAccountYears: n(int(0, 80)),
    accountCount: n(int(0, 200)),
    hardInquiries: n(int(0, 50)),
    plannedBorrowing: list(z.object({ type: z.enum(LOAN_TYPES), amountCents: cents, month, termMonths: int(1, 480) })),
    rateTable: list(z.object({ loanType: z.enum(LOAN_TYPES), band: z.enum(SCORE_BANDS), aprBps: bigPct }), 48),
    refinanceOffers: list(z.object({ label, minScore: int(300, 850), feeBps: pct, aprBps: bigPct, termMonths: int(1, 480) })),
  }),
  simulation: z.object({
    returnMeanBps: n(signedPct),
    returnSdBps: n(pct),
    feesBps: n(pct),
    inflationBps: n(pct),
    shortfallAprBps: n(bigPct),
    correlationMarketLayoffBps: n(signedPct),
    correlationMarketBonusBps: n(signedPct),
    correlationLayoffBonusBps: n(signedPct),
    runs: n(int(1, 100_000)),
    seed: n(int(0, 2_147_483_647)),
    goalWeights: z.partialRecord(z.enum(GOALS), int(0, 10)).default({}),
  }),
  strategies: z.object({
    emergencyFundMonths: n(int(0, 24)),
    investSpreadThresholdAprBps: n(bigPct),
    bonusRule: n(z.enum(['same', 'split'])),
    bonusSplit: n(split),
    refundRule: n(z.enum(['same_as_bonus', 'split'])),
    refundSplit: n(split),
    refinance: n(z.enum(['never', 'when_worth_it'])),
    refinanceMinSavingsCents: n(cents),
    preBorrowingMonths: n(int(0, 36)),
  }),
});

export type SimulationForm = z.infer<typeof formSchema>;
export type EarnerForm = SimulationForm['earners'][number];
export type DebtForm = SimulationForm['debts'][number];

/** Validates and fills defaults; throws ZodError on bad input. */
export function parseForm(input: unknown): SimulationForm {
  return formSchema.parse(input);
}

/** A blank form shaped for this household: one earner per user, one row per debt. */
export function emptyForm(h: Pick<DerivedHousehold, 'users' | 'debts'>): SimulationForm {
  return parseForm({
    earners: h.users.map((u) => ({ userId: u.id })),
    spending: {},
    debts: h.debts.map((d) => ({ accountId: d.accountId })),
    assets: {},
    taxes: {},
    credit: {},
    simulation: {},
    strategies: {},
  });
}

export interface ProfilePrefill {
  userId: string;
  incomeCents: number | null;
  payFrequency: (typeof PAY_FREQUENCIES)[number] | null;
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

/**
 * Fills blank (`null`) simulation form inputs from a member's saved financial profile without
 * overwriting values the user already entered on the simulation form itself. Asset balances
 * stay `null` here so live bank + manual account totals flow through `deriveHousehold`.
 */
export function prefillFormFromProfile(form: SimulationForm, profile: ProfilePrefill): SimulationForm {
  return {
    ...form,
    earners: form.earners.map((e) => {
      if (e.userId !== profile.userId) return e;
      return {
        ...e,
        grossSalaryCents: e.grossSalaryCents ?? (profile.incomeCents !== null ? profile.incomeCents * 12 : null),
        payFrequency: e.payFrequency ?? profile.payFrequency,
        bonusTargetCents: e.bonusTargetCents ?? profile.bonusCents,
        bonusMonths: e.bonusMonths ?? (profile.bonusMonths.length > 0 ? [...profile.bonusMonths] : null),
      };
    }),
    taxes: {
      ...form.taxes,
      state: form.taxes.state ?? profile.taxState,
      stateTaxBps: form.taxes.stateTaxBps ?? (profileTaxRateApplies(form.taxes.state, profile.taxState) ? profile.effectiveStateTaxBps : null),
    },
  };
}

/**
 * A saved form brought up to date with the household: earners and debts that appeared since it
 * was saved get blank rows, and rows for ones that are gone are dropped.
 */
export function alignForm(saved: SimulationForm, h: Pick<DerivedHousehold, 'users' | 'debts'>): SimulationForm {
  const blank = emptyForm(h);
  const earners = new Map(saved.earners.map((e) => [e.userId, e]));
  const debts = new Map(saved.debts.map((d) => [d.accountId, d]));
  return {
    ...saved,
    earners: blank.earners.map((e) => earners.get(e.userId) ?? e),
    debts: blank.debts.map((d) => debts.get(d.accountId) ?? d),
  };
}
