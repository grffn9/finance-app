/**
 * The demo household. Every person, bank, balance and merchant in this file is invented. It was
 * built to exercise each part of the app: several kinds of debt, two earners with different pay
 * cycles, and dated life events. Units follow the app: integer cents, rates in basis points.
 *
 * Who is in it: Alex and Sam (the two bank logins and earners) and two children, who count as
 * dependents for taxes.
 */
import { MANUAL_INSTITUTION_NAME, type NormalizedApr, type NormalizedLoanDetails } from '../domain/types.js';

export type Owner = 'alex' | 'sam';

export interface DemoDebtTerms {
  /** What the bank reports through Plaid Liabilities. Omit the whole object when it reports nothing. */
  aprBps: number | null;
  aprs?: NormalizedApr[];
  minimumPaymentCents: number | null;
  dueDay: number;
  /** Cards only: the statement closes on this day of the month. */
  statementDay?: number;
  isOverdue?: boolean;
  loanDetails?: NormalizedLoanDetails;
}

export interface DemoAccount {
  key: string;
  name: string;
  officialName?: string;
  mask: string | null;
  type: 'depository' | 'credit' | 'loan' | 'investment';
  subtype: string;
  /** Debts: amount owed. Everything else: money held. */
  balanceCents: number;
  limitCents?: number;
  apyBps?: number;
  /** Bank-reported debt terms; undefined = this institution isn't covered by Plaid Liabilities. */
  terms?: DemoDebtTerms;
  /** Terms already typed in on the dashboard (ManualDebtTerms). */
  manualTerms?: { aprBps?: number; minimumPaymentCents?: number; paymentDueDay?: number; notes?: string };
  /**
   * How the bank files payments on this debt, when not as a loan payment. `match` is the text typed
   * into the debt's terms so those payments aren't counted as spending as well.
   */
  payment?: { description: string; category: string; categoryDetailed: string; match: string };
  /** How the balance moved per month over the past year, for balance history. Positive = it grew. */
  monthlyChangeCents: number;
}

export interface DemoConnection {
  key: string;
  owner: Owner;
  institutionName: string;
  /** False for debts no aggregator can reach: added by hand on the dashboard, under the owner's "Added by hand" login. */
  linked: boolean;
  accounts: DemoAccount[];
}

export const PEOPLE = {
  alex: { displayName: 'Alex', age: 44 },
  sam: { displayName: 'Sam', age: 46 },
} as const;

/** Life events with fixed dates, unlike the bank data, which is dated back from the seed day. */
export const EVENTS = {
  collegeStarts: '2027-09',
  /** Alex's graduate loan comes out of deferment and its payments start. */
  gradLoanRepaymentStarts: '2028-02-01',
  /** Sam's contract has an end date; it may be extended. */
  contractEnds: '2028-05',
} as const;

// ─── Income ─────────────────────────────────────────────────────────────────

export const INCOME = {
  alex: {
    employer: 'LAKESIDE PAYROLL DIRECT DEP',
    /** High enough, with the bonus, to pass the Social Security wage base and reach the extra Medicare tax. */
    salaryCents: 18_000_000,
    bonusCents: 3_000_000,
    bonusMonth: 3,
    /** 403(b) deferral on salary. Nothing goes to the 457(b) right now. */
    deferralBps: 800,
    /** Employee share of the health plan, pre-tax, per paycheck. */
    healthPremiumCents: 20_000,
    /** First payday of the biweekly cycle; every 14 days from here. */
    anchorPayday: '2026-01-09',
  },
  sam: {
    payer: 'ACME STAFFING PAYROLL',
    hourlyCents: 6_000,
    hoursPerWeek: 40,
    /** Holiday weeks are unpaid for a contractor. */
    holidayWeekHours: 32,
  },
  /** Flat withholding rates used to turn gross pay into the deposits the bank sees. */
  withholding: {
    federalBps: 1800,
    federalSupplementalBps: 2200,
    stateBps: 440,
    stateSupplementalBps: 440,
    socialSecurityBps: 620,
    socialSecurityWageBaseCents: 18_450_000,
    medicareBps: 145,
    additionalMedicareBps: 90,
    additionalMedicareThresholdCents: 20_000_000,
  },
} as const;

// ─── Accounts ───────────────────────────────────────────────────────────────

const card = (
  key: string,
  name: string,
  mask: string,
  balanceCents: number,
  limitCents: number,
  terms: DemoDebtTerms | undefined,
  extra: Partial<DemoAccount> = {},
): DemoAccount => ({
  key, name, mask, type: 'credit', subtype: 'credit card', balanceCents, limitCents, terms,
  // Card debt crept up over the year: about 10%.
  monthlyChangeCents: Math.round(balanceCents / 120),
  ...extra,
});

/** Card minimum as issuers compute it: 1% of the balance plus a month's interest. */
const cardMinimum = (balanceCents: number, aprBps: number) => Math.round(balanceCents / 100 + (balanceCents * aprBps) / 10_000 / 12);

const loan = (key: string, name: string, mask: string | null, subtype: string, balanceCents: number, paymentCents: number, terms: Partial<DemoDebtTerms> | undefined, principalShareBps = 6000): DemoAccount => ({
  key, name, mask, type: 'loan', subtype, balanceCents,
  terms: terms ? { aprBps: null, minimumPaymentCents: paymentCents, dueDay: 1, ...terms } : undefined,
  monthlyChangeCents: -Math.round((paymentCents * principalShareBps) / 10_000),
});

export const CONNECTIONS: DemoConnection[] = [
  // ── Alex's logins ──
  {
    key: 'harbor', owner: 'alex', institutionName: 'Harbor Point Bank', linked: true,
    accounts: [
      { key: 'joint_checking', name: 'Joint Checking', mask: '1001', type: 'depository', subtype: 'checking', balanceCents: 300_000, monthlyChangeCents: 0 },
      { key: 'alex_checking', name: 'Alex Checking', mask: '1002', type: 'depository', subtype: 'checking', balanceCents: 250_000, monthlyChangeCents: 0 },
      loan('mortgage', 'Home Mortgage', '2001', 'mortgage', 24_000_000, 160_000, {
        aprBps: 325, dueDay: 1,
        loanDetails: {
          kind: 'mortgage', rateType: 'fixed', loanTerm: '30 year', loanTypeDescription: 'Conventional',
          originationDate: '2020-06-15', originationPrincipalCents: 28_000_000, maturityDate: '2050-07-01',
          hasPmi: false, hasPrepaymentPenalty: false, escrowBalanceCents: 200_000, currentLateFeeCents: 5_000, ytdInterestPaidCents: 600_000,
        },
      }, 3000),
      {
        ...loan('heloc', 'Home Equity Line', '2002', 'home equity', 2_500_000, 16_000, { aprBps: 725, dueDay: 15 }, 0),
        limitCents: 4_000_000,
        // Drawn to pay down cards, now interest-only plus a little principal.
        monthlyChangeCents: -20_000,
      },
    ],
  },
  {
    key: 'summit', owner: 'alex', institutionName: 'Summit Savings', linked: true,
    accounts: [{ key: 'savings', name: 'Online Savings', mask: '1003', type: 'depository', subtype: 'savings', balanceCents: 1_500_000, apyBps: 350, monthlyChangeCents: -50_000 }],
  },
  {
    key: 'beacon', owner: 'alex', institutionName: 'Beacon Card Services', linked: true,
    accounts: [
      card('rewards', 'Beacon Rewards', '3001', 1_200_000, 1_500_000, {
        aprBps: 2699,
        aprs: [
          { type: 'purchase_apr', bps: 2699, balanceSubjectCents: 1_100_000 },
          { type: 'cash_apr', bps: 2999, balanceSubjectCents: 100_000 },
        ],
        minimumPaymentCents: cardMinimum(1_200_000, 2699), dueDay: 22, statementDay: 27,
      }),
    ],
  },
  {
    key: 'evergreen', owner: 'alex', institutionName: 'Evergreen Bank', linked: true,
    accounts: [card('balance_transfer', 'Evergreen Simplicity', '3002', 900_000, 1_000_000, {
      // Most of it is a 0% balance transfer; the promo end date is typed into the form.
      aprBps: 1999,
      aprs: [
        { type: 'balance_transfer_apr', bps: 0, balanceSubjectCents: 800_000 },
        { type: 'purchase_apr', bps: 1999, balanceSubjectCents: 100_000 },
      ],
      minimumPaymentCents: Math.round(900_000 / 100 + (100_000 * 1999) / 10_000 / 12), dueDay: 18, statementDay: 23,
    })],
  },
  {
    key: 'meadow', owner: 'alex', institutionName: 'Meadow Retail Bank', linked: true,
    // This store card has no Liabilities data; Alex typed its terms into the dashboard.
    accounts: [card('store_card', 'Meadow Store Card', '3003', 200_000, 300_000, undefined, {
      manualTerms: { aprBps: 2999, minimumPaymentCents: cardMinimum(200_000, 2999), paymentDueDay: 12, notes: 'From the paper statement' },
    })],
  },
  {
    key: 'lakeside_auto', owner: 'alex', institutionName: 'Lakeside Auto Finance', linked: true,
    accounts: [loan('alex_car', 'Auto Loan (SUV)', '4001', 'auto', 2_200_000, 45_000, { aprBps: 550, dueDay: 5 }, 8000)],
  },
  {
    key: 'campus', owner: 'alex', institutionName: 'Campus Loan Servicing', linked: true,
    accounts: [{
      ...loan('grad_loan', 'Graduate School Loan', '5001', 'student', 6_000_000, 0, {
        aprBps: 700, minimumPaymentCents: 0, dueDay: 1,
        loanDetails: {
          kind: 'student', loanName: 'Direct Unsubsidized Loan (Graduate)', guarantor: 'DEPT OF ED',
          originationDate: '2024-08-15', originationPrincipalCents: 5_400_000, expectedPayoffDate: '2038-02-01',
          outstandingInterestCents: 600_000, ytdInterestPaidCents: 0,
          loanStatusType: 'deferment', loanStatusEndDate: EVENTS.gradLoanRepaymentStarts,
          repaymentPlanType: 'standard', repaymentPlanDescription: 'Standard (10-year)',
          pslfPaymentsMade: null, pslfPaymentsRemaining: null, pslfEligibilityDate: null,
        },
      }),
      // In deferment: interest accrues onto the balance.
      monthlyChangeCents: 35_000,
    }],
  },
  {
    key: 'crestline', owner: 'alex', institutionName: 'Crestline Retirement', linked: true,
    accounts: [
      { key: 'alex_403b', name: 'Lakeside 403(b) Plan', mask: '6001', type: 'investment', subtype: '403b', balanceCents: 12_000_000, monthlyChangeCents: 150_000 },
      { key: 'alex_457b', name: 'Lakeside 457(b) Deferred Comp', mask: '6002', type: 'investment', subtype: '457b', balanceCents: 3_000_000, monthlyChangeCents: 20_000 },
    ],
  },
  {
    key: 'manual_alex', owner: 'alex', institutionName: MANUAL_INSTITUTION_NAME, linked: false,
    accounts: [
      {
        ...loan('irs_plan', 'IRS installment agreement', null, 'other', 1_500_000, 40_000, { aprBps: 1000, dueDay: 28 }, 7000),
        // Real bank data files IRS payments as tax payments, not loan payments.
        payment: {
          description: 'IRS USATAXPYMT 270612345', category: 'GOVERNMENT_AND_NON_PROFIT', categoryDetailed: 'GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT', match: 'IRS USATAXPYMT',
        },
      },
      loan('roof_loan', 'Roof repair financing', null, 'consumer', 500_000, 25_000, { aprBps: 999, dueDay: 20 }, 8000),
    ],
  },

  // ── Sam's logins ──
  {
    key: 'riverbend', owner: 'sam', institutionName: 'Riverbend Credit Union', linked: true,
    accounts: [
      { key: 'sam_checking', name: 'Sam Checking', mask: '1004', type: 'depository', subtype: 'checking', balanceCents: 200_000, monthlyChangeCents: 0 },
      loan('sam_car', 'Auto Loan (Pickup)', '4002', 'auto', 1_800_000, 40_000, { aprBps: 650, dueDay: 25 }, 7500),
      card('cu_visa', 'Riverbend Platinum', '3004', 600_000, 800_000, {
        aprBps: 1190, aprs: [{ type: 'purchase_apr', bps: 1190, balanceSubjectCents: 600_000 }],
        // The credit union's minimum is 2% of the balance.
        minimumPaymentCents: Math.round(600_000 * 0.02), dueDay: 25, statementDay: 30,
      }),
    ],
  },
  {
    key: 'redwood', owner: 'sam', institutionName: 'Redwood Bank', linked: true,
    accounts: [card('travel', 'Redwood Travel Card', '3005', 1_000_000, 1_200_000, {
      aprBps: 2499, aprs: [{ type: 'purchase_apr', bps: 2499, balanceSubjectCents: 1_000_000 }],
      // Last month's payment was missed: overdue right now.
      minimumPaymentCents: cardMinimum(1_000_000, 2499), dueDay: 2, statementDay: 7, isOverdue: true,
    })],
  },
  {
    key: 'hometown', owner: 'sam', institutionName: 'Hometown Store Credit', linked: true,
    // No Liabilities data and nothing typed in yet: its terms only exist on the simulation form.
    accounts: [card('appliance_card', 'Hometown Appliance Card', '3006', 300_000, 500_000, undefined)],
  },
  {
    key: 'manual_sam', owner: 'sam', institutionName: MANUAL_INSTITUTION_NAME, linked: false,
    accounts: [loan('sba_loan', 'SBA loan (side business)', null, 'business', 5_000_000, 25_000, { aprBps: 375, dueDay: 15 }, 3500)],
  },
];

/** The account Sam's paychecks land in. It belongs to Alex's login, so the form reassigns the stream. */
export const PAYROLL_ACCOUNT = 'joint_checking';

// ─── Spending patterns ──────────────────────────────────────────────────────

export interface SpendPattern {
  account: string;
  description: string;
  merchantName?: string;
  category: string;
  categoryDetailed: string;
  /** Typical amount; each charge varies by ±jitter. */
  cents: number;
  jitterBps?: number;
  /** Charges per month on random days, or a fixed day of the month. */
  perMonth?: number;
  day?: number;
  /** Calendar months (1–12) it happens in; every month when omitted. */
  months?: number[];
}

const WINTER = [12, 1, 2, 3];

/**
 * A typical month comes to roughly $4.2k essential and $4.7k discretionary, before the seasonal extras
 * (winter heating, the annual car-insurance bill in March, holidays in December).
 */
export const SPENDING: SpendPattern[] = [
  // Essentials
  { account: 'rewards', description: 'GREENFIELD GROCERY', merchantName: 'Greenfield Grocery', category: 'FOOD_AND_DRINK', categoryDetailed: 'FOOD_AND_DRINK_GROCERIES', cents: 35_000, jitterBps: 2500, perMonth: 4 },
  { account: 'cu_visa', description: 'BULK WAREHOUSE CLUB', merchantName: 'Bulk Warehouse Club', category: 'FOOD_AND_DRINK', categoryDetailed: 'FOOD_AND_DRINK_GROCERIES', cents: 35_000, jitterBps: 2000, perMonth: 1 },
  { account: 'travel', description: 'CORNER FUEL STOP', merchantName: 'Corner Fuel Stop', category: 'TRANSPORTATION', categoryDetailed: 'TRANSPORTATION_GAS', cents: 7_000, jitterBps: 1500, perMonth: 8 },
  { account: 'joint_checking', description: 'VALLEY POWER AND LIGHT', merchantName: 'Valley Power and Light', category: 'RENT_AND_UTILITIES', categoryDetailed: 'RENT_AND_UTILITIES_GAS_AND_ELECTRICITY', cents: 25_000, jitterBps: 1500, day: 8 },
  { account: 'joint_checking', description: 'CLEARLINE INTERNET', merchantName: 'Clearline Internet', category: 'RENT_AND_UTILITIES', categoryDetailed: 'RENT_AND_UTILITIES_INTERNET_AND_CABLE', cents: 8_000, day: 11 },
  { account: 'joint_checking', description: 'CLEARLINE MOBILE', merchantName: 'Clearline Mobile', category: 'RENT_AND_UTILITIES', categoryDetailed: 'RENT_AND_UTILITIES_TELEPHONE', cents: 20_000, day: 19 },
  { account: 'joint_checking', description: 'CITY WATER DEPARTMENT', category: 'RENT_AND_UTILITIES', categoryDetailed: 'RENT_AND_UTILITIES_WATER', cents: 7_000, jitterBps: 1000, day: 24 },
  { account: 'joint_checking', description: 'NORTHSIDE HEATING FUEL', merchantName: 'Northside Heating Fuel', category: 'RENT_AND_UTILITIES', categoryDetailed: 'RENT_AND_UTILITIES_OTHER_UTILITIES', cents: 30_000, jitterBps: 1000, day: 16, months: WINTER },
  { account: 'joint_checking', description: 'BRIGHT DAYS CHILD CARE', category: 'GENERAL_SERVICES', categoryDetailed: 'GENERAL_SERVICES_CHILDCARE', cents: 90_000, day: 4 },
  { account: 'rewards', description: 'MAIN STREET PHARMACY', merchantName: 'Main Street Pharmacy', category: 'MEDICAL', categoryDetailed: 'MEDICAL_PHARMACIES_AND_SUPPLEMENTS', cents: 8_000, jitterBps: 4000, perMonth: 2 },
  { account: 'travel', description: 'QUICK OIL CHANGE', category: 'GENERAL_SERVICES', categoryDetailed: 'GENERAL_SERVICES_AUTOMOTIVE', cents: 10_000, jitterBps: 3000, perMonth: 1 },
  { account: 'joint_checking', description: 'STEADY MUTUAL INSURANCE ANNUAL', merchantName: 'Steady Mutual', category: 'GENERAL_SERVICES', categoryDetailed: 'GENERAL_SERVICES_INSURANCE', cents: 480_000, day: 3, months: [3] },
  { account: 'joint_checking', description: 'TOWN EXCISE TAX', category: 'GOVERNMENT_AND_NON_PROFIT', categoryDetailed: 'GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT', cents: 40_000, day: 20, months: [6] },

  // Alex
  { account: 'store_card', description: 'MEADOW DEPARTMENT STORE', merchantName: 'Meadow', category: 'GENERAL_MERCHANDISE', categoryDetailed: 'GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES', cents: 25_000, jitterBps: 4000, perMonth: 2 },
  { account: 'rewards', description: 'OAK STREET SALON', category: 'PERSONAL_CARE', categoryDetailed: 'PERSONAL_CARE_HAIR_AND_BEAUTY', cents: 9_000, jitterBps: 1000, perMonth: 1 },
  { account: 'rewards', description: 'RIVERSIDE CLIMBING GYM', category: 'PERSONAL_CARE', categoryDetailed: 'PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS', cents: 12_000, day: 2 },

  // Sam
  { account: 'appliance_card', description: 'HOMETOWN HARDWARE', merchantName: 'Hometown Hardware', category: 'GENERAL_MERCHANDISE', categoryDetailed: 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE', cents: 25_000, jitterBps: 5000, perMonth: 2 },
  { account: 'travel', description: 'CAMERA AND LENS SHOP', category: 'GENERAL_MERCHANDISE', categoryDetailed: 'GENERAL_MERCHANDISE_ELECTRONICS', cents: 30_000, jitterBps: 5000, perMonth: 2 },

  // Everyone
  { account: 'rewards', description: 'RESTAURANT', category: 'FOOD_AND_DRINK', categoryDetailed: 'FOOD_AND_DRINK_RESTAURANT', cents: 10_000, jitterBps: 5000, perMonth: 12 },
  { account: 'cu_visa', description: 'DAILY GRIND COFFEE', merchantName: 'Daily Grind', category: 'FOOD_AND_DRINK', categoryDetailed: 'FOOD_AND_DRINK_COFFEE', cents: 700, jitterBps: 3000, perMonth: 12 },
  { account: 'cu_visa', description: 'PARCELBOX MARKETPLACE', merchantName: 'Parcelbox', category: 'GENERAL_MERCHANDISE', categoryDetailed: 'GENERAL_MERCHANDISE_ONLINE_MARKETPLACES', cents: 7_000, jitterBps: 6000, perMonth: 16 },
  { account: 'balance_transfer', description: 'STREAMING BUNDLE', category: 'ENTERTAINMENT', categoryDetailed: 'ENTERTAINMENT_TV_AND_MOVIES', cents: 5_000, day: 5 },
  { account: 'balance_transfer', description: 'YOUTH SOCCER LEAGUE', category: 'ENTERTAINMENT', categoryDetailed: 'ENTERTAINMENT_SPORTING_EVENTS_AMUSEMENT_PARKS_AND_MUSEUMS', cents: 35_000, jitterBps: 2000, perMonth: 1 },
  { account: 'travel', description: 'LAKE CABIN RENTAL', category: 'TRAVEL', categoryDetailed: 'TRAVEL_LODGING', cents: 180_000, day: 6, months: [7] },
  { account: 'rewards', description: 'HOLIDAY GIFTS', category: 'GENERAL_MERCHANDISE', categoryDetailed: 'GENERAL_MERCHANDISE_GIFTS_AND_NOVELTIES', cents: 70_000, jitterBps: 3000, perMonth: 6, months: [12] },
];

/** The monthly orthodontics plan. The lender collects it as a loan payment, which the spending summary leaves out. */
export const ORTHODONTICS_PLAN_CENTS = 25_000;

/** Monthly payments that aren't one of the household's debts. The form holds them as recurring expenses. */
export const RECURRING_PAYMENTS = [
  { label: 'Orthodontics payment plan', monthlyCents: ORTHODONTICS_PLAN_CENTS, startMonth: '2026-11', endMonth: '2028-10', kind: 'essential' },
  { label: 'College tuition', monthlyCents: 90_000, startMonth: EVENTS.collegeStarts, endMonth: '2031-05', kind: 'essential' },
] as const;

// ─── The simulation form, as the household would fill it in ─────────────────

export interface FormContext {
  userId: (owner: Owner) => string;
  accountId: (key: string) => string;
  /** The seed day, for dates that sit a fixed distance from it (promo end dates). */
  today: Date;
  /** Key of Sam's paycheck stream, which lands in an account under Alex's login. */
  samStreamKey: string;
  /** What the bank data says a typical month costs. */
  derivedEssentialCents: number;
  derivedDiscretionaryCents: number;
  derivedSeasonal: Array<{ month: number; extraCents: number }>;
}

/** Last day of the month `n` months after `today`, as YYYY-MM-DD. */
const monthEnd = (today: Date, n: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + n + 1, 0)).toISOString().slice(0, 10);
const monthOf = (today: Date, n: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + n, 1)).toISOString().slice(0, 7);

const SEASONAL_LABELS: Record<number, string> = { 3: 'Car insurance (annual) and heating', 12: 'Holidays and heating' };

/**
 * Every answer the form asks for. Blank (null) only where a field doesn't apply, or where the bank
 * value is right and typing it again would freeze it.
 */
export function formAnswers(ctx: FormContext): unknown {
  const { userId: u, accountId: a, today } = ctx;
  const card = (key: string, extra: Record<string, unknown> = {}) => ({
    accountId: a(key), paidInFull: false, minimumRule: 'percent_plus_interest', minimumPercentBps: 100, minimumFloorCents: 3_500,
    penaltyAprBps: 2999, lateFeeCents: 4_100, secured: false, taxDeductible: false, prepaymentPenalty: false, ...extra,
  });
  const installment = (key: string, remainingTermMonths: number, extra: Record<string, unknown> = {}) => ({
    accountId: a(key), minimumRule: 'fixed', remainingTermMonths, prepaymentPenalty: false, ...extra,
  });
  const car = (key: string, remaining: number, value: number, depreciationBps: number, lateFee: number) =>
    installment(key, remaining, { secured: true, collateralValueCents: value, collateralDepreciationBps: depreciationBps, taxDeductible: false, lateFeeCents: lateFee });

  return {
    earners: [
      {
        userId: u('alex'),
        grossSalaryCents: INCOME.alex.salaryCents,
        payFrequency: 'BIWEEKLY',
        annualRaiseBps: 300,
        bonusTargetCents: INCOME.alex.bonusCents,
        bonusMonths: [INCOME.alex.bonusMonth],
        bonusRatings: [
          { label: 'Below expectations', probabilityBps: 1000, multiplierBps: 5000 },
          { label: 'Meets expectations', probabilityBps: 7000, multiplierBps: 10_000 },
          { label: 'Exceeds expectations', probabilityBps: 2000, multiplierBps: 12_000 },
        ],
        companyFactors: [
          { label: 'Normal year', probabilityBps: 7500, multiplierBps: 10_000 },
          { label: 'Tight budget', probabilityBps: 2000, multiplierBps: 6000 },
          { label: 'Strong year', probabilityBps: 500, multiplierBps: 11_000 },
        ],
        jobLossProbabilityBps: 200,
        jobLossMonths: 6,
        unemploymentWeeklyCents: 60_000,
        unemploymentMaxWeeks: 26,
        severanceWeeks: 12,
        disabilityBenefitBps: 6000,
        disabilityWaitingDays: 90,
        age: PEOPLE.alex.age,
        retirementAge: 67,
        socialSecurityMonthlyCents: 320_000,
        contributionBps: INCOME.alex.deferralBps,
        traditionalShareBps: 10_000,
        // A 100% match on the first 4%, already fully vested.
        matchBps: 10_000,
        matchCapBps: 400,
        vestingYears: 0,
        matchOnBonus: false,
        matchTrueUp: false,
        planOffersLoans: true,
        // Its own contribution limit, on top of the 403(b). Nothing goes in right now.
        additionalPlans: [{ label: 'Lakeside 457(b) Deferred Comp', kind: '457b', contributionBps: 0, traditionalShareBps: null, matchBps: null, matchCapBps: null }],
      },
      {
        userId: u('sam'),
        grossSalaryCents: INCOME.sam.hourlyCents * INCOME.sam.hoursPerWeek * 52,
        payFrequency: 'WEEKLY',
        annualRaiseBps: 0,
        bonusTargetCents: 0,
        bonusMonths: [],
        bonusRatings: [{ label: 'No bonus (contractor)', probabilityBps: 10_000, multiplierBps: 0 }],
        companyFactors: [{ label: 'Not applicable', probabilityBps: 10_000, multiplierBps: 10_000 }],
        // The contract has an end date, with a 30% chance of an extension.
        jobEndMonth: EVENTS.contractEnds,
        jobExtensionChanceBps: 3000,
        // Before then, an agency can still end a contract early.
        jobLossProbabilityBps: 500,
        jobLossMonths: 4,
        unemploymentWeeklyCents: 60_000,
        unemploymentMaxWeeks: 26,
        severanceWeeks: 0,
        disabilityBenefitBps: 0,
        disabilityWaitingDays: 0,
        age: PEOPLE.sam.age,
        retirementAge: 67,
        socialSecurityMonthlyCents: 250_000,
        contributionBps: 0,
        traditionalShareBps: 10_000,
        matchBps: 0,
        matchCapBps: 0,
        vestingYears: 0,
        matchOnBonus: false,
        matchTrueUp: false,
        planOffersLoans: false,
      },
    ],
    incomeAssignments: { [ctx.samStreamKey]: u('sam') },
    spending: {
      essentialMonthlyCents: ctx.derivedEssentialCents,
      discretionaryMonthlyCents: ctx.derivedDiscretionaryCents,
      // Habits are sticky: only 40% of discretionary spending goes in a crisis.
      cuttableBps: 4000,
      expenseInflationBps: 300,
      seasonalBills: ctx.derivedSeasonal.map((b) => ({ month: b.month, amountCents: b.extraCents, label: SEASONAL_LABELS[b.month] ?? `Month ${b.month}` })),
      plannedExpenses: [
        { label: 'Car service and tires', amountCents: 150_000, month: '2027-05' },
        { label: 'College move-in costs', amountCents: 400_000, month: EVENTS.collegeStarts },
        { label: 'Kitchen repairs', amountCents: 800_000, month: '2028-08' },
      ],
      recurringExpenses: RECURRING_PAYMENTS,
      healthcareOopMaxCents: 800_000,
    },
    debts: [
      card('rewards'),
      card('balance_transfer', { promoAprBps: 0, promoEndDate: monthEnd(today, 4), deferredInterest: false }),
      card('store_card', { penaltyAprBps: null, statementDay: 17 }),
      card('cu_visa', { minimumRule: 'percent', minimumPercentBps: 200, minimumFloorCents: 2_500, penaltyAprBps: 1800, lateFeeCents: 2_500 }),
      card('travel'),
      // An appliance on 0% deferred interest: if not cleared by the end date, all the interest since purchase comes back.
      card('appliance_card', {
        aprBps: 2999, minimumPaymentCents: 10_000, statementDay: 3, dueDay: 28, minimumRule: 'fixed',
        promoAprBps: 0, promoEndDate: monthEnd(today, 6), deferredInterest: true,
      }),
      installment('mortgage', 284, {
        secured: true, taxDeductible: true, lateFeeCents: 5_000,
        homeValueCents: 40_000_000, collateralDepreciationBps: 0, pmiMonthlyCents: 0, pmiDropLtvBps: 8000, escrowMonthlyCents: 40_000,
      }),
      // Drawn to pay down cards, not to improve the house, so the interest isn't deductible.
      installment('heloc', 180, { variableIndex: 'prime', variableMarginBps: 50, secured: true, taxDeductible: false, collateralValueCents: 40_000_000 }),
      // Worth less than is owed on it.
      car('alex_car', 56, 2_000_000, 1500, 3_000),
      car('sam_car', 52, 1_900_000, 1200, 2_500),
      installment('roof_loan', 22, { secured: false, taxDeductible: false, lateFeeCents: 3_500 }),
      // Business interest is deducted on the business's return.
      installment('sba_loan', 314, { secured: true, taxDeductible: true, lateFeeCents: 0 }),
      // About 7% IRS interest plus the 0.25%/month failure-to-pay penalty while on a plan.
      installment('irs_plan', 45, { secured: false, taxDeductible: false, penaltyAprBps: 1300 }),
      // Payments start in Feb 2028. Interest isn't deductible at this income (phase-out).
      {
        accountId: a('grad_loan'), minimumRule: 'fixed', studentLoanType: 'federal',
        repaymentPlan: `Standard (10-year), in deferment until ${EVENTS.gradLoanRepaymentStarts}`,
        pslfPaymentsMade: 0, secured: false, taxDeductible: false, prepaymentPenalty: false,
      },
    ],
    assets: { minimumCheckingCents: 200_000, rothCents: 0, taxableCents: 0, hsaCents: 0, hsaInvested: false },
    taxes: { filingStatus: 'married_joint', dependents: 2, state: 'CO', localTaxBps: 0, deduction: 'auto', retirementTaxRateBps: 1800 },
    credit: {
      scores: [
        { userId: u('alex'), model: 'FICO 8', score: 690 },
        { userId: u('alex'), model: 'VantageScore 3.0', score: 700 },
        { userId: u('sam'), model: 'FICO 8', score: 660 },
      ],
      latePayments: [{ month: monthOf(today, -1), description: 'Redwood Travel Card: payment missed' }],
      oldestAccountYears: 18,
      accountCount: 16,
      hardInquiries: 2,
      plannedBorrowing: [{ type: 'auto', amountCents: 2_500_000, month: '2028-04', termMonths: 60 }],
      rateTable: (['excellent', 'good', 'fair', 'poor'] as const).flatMap((band, i) => [
        { loanType: 'auto', band, aprBps: [549, 699, 1099, 1599][i] },
        { loanType: 'personal', band, aprBps: [1099, 1499, 2199, 2999][i] },
        { loanType: 'heloc', band, aprBps: [725, 775, 925, 1125][i] },
        { loanType: 'mortgage', band, aprBps: [625, 650, 700, 800][i] },
      ]),
      refinanceOffers: [
        { label: 'Credit union debt consolidation loan', minScore: 700, feeBps: 300, aprBps: 1199, termMonths: 60 },
        { label: '0% balance transfer card, 18 months', minScore: 720, feeBps: 500, aprBps: 0, termMonths: 18 },
      ],
    },
    simulation: {
      returnMeanBps: 650,
      returnSdBps: 1500,
      feesBps: 45,
      inflationBps: 270,
      shortfallAprBps: 2999,
      correlationMarketLayoffBps: 3000,
      correlationMarketBonusBps: 4000,
      correlationLayoffBonusBps: 3000,
      runs: 2000,
      seed: 20_261_107,
      goalWeights: { interest: 6, debtFree: 7, motivation: 4, safety: 9, retirement: 6, wealth: 4, flexibility: 7, credit: 5 },
    },
    strategies: {
      emergencyFundMonths: 3,
      investSpreadThresholdAprBps: 600,
      bonusRule: 'split',
      bonusSplit: { debtBps: 7000, emergencyBps: 2000, spendBps: 1000 },
      refundRule: 'same_as_bonus',
      refinance: 'when_worth_it',
      refinanceMinSavingsCents: 100_000,
      preBorrowingMonths: 6,
    },
  };
}
