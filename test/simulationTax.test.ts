import { describe, expect, it } from 'vitest';
import { deferralLimitCents, estimateMonthlyAfterTaxCents, federalTax, payrollTax, saltCapCents, taxYear } from '../src/simulation/tax.js';
import { effectiveStateTaxBps, findStateTaxRate, STATE_TAX_RATES, STATE_TAX_RATES_INFO, stateTaxRateBps, TAX_TABLES } from '../src/simulation/taxTables.js';

const t2026 = taxYear(2026, 0);
const t2027 = taxYear(2027, 0);

describe('federal income tax', () => {
  it('applies the standard deduction and the 2026 married-filing-jointly brackets', () => {
    // $182,200 AGI − $32,200 standard deduction = $150,000 taxable:
    // 10% × 24,800 + 12% × 76,000 + 22% × 49,200 = 2,480 + 9,120 + 10,824.
    expect(federalTax(18_220_000, 'married_joint', t2026)).toEqual({ taxCents: 2_242_400, marginalBps: 2200 });
  });

  it('uses the single brackets for a single filer, and owes nothing below the deduction', () => {
    // $60,000 − $16,100 = $43,900: 10% × 12,400 + 12% × 31,500.
    expect(federalTax(6_000_000, 'single', t2026)).toEqual({ taxCents: 502_000, marginalBps: 1200 });
    expect(federalTax(1_500_000, 'single', t2026)).toEqual({ taxCents: 0, marginalBps: 1000 });
  });

  it('matches the tax Rev. Proc. 2026-35 prints at the top of each 2027 bracket', () => {
    const printed = {
      single: [128_000, 598_700, 1_854_900, 4_235_700, 6_034_900, 19_923_775],
      married_joint: [256_000, 1_197_400, 3_709_800, 8_471_400, 12_069_800, 21_329_050],
      married_separate: [128_000, 598_700, 1_854_900, 4_235_700, 6_034_900, 10_664_525],
      head_of_household: [182_500, 799_300, 1_667_200, 4_048_000, 5_848_000, 19_736_000],
    };
    for (const status of ['single', 'married_joint', 'married_separate', 'head_of_household'] as const) {
      const tops = t2027.brackets[status].slice(0, -1).map((r) => r.upToCents!);
      expect(tops.map((top) => federalTax(top + t2027.standardDeduction[status], status, t2027).taxCents)).toEqual(printed[status]);
    }
    // $100,000 − $16,600 = $83,400: 5,987 + 22% × 31,375.
    expect(federalTax(10_000_000, 'single', t2027)).toEqual({ taxCents: 1_288_950, marginalBps: 2200 });
  });
});

describe('payroll tax', () => {
  it('stops Social Security tax at the wage base, but not Medicare', () => {
    // $180,000 earned so far this year; only $4,500 of this $10,000 is under the $184,500 base.
    expect(payrollTax(1_000_000, 18_000_000, t2026)).toBe(27_900 + 14_500);
    expect(payrollTax(1_000_000, 20_000_000, t2026)).toBe(14_500 + 9_000);
    // The 2027 base is $192,300: $2,300 of this $10,000 is under it.
    expect(payrollTax(1_000_000, 19_000_000, t2027)).toBe(14_260 + 14_500);
  });

  it('adds the 0.9% Medicare surtax on wages above $200,000', () => {
    // $195,000 so far: $5,000 of this paycheck is above $200,000. No Social Security (past the base).
    expect(payrollTax(1_000_000, 19_500_000, t2026)).toBe(14_500 + 4_500);
  });
});

describe('retirement deferral limits', () => {
  it('adds the age-50 catch-up, and the larger one at ages 60 to 63', () => {
    expect(deferralLimitCents(45, t2026)).toBe(2_450_000);
    expect(deferralLimitCents(50, t2026)).toBe(3_250_000);
    expect(deferralLimitCents(61, t2026)).toBe(3_575_000);
    expect(deferralLimitCents(64, t2026)).toBe(3_250_000);
    expect([45, 50, 61, 64].map((age) => deferralLimitCents(age, t2027))).toEqual([2_550_000, 3_400_000, 3_725_000, 3_400_000]);
  });
});

describe('tax tables', () => {
  it('reuses the latest year after it, with dollar amounts indexed by inflation', () => {
    const later = taxYear(2029, 300);
    expect(later.year).toBe(2029);
    expect(later.standardDeduction.married_joint).toBe(Math.round(3_320_000 * 1.03 ** 2));
    expect(later.brackets.married_joint[0]!.upToCents).toBe(Math.round(2_560_000 * 1.03 ** 2));
    expect(later.socialSecurity.wageBaseCents).toBe(Math.round(19_230_000 * 1.03 ** 2));
    expect(later.studentLoanInterest.phaseOut.single!.fromCents).toBe(Math.round(9_000_000 * 1.03 ** 2));
    expect(later.retirement.deferralLimitCents).toBe(Math.round(2_550_000 * 1.03 ** 2));
    // Rates and the statutory surtax threshold don't move.
    expect(later.brackets.married_joint.map((b) => b.rateBps)).toEqual(t2027.brackets.married_joint.map((b) => b.rateBps));
    expect(later.medicare.surtaxThresholdCents).toBe(20_000_000);
  });

  it('uses the published 2027 figures, whatever the inflation setting', () => {
    expect(taxYear(2027, 300)).toEqual(t2027);
    expect(t2027.standardDeduction).toEqual({ single: 1_660_000, married_joint: 3_320_000, married_separate: 1_660_000, head_of_household: 2_492_500 });
    expect(t2027.studentLoanInterest.phaseOut).toEqual({
      single: { fromCents: 9_000_000, toCents: 10_500_000 },
      married_joint: { fromCents: 18_000_000, toCents: 21_000_000 },
      married_separate: null,
      head_of_household: { fromCents: 9_000_000, toCents: 10_500_000 },
    });
  });

  it('uses the earliest table, unindexed, for years before it', () => {
    expect(taxYear(2024, 300)).toEqual({ ...TAX_TABLES[0], year: 2024 });
  });
});

describe('SALT cap', () => {
  it('follows the statutory schedule: 1% more a year through 2029, then back to $10,000 in 2030', () => {
    expect([2026, 2027, 2028, 2029, 2030, 2040].map((y) => saltCapCents(y, 'single', 0))).toEqual([
      4_040_000, 4_080_400, 4_121_200, 4_162_400, 1_000_000, 1_000_000,
    ]);
    // Half for married filing separately.
    expect(saltCapCents(2026, 'married_separate', 0)).toBe(2_020_000);
    expect(saltCapCents(2030, 'married_separate', 0)).toBe(500_000);
  });

  it('shrinks by 30% of income over the threshold, but not below $10,000', () => {
    expect(saltCapCents(2026, 'married_joint', 50_500_000)).toBe(4_040_000);
    // $95,000 over $505,000: 40,400 − 28,500.
    expect(saltCapCents(2026, 'married_joint', 60_000_000)).toBe(1_190_000);
    expect(saltCapCents(2026, 'married_joint', 70_000_000)).toBe(1_000_000);
    // Married filing separately: half the threshold and half the floor.
    expect(saltCapCents(2026, 'married_separate', 35_250_000)).toBe(500_000);
  });
});

describe('state tax rate tables', () => {
  it('covers all 50 states plus DC and resolves built-in rates with user overrides winning', () => {
    expect(STATE_TAX_RATES).toHaveLength(51);
    expect(findStateTaxRate('or')).toEqual({ code: 'OR', name: 'Oregon', rateBps: 990 });
    expect(stateTaxRateBps('TX')).toBe(0);
    expect(stateTaxRateBps('ZZ')).toBeNull();
    expect(effectiveStateTaxBps('OR', null)).toBe(990);
    expect(effectiveStateTaxBps('OR', 525)).toBe(525);
    expect(effectiveStateTaxBps('TX', 300)).toBe(300);
    expect(effectiveStateTaxBps('OR', 0)).toBe(0);
  });

  it('names the year and source of the state rates', () => {
    expect(STATE_TAX_RATES_INFO.year).toBe(2026);
    expect(STATE_TAX_RATES_INFO.source).toContain('2026');
  });

  it('has the 2026 rate of every state with one flat rate', () => {
    const flat = { AZ: 250, CO: 440, GA: 499, IA: 380, ID: 530, IL: 495, IN: 295, KY: 350, LA: 300, MI: 425, MS: 400, NC: 399, OH: 275, PA: 307, UT: 445 };
    expect(Object.fromEntries(Object.keys(flat).map((code) => [code, stateTaxRateBps(code)]))).toEqual(flat);
  });

  it('has the 2026 top rate of the bracketed states whose top rate was cut', () => {
    const top = { AR: 370, KS: 558, MT: 565, NE: 455, OK: 450, SC: 521, WV: 458 };
    expect(Object.fromEntries(Object.keys(top).map((code) => [code, stateTaxRateBps(code)]))).toEqual(top);
  });
});

describe('monthly after-tax estimation', () => {
  it('estimates monthly take-home from monthly gross income and state tax rate', () => {
    const tx = estimateMonthlyAfterTaxCents(600_000, 0, '2026-11-05');
    const or = estimateMonthlyAfterTaxCents(600_000, 990, '2026-11-05');
    expect(tx.monthlyNetCents).toBeGreaterThan(400_000);
    expect(tx.monthlyNetCents).toBeLessThan(600_000);
    expect(or.monthlyNetCents).toBeLessThan(tx.monthlyNetCents);
    expect(estimateMonthlyAfterTaxCents(0, 500)).toEqual({ monthlyNetCents: 0, annualTaxCents: 0 });
  });
});
