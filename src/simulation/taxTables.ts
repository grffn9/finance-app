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
  /** Cap on the state and local tax deduction when itemizing. Set by statute, so not indexed. */
  saltCapCents: Record<FilingStatus, number>;
  retirement: {
    /** Employee deferral limit for a 401(k)/403(b), and separately for a 457(b). */
    deferralLimitCents: number;
    catchUp50Cents: number;
    /** The larger catch-up for ages 60 to 63. */
    catchUp60to63Cents: number;
    earlyWithdrawalPenaltyBps: number;
  };
}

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
    saltCapCents: { single: 4_040_000, married_joint: 4_040_000, married_separate: 2_020_000, head_of_household: 4_040_000 },
    retirement: { deferralLimitCents: 2_450_000, catchUp50Cents: 800_000, catchUp60to63Cents: 1_125_000, earlyWithdrawalPenaltyBps: 1000 },
  },
];
