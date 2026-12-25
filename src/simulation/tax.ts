import { localIsoDay } from '../domain/spending.js';
import { type Bracket, type FilingStatus, SALT_CAP, TAX_TABLES, type TaxTable } from './taxTables.js';

/**
 * Tax math for the engine. Everything here is annual and in cents; the engine annualizes a month's
 * pay, asks for the year's tax, and withholds a twelfth (spec section 3, INCOME).
 */

const grow = (cents: number, factor: number) => Math.round(cents * factor);

/**
 * The table for a calendar year. Years before the first table use it as is; years after the
 * latest use the latest, with every dollar amount indexed by `inflationBps` a year (the IRS
 * indexes brackets, deductions, the wage base, plan limits and the student-loan interest phase-out).
 * Rates and amounts set by statute (the Medicare surtax threshold, the $2,500 student-loan interest
 * cap) stay put; the SALT cap follows its own statutory schedule (SALT_CAP).
 */
export function taxYear(year: number, inflationBps: number): TaxTable {
  const first = TAX_TABLES[0]!;
  const latest = TAX_TABLES.at(-1)!;
  if (year < first.year) return { ...first, year };
  const exact = TAX_TABLES.find((t) => t.year === year);
  if (exact) return exact;
  const f = (1 + inflationBps / 10_000) ** (year - latest.year);
  const byStatus = <T>(r: Record<FilingStatus, T>, fn: (v: T) => T) =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k, fn(v as T)])) as Record<FilingStatus, T>;
  return {
    ...latest,
    year,
    standardDeduction: byStatus(latest.standardDeduction, (c) => grow(c, f)),
    brackets: byStatus(latest.brackets, (rows: Bracket[]) => rows.map((r) => ({ ...r, upToCents: r.upToCents === null ? null : grow(r.upToCents, f) }))),
    socialSecurity: { ...latest.socialSecurity, wageBaseCents: grow(latest.socialSecurity.wageBaseCents, f) },
    studentLoanInterest: {
      ...latest.studentLoanInterest,
      phaseOut: byStatus(latest.studentLoanInterest.phaseOut, (r) => (r ? { fromCents: grow(r.fromCents, f), toCents: grow(r.toCents, f) } : null)),
    },
    retirement: {
      ...latest.retirement,
      deferralLimitCents: grow(latest.retirement.deferralLimitCents, f),
      catchUp50Cents: grow(latest.retirement.catchUp50Cents, f),
      catchUp60to63Cents: grow(latest.retirement.catchUp60to63Cents, f),
    },
  };
}

/** Federal income tax on a year's AGI after the standard deduction, and the bracket the last dollar falls in. */
export function federalTax(agiCents: number, status: FilingStatus, t: TaxTable): { taxCents: number; marginalBps: number } {
  const taxable = Math.max(0, agiCents - t.standardDeduction[status]);
  let tax = 0;
  let floor = 0;
  let marginalBps = t.brackets[status][0]!.rateBps;
  for (const { upToCents, rateBps } of t.brackets[status]) {
    const top = upToCents ?? Infinity;
    if (taxable > floor) {
      tax += ((Math.min(taxable, top) - floor) * rateBps) / 10_000;
      marginalBps = rateBps;
    }
    if (taxable <= top) break;
    floor = top;
  }
  return { taxCents: Math.round(tax), marginalBps };
}

/** The SALT cap for a year, filing status and income (SALT_CAP in taxTables.ts). */
export function saltCapCents(year: number, status: FilingStatus, agiCents: number): number {
  const share = status === 'married_separate' ? 2 : 1;
  const floor = SALT_CAP.floorCents / share;
  if (year >= SALT_CAP.floorFromYear) return floor;
  const row = SALT_CAP.byYear.find((r) => r.year === year) ?? SALT_CAP.byYear[0]!;
  const over = Math.max(0, agiCents - row.phaseDownFromCents / share);
  return Math.max(floor, row.capCents / share - Math.round((over * SALT_CAP.phaseDownBps) / 10_000));
}

/** One earner's Social Security and Medicare on a paycheck, given wages already paid this year. */
export function payrollTax(wagesCents: number, ytdWagesCents: number, t: TaxTable): number {
  const under = (limit: number) => Math.max(0, Math.min(wagesCents, limit - ytdWagesCents));
  const ssWages = under(t.socialSecurity.wageBaseCents);
  const surtaxWages = wagesCents - under(t.medicare.surtaxThresholdCents);
  return Math.round(
    (ssWages * t.socialSecurity.rateBps + wagesCents * t.medicare.rateBps + surtaxWages * t.medicare.surtaxRateBps) / 10_000,
  );
}

/** The most one earner can defer into a 401(k)/403(b) in the year they turn `age` (a 457(b) has its own). */
export function deferralLimitCents(age: number, t: TaxTable): number {
  const r = t.retirement;
  const catchUp = age >= 60 && age <= 63 ? r.catchUp60to63Cents : age >= 50 ? r.catchUp50Cents : 0;
  return r.deferralLimitCents + catchUp;
}

/**
 * Estimates monthly after-tax take-home pay from monthly gross income and an optional flat state
 * income tax rate (basis points). Uses single-filer standard deduction federal brackets and FICA
 * from `taxYear`, for the year of `today` (YYYY-MM-DD), so Spending capacity and Simulation share consistent tax assumptions.
 */
export function estimateMonthlyAfterTaxCents(
  monthlyGrossCents: number,
  stateTaxBps: number | null | undefined,
  today: string = localIsoDay(),
): { monthlyNetCents: number; annualTaxCents: number } {
  if (monthlyGrossCents <= 0) return { monthlyNetCents: 0, annualTaxCents: 0 };
  const annualGrossCents = monthlyGrossCents * 12;
  const table = taxYear(Number(today.slice(0, 4)), 250);
  const { taxCents: federalCents } = federalTax(annualGrossCents, 'single', table);
  const ficaCents = payrollTax(annualGrossCents, 0, table);
  const stateBps = stateTaxBps ?? 500;
  const stateCents = Math.round((annualGrossCents * stateBps) / 10_000);
  const annualTaxCents = Math.min(annualGrossCents, federalCents + ficaCents + stateCents);
  const monthlyNetCents = Math.max(0, Math.round((annualGrossCents - annualTaxCents) / 12));
  return { monthlyNetCents, annualTaxCents };
}
