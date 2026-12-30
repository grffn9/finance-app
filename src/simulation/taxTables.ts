/**
 * Yearly tax reference data (spec tag T), kept as versioned data rather than constants spread
 * through the engine. Add a year by appending a table; `taxYear` (tax.ts) picks the right one and
 * indexes the latest forward by inflation for years not published yet.
 *
 * Units: cents, and rates in basis points. Bracket `upToCents` is the top of the bracket's taxable
 * income; null means no upper limit.
 */

export type FilingStatus = 'single' | 'married_joint' | 'married_separate' | 'head_of_household';

export interface Bracket {
  upToCents: number | null;
  rateBps: number;
}

export interface TaxTable {
  year: number;
  /** Where the numbers come from, so the next person can check them. */
  source: string;
  standardDeduction: Record<FilingStatus, number>;
  brackets: Record<FilingStatus, Bracket[]>;
  socialSecurity: { rateBps: number; wageBaseCents: number };
  /** The surtax threshold is set by statute (not indexed) and applied per employee, as withholding is. */
  medicare: { rateBps: number; surtaxRateBps: number; surtaxThresholdCents: number };
  /** Flat federal withholding on bonuses and severance. */
  supplementalRateBps: number;
  /**
   * Student-loan interest deduction: a statutory cap (not indexed) that phases out across a MAGI
   * range (indexed). null where it isn't allowed at all (married filing separately).
   */
  studentLoanInterest: {
    maxDeductionCents: number;
    phaseOut: Record<FilingStatus, { fromCents: number; toCents: number } | null>;
  };
  retirement: {
    /** Employee deferral limit for a 401(k)/403(b), and separately for a 457(b). */
    deferralLimitCents: number;
    catchUp50Cents: number;
    /** The larger catch-up for ages 60 to 63. */
    catchUp60to63Cents: number;
    earlyWithdrawalPenaltyBps: number;
  };
}

/**
 * The cap on deducting state and local tax when itemizing (P.L. 119-21). Set by statute, so not
 * indexed by inflation: it rises 1% a year through 2029, then returns to the floor in 2030. Above
 * `phaseDownFromCents` of income the cap shrinks by `phaseDownBps` of the excess, but not below the
 * floor. Married filing separately gets half of every amount. Verify before relying on them.
 */
export const SALT_CAP = {
  byYear: [
    { year: 2026, capCents: 4_040_000, phaseDownFromCents: 50_500_000 },
    { year: 2027, capCents: 4_080_400, phaseDownFromCents: 51_005_000 },
    { year: 2028, capCents: 4_121_200, phaseDownFromCents: 51_515_100 },
    { year: 2029, capCents: 4_162_400, phaseDownFromCents: 52_030_200 },
  ],
  floorCents: 1_000_000,
  phaseDownBps: 3000,
  /** From this year on, the cap is the floor for everyone. */
  floorFromYear: 2030,
};

const b = (...rows: Array<[number | null, number]>): Bracket[] => rows.map(([upToCents, rateBps]) => ({ upToCents, rateBps }));

export const TAX_TABLES: TaxTable[] = [
  {
    year: 2026,
    source:
      'IRS Rev. Proc. 2025-32 (brackets, standard deduction, student-loan interest phase-out); SSA 2026 wage base; IRS Notice 2025-67 (plan limits); P.L. 119-21 (SALT cap). Verify before relying on them.',
    standardDeduction: { single: 1_610_000, married_joint: 3_220_000, married_separate: 1_610_000, head_of_household: 2_415_000 },
    brackets: {
      single: b([1_240_000, 1000], [5_040_000, 1200], [10_570_000, 2200], [20_177_500, 2400], [25_622_500, 3200], [64_060_000, 3500], [null, 3700]),
      married_joint: b([2_480_000, 1000], [10_080_000, 1200], [21_140_000, 2200], [40_355_000, 2400], [51_245_000, 3200], [76_870_000, 3500], [null, 3700]),
      married_separate: b([1_240_000, 1000], [5_040_000, 1200], [10_570_000, 2200], [20_177_500, 2400], [25_622_500, 3200], [38_435_000, 3500], [null, 3700]),
      head_of_household: b([1_770_000, 1000], [6_745_000, 1200], [10_570_000, 2200], [20_175_000, 2400], [25_620_000, 3200], [64_060_000, 3500], [null, 3700]),
    },
    socialSecurity: { rateBps: 620, wageBaseCents: 18_450_000 },
    medicare: { rateBps: 145, surtaxRateBps: 90, surtaxThresholdCents: 20_000_000 },
    supplementalRateBps: 2200,
    studentLoanInterest: {
      maxDeductionCents: 250_000,
      phaseOut: {
        single: { fromCents: 8_500_000, toCents: 10_000_000 },
        married_joint: { fromCents: 17_500_000, toCents: 20_500_000 },
        married_separate: null,
        head_of_household: { fromCents: 8_500_000, toCents: 10_000_000 },
      },
    },
    retirement: { deferralLimitCents: 2_450_000, catchUp50Cents: 800_000, catchUp60to63Cents: 1_125_000, earlyWithdrawalPenaltyBps: 1000 },
  },
  {
    year: 2027,
    source:
      'IRS Rev. Proc. 2026-35 (brackets, standard deduction, student-loan interest phase-out); SSA 2027 wage base; IRS Notice 2026-66 (plan limits); IRS Pub. 15 for 2027 (payroll and supplemental rates). Verify before relying on them.',
    standardDeduction: { single: 1_660_000, married_joint: 3_320_000, married_separate: 1_660_000, head_of_household: 2_492_500 },
    brackets: {
      single: b([1_280_000, 1000], [5_202_500, 1200], [10_912_500, 2200], [20_832_500, 2400], [26_455_000, 3200], [66_137_500, 3500], [null, 3700]),
      married_joint: b([2_560_000, 1000], [10_405_000, 1200], [21_825_000, 2200], [41_665_000, 2400], [52_910_000, 3200], [79_365_000, 3500], [null, 3700]),
      married_separate: b([1_280_000, 1000], [5_202_500, 1200], [10_912_500, 2200], [20_832_500, 2400], [26_455_000, 3200], [39_682_500, 3500], [null, 3700]),
      head_of_household: b([1_825_000, 1000], [6_965_000, 1200], [10_910_000, 2200], [20_830_000, 2400], [26_455_000, 3200], [66_135_000, 3500], [null, 3700]),
    },
    socialSecurity: { rateBps: 620, wageBaseCents: 19_230_000 },
    medicare: { rateBps: 145, surtaxRateBps: 90, surtaxThresholdCents: 20_000_000 },
    supplementalRateBps: 2200,
    studentLoanInterest: {
      maxDeductionCents: 250_000,
      phaseOut: {
        single: { fromCents: 9_000_000, toCents: 10_500_000 },
        married_joint: { fromCents: 18_000_000, toCents: 21_000_000 },
        married_separate: null,
        head_of_household: { fromCents: 9_000_000, toCents: 10_500_000 },
      },
    },
    retirement: { deferralLimitCents: 2_550_000, catchUp50Cents: 850_000, catchUp60to63Cents: 1_175_000, earlyWithdrawalPenaltyBps: 1000 },
  },
];

export interface StateTaxRate {
  code: string;
  name: string;
  /** Built-in static state income tax rate in basis points (e.g. 990 = 9.9%). */
  rateBps: number;
}

/** The tax year of `STATE_TAX_RATES`, and where the numbers come from, so the next person can check them. */
export const STATE_TAX_RATES_INFO = {
  year: 2026,
  source:
    'Tax Foundation, State Individual Income Tax Rates and Brackets, 2026 (as of January 1); later cuts for 2026: Arkansas HB 1001, Georgia HB 463, South Carolina H. 4216, Utah SB 60, West Virginia SB 392',
};

/**
 * Built-in editable static state income tax rate table (all 50 states + DC), in basis points.
 * Used as the default state tax estimate for a member's tax location unless they set an override.
 * Verify or adjust rates before relying on them.
 *
 * `STATE_TAX_RATES_INFO` names the year and source. States with one rate use that rate. For states
 * with brackets no single rule is settled yet: some have the top rate, others a middle one, and
 * Minnesota's 7.05% is not one of its 2026 rates.
 */
export const STATE_TAX_RATES: StateTaxRate[] = [
  { code: 'AL', name: 'Alabama', rateBps: 500 },
  { code: 'AK', name: 'Alaska', rateBps: 0 },
  { code: 'AZ', name: 'Arizona', rateBps: 250 },
  { code: 'AR', name: 'Arkansas', rateBps: 370 },
  { code: 'CA', name: 'California', rateBps: 930 },
  { code: 'CO', name: 'Colorado', rateBps: 440 },
  { code: 'CT', name: 'Connecticut', rateBps: 550 },
  { code: 'DE', name: 'Delaware', rateBps: 660 },
  { code: 'DC', name: 'District of Columbia', rateBps: 850 },
  { code: 'FL', name: 'Florida', rateBps: 0 },
  { code: 'GA', name: 'Georgia', rateBps: 499 },
  { code: 'HI', name: 'Hawaii', rateBps: 825 },
  { code: 'ID', name: 'Idaho', rateBps: 530 },
  { code: 'IL', name: 'Illinois', rateBps: 495 },
  { code: 'IN', name: 'Indiana', rateBps: 295 },
  { code: 'IA', name: 'Iowa', rateBps: 380 },
  { code: 'KS', name: 'Kansas', rateBps: 558 },
  { code: 'KY', name: 'Kentucky', rateBps: 350 },
  { code: 'LA', name: 'Louisiana', rateBps: 300 },
  { code: 'ME', name: 'Maine', rateBps: 715 },
  { code: 'MD', name: 'Maryland', rateBps: 475 },
  { code: 'MA', name: 'Massachusetts', rateBps: 500 },
  { code: 'MI', name: 'Michigan', rateBps: 425 },
  { code: 'MN', name: 'Minnesota', rateBps: 705 },
  { code: 'MS', name: 'Mississippi', rateBps: 400 },
  { code: 'MO', name: 'Missouri', rateBps: 470 },
  { code: 'MT', name: 'Montana', rateBps: 565 },
  { code: 'NE', name: 'Nebraska', rateBps: 455 },
  { code: 'NV', name: 'Nevada', rateBps: 0 },
  { code: 'NH', name: 'New Hampshire', rateBps: 0 },
  { code: 'NJ', name: 'New Jersey', rateBps: 637 },
  { code: 'NM', name: 'New Mexico', rateBps: 490 },
  { code: 'NY', name: 'New York', rateBps: 685 },
  { code: 'NC', name: 'North Carolina', rateBps: 399 },
  { code: 'ND', name: 'North Dakota', rateBps: 250 },
  { code: 'OH', name: 'Ohio', rateBps: 275 },
  { code: 'OK', name: 'Oklahoma', rateBps: 450 },
  { code: 'OR', name: 'Oregon', rateBps: 990 },
  { code: 'PA', name: 'Pennsylvania', rateBps: 307 },
  { code: 'RI', name: 'Rhode Island', rateBps: 599 },
  { code: 'SC', name: 'South Carolina', rateBps: 521 },
  { code: 'SD', name: 'South Dakota', rateBps: 0 },
  { code: 'TN', name: 'Tennessee', rateBps: 0 },
  { code: 'TX', name: 'Texas', rateBps: 0 },
  { code: 'UT', name: 'Utah', rateBps: 445 },
  { code: 'VT', name: 'Vermont', rateBps: 660 },
  { code: 'VA', name: 'Virginia', rateBps: 575 },
  { code: 'WA', name: 'Washington', rateBps: 0 },
  { code: 'WV', name: 'West Virginia', rateBps: 458 },
  { code: 'WI', name: 'Wisconsin', rateBps: 530 },
  { code: 'WY', name: 'Wyoming', rateBps: 0 },
];

const STATE_BY_CODE = new Map(STATE_TAX_RATES.map((s) => [s.code, s]));

/** Looks up a state's static tax rate entry by two-letter code (case-insensitive). */
export function findStateTaxRate(stateCode: string | null | undefined): StateTaxRate | null {
  if (!stateCode) return null;
  return STATE_BY_CODE.get(stateCode.trim().toUpperCase()) ?? null;
}

/** Returns the built-in static state income tax rate in basis points, or null if unknown. */
export function stateTaxRateBps(stateCode: string | null | undefined): number | null {
  return findStateTaxRate(stateCode)?.rateBps ?? null;
}

/** Resolves the effective state income tax rate: user override wins over the built-in static table. */
export function effectiveStateTaxBps(stateCode: string | null | undefined, overrideBps: number | null | undefined): number | null {
  if (overrideBps !== null && overrideBps !== undefined) return overrideBps;
  return stateTaxRateBps(stateCode);
}

/** Whether a profile's tax rate suits a form: only while the form's state is blank or is the profile's own. */
export function profileTaxRateApplies(formState: string | null, profileState: string | null): boolean {
  return formState === null || formState === profileState;
}
