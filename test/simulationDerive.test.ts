import { describe, expect, it } from 'vitest';
import {
  type DeriveTxn,
  cardPaidInFull,
  classifyRetirement,
  detectIncomeStreams,
  monthsUntil,
  summarizeSpending,
} from '../src/simulation/derive.js';

const today = '2026-11-07';

let seq = 0;
const tx = (over: Partial<DeriveTxn>): DeriveTxn => ({
  id: `t${seq++}`,
  accountId: 'chk',
  amountCents: 1000,
  date: '2026-10-01',
  description: 'X',
  merchantName: null,
  category: null,
  categoryDetailed: null,
  pending: false,
  linkedDebtAccountId: null,
  ...over,
});

/** ISO dates every `days` days, going back from `last`. */
function every(days: number, last: string, count: number): string[] {
  const end = Date.parse(`${last}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) => new Date(end - (count - 1 - i) * days * 86_400_000).toISOString().slice(0, 10));
}

const wage = (date: string, cents: number, description = 'ACME CORP PAYROLL PPD ID: 99812') =>
  tx({ date, amountCents: -cents, description, category: 'INCOME', categoryDetailed: 'INCOME_WAGES' });

describe('detectIncomeStreams', () => {
  it('finds a biweekly paycheck and annualizes it to a monthly figure', () => {
    const txns = every(14, '2026-10-30', 20).map((d) => wage(d, 210_000));
    const [stream, ...rest] = detectIncomeStreams(txns, today);
    expect(rest).toEqual([]);
    expect(stream).toMatchObject({
      payer: 'ACME CORP PAYROLL PPD ID',
      accountId: 'chk',
      frequency: 'BIWEEKLY',
      netPayCents: 210_000,
      monthlyNetCents: 455_000, // 2,100 × 26 / 12
      paychecks: 20,
      lastDate: '2026-10-30',
      bonuses: [],
    });
  });

  it('tells semi-monthly pay apart from biweekly', () => {
    const dates = ['2026-06-15', '2026-06-30', '2026-07-15', '2026-07-31', '2026-08-14', '2026-08-31', '2026-09-15', '2026-09-30'];
    const [stream] = detectIncomeStreams(dates.map((d) => wage(d, 300_000)), today);
    expect(stream).toMatchObject({ frequency: 'SEMI_MONTHLY', monthlyNetCents: 600_000 });
  });

  it('pulls out large irregular paychecks as bonuses, leaving regular pay untouched', () => {
    const regular = every(14, '2026-10-30', 12).map((d) => wage(d, 200_000));
    const bonus = wage('2026-03-13', 900_000);
    const [stream] = detectIncomeStreams([...regular, bonus], today);
    expect(stream).toMatchObject({ netPayCents: 200_000, paychecks: 12, bonuses: [{ date: '2026-03-13', amountCents: 900_000 }] });
  });

  it('ignores interest, transfers, pending deposits, and anything older than a year', () => {
    const txns = [
      ...every(14, '2026-10-30', 6).map((d) => wage(d, 100_000)),
      ...every(30, '2026-10-28', 6).map((d) => tx({ date: d, amountCents: -312, category: 'INCOME', categoryDetailed: 'INCOME_INTEREST_EARNED', description: 'INTEREST' })),
      ...every(14, '2026-10-29', 6).map((d) => tx({ date: d, amountCents: -50_000, category: 'TRANSFER_IN', description: 'ZELLE FROM SAM' })),
      wage('2026-11-06', 100_000, 'ACME CORP PAYROLL'),
      ...every(14, '2025-09-01', 6).map((d) => wage(d, 100_000, 'OLD EMPLOYER PAYROLL')),
    ];
    txns.at(-7)!.pending = true;
    const streams = detectIncomeStreams(txns, today);
    expect(streams.map((s) => s.payer)).toEqual(['ACME CORP PAYROLL PPD ID']);
  });

  it('falls back to the primary INCOME category on transactions synced before detailed categories were stored', () => {
    const txns = every(30, '2026-10-30', 6).map((d) =>
      tx({ date: d, amountCents: -400_000, category: 'INCOME', description: 'STATE OF OHIO DIR DEP' }),
    );
    expect(detectIncomeStreams(txns, today)).toMatchObject([{ frequency: 'MONTHLY', monthlyNetCents: 400_000 }]);
  });

  it('needs at least three paychecks to call something a stream', () => {
    expect(detectIncomeStreams([wage('2026-10-02', 1), wage('2026-10-16', 1)], today)).toEqual([]);
  });
});

describe('summarizeSpending', () => {
  const spend = (date: string, cents: number, category: string | null, categoryDetailed: string | null = null, accountId = 'chk') =>
    tx({ date, amountCents: cents, category, categoryDetailed, accountId });

  it('averages essential and discretionary spending over the last 12 full months', () => {
    const txns = [];
    for (let m = 0; m < 12; m++) {
      const month = new Date(Date.UTC(2025, 10 + m, 5)).toISOString().slice(0, 10); // Nov 2025 … Oct 2026
      txns.push(spend(month, 150_000, 'RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_RENT'));
      txns.push(spend(month, 60_000, 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES', 'card'));
      txns.push(spend(month, 20_000, 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_RESTAURANT', 'card'));
      txns.push(spend(month, 30_000, 'ENTERTAINMENT'));
    }
    // Not spending: card payments, transfers, loan payments, income, pending, this month, >12 months ago.
    txns.push(spend('2026-10-20', 500_000, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'));
    txns.push(spend('2026-10-21', 100_000, 'TRANSFER_OUT'));
    txns.push(spend('2026-10-22', -200_000, 'INCOME', 'INCOME_WAGES'));
    txns.push({ ...spend('2026-10-23', 99_000, 'ENTERTAINMENT'), pending: true });
    txns.push(spend('2026-11-02', 99_000, 'ENTERTAINMENT'));
    txns.push(spend('2025-10-30', 99_000, 'ENTERTAINMENT'));
    // A refund nets against spending.
    txns.push(spend('2026-10-24', -12_000, 'ENTERTAINMENT', null, 'card'));

    const s = summarizeSpending(txns, today);
    expect(s).toMatchObject({ monthsOfData: 12, essentialMonthlyCents: 210_000, discretionaryMonthlyCents: 49_000 });
    expect(s!.months).toHaveLength(12);
    expect(s!.months.at(-1)).toEqual({ month: '2026-10', essentialCents: 210_000, discretionaryCents: 38_000 });
  });

  it('divides by the months actually covered when there is less than a year of history', () => {
    const s = summarizeSpending([spend('2026-08-03', 90_000, 'MEDICAL'), spend('2026-10-03', 30_000, 'MEDICAL')], today);
    expect(s).toMatchObject({ monthsOfData: 3, essentialMonthlyCents: 40_000, discretionaryMonthlyCents: 0 });
  });

  it('splits seasonal spikes out of the monthly baseline, so the year adds up once', () => {
    const txns = [];
    for (let m = 0; m < 12; m++) {
      const d = new Date(Date.UTC(2025, 10 + m, 5)).toISOString().slice(0, 10);
      txns.push(spend(d, 80_000, 'RENT_AND_UTILITIES'), spend(d, 20_000, 'ENTERTAINMENT'));
    }
    txns.push(spend('2025-12-10', 120_000, 'GENERAL_MERCHANDISE')); // holidays
    txns.push(spend('2026-04-10', 240_000, 'GENERAL_SERVICES', 'GENERAL_SERVICES_INSURANCE')); // annual premium
    const s = summarizeSpending(txns, today)!;

    // A normal month is 100,000; the spikes are on top of that, not folded into it.
    expect(s).toMatchObject({ essentialMonthlyCents: 80_000, discretionaryMonthlyCents: 20_000 });
    expect(s.seasonalBills).toEqual([
      { month: 4, extraCents: 240_000 },
      { month: 12, extraCents: 120_000 },
    ]);
    const year = 12 * (s.essentialMonthlyCents + s.discretionaryMonthlyCents) + s.seasonalBills.reduce((t, b) => t + b.extraCents, 0);
    expect(year).toBe(12 * 100_000 + 120_000 + 240_000);
  });

  it('returns null with no spending history', () => {
    expect(summarizeSpending([], today)).toBeNull();
  });

  it("leaves out payments on a debt added by hand, matched on the bank's description, but keeps other tax payments", () => {
    const tax = (date: string, cents: number, description: string, merchantName: string | null = null) =>
      tx({ date, amountCents: cents, description, merchantName, category: 'GOVERNMENT_AND_NON_PROFIT', categoryDetailed: 'GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT' });
    const txns = [
      spend('2026-10-03', 50_000, 'RENT_AND_UTILITIES'),
      // Real Plaid data files an IRS installment payment as a tax payment, which counts as essential.
      tax('2026-10-28', 110_000, 'IRS USATAXPYMT 270612345'),
      tax('2026-10-29', 5_000, 'ACH DEBIT', 'Irs Usataxpymt'),
      // The town's car excise tax is real spending.
      tax('2026-10-20', 38_000, 'TOWN EXCISE TAX'),
    ];

    expect(summarizeSpending(txns, today)!.months.at(-1)!.essentialCents).toBe(50_000 + 110_000 + 5_000 + 38_000);
    expect(summarizeSpending(txns, today, ['irs usataxpymt'])!.months.at(-1)!.essentialCents).toBe(50_000 + 38_000);
  });

  it('leaves out a payment linked to a debt, whatever category the bank gave it', () => {
    const txns = [
      spend('2026-10-03', 50_000, 'RENT_AND_UTILITIES'),
      spend('2026-10-10', 7_000, 'GENERAL_SERVICES'),
      { ...spend('2026-10-15', 40_000, 'GENERAL_SERVICES'), linkedDebtAccountId: 'loan' },
      { ...spend('2026-10-16', 30_000, null), linkedDebtAccountId: 'loan' },
    ];
    expect(summarizeSpending(txns, today)!.months.at(-1)).toEqual({ month: '2026-10', essentialCents: 57_000, discretionaryCents: 0 });
  });

  it('counts a purchase whose stored link names the card it is on', () => {
    const txns = [
      spend('2026-10-03', 50_000, 'RENT_AND_UTILITIES'),
      { ...spend('2026-10-15', 40_000, 'GENERAL_SERVICES'), accountId: 'card', linkedDebtAccountId: 'card' },
    ];
    expect(summarizeSpending(txns, today)!.months.at(-1)).toEqual({ month: '2026-10', essentialCents: 90_000, discretionaryCents: 0 });
  });

  it('ignores blank payment-match text rather than matching everything', () => {
    const s = summarizeSpending([spend('2026-10-03', 50_000, 'RENT_AND_UTILITIES')], today, ['  ']);
    expect(s!.essentialMonthlyCents).toBe(50_000);
  });
});

describe('cardPaidInFull', () => {
  const card = (statement: number | null, payment: number | null, statementDate: string | null = '2026-10-25', paymentDate: string | null = '2026-11-01') => ({
    lastStatementBalanceCents: statement,
    lastStatementDate: statementDate,
    lastPaymentCents: payment,
    lastPaymentDate: paymentDate,
  });

  it('compares the statement with the payment made after it', () => {
    expect(cardPaidInFull(card(150_000, 150_000))).toBe(true);
    expect(cardPaidInFull(card(150_000, 3_500))).toBe(false);
  });

  it('is true for a zero statement whatever the payments', () => {
    expect(cardPaidInFull(card(0, null, '2026-10-25', null))).toBe(true);
  });

  it('is unknown when the last payment was for an earlier statement', () => {
    // $1,500 paid Oct 20 covers the September statement; the Oct 25 statement isn't paid yet.
    expect(cardPaidInFull(card(100_000, 150_000, '2026-10-25', '2026-10-20'))).toBeNull();
  });

  it('is unknown when amounts or dates are missing', () => {
    expect(cardPaidInFull(card(null, 3_500))).toBeNull();
    expect(cardPaidInFull(card(150_000, null))).toBeNull();
    expect(cardPaidInFull(card(150_000, 150_000, null))).toBeNull();
    expect(cardPaidInFull(card(150_000, 150_000, '2026-10-25', null))).toBeNull();
  });
});

describe('classifyRetirement', () => {
  it('sorts accounts into tax buckets by Plaid subtype', () => {
    expect(classifyRetirement('investment', '401k')).toBe('traditional');
    expect(classifyRetirement('investment', 'sep ira')).toBe('traditional');
    expect(classifyRetirement('investment', 'roth 403B')).toBe('roth');
    expect(classifyRetirement('investment', 'roth')).toBe('roth');
    expect(classifyRetirement('investment', 'brokerage')).toBe('taxable');
    expect(classifyRetirement('investment', 'hsa')).toBe('hsa');
    expect(classifyRetirement('depository', 'hsa')).toBe('hsa');
    expect(classifyRetirement('investment', '529')).toBeNull();
    expect(classifyRetirement('depository', 'checking')).toBeNull();
  });

  it('counts an investment account the bank gives no kind as taxable, and no other type of account', () => {
    for (const subtype of ['other', 'Other', '', null]) {
      expect(classifyRetirement('investment', subtype)).toBe('taxable');
      for (const type of ['depository', 'credit', 'loan', 'other']) expect(classifyRetirement(type, subtype)).toBeNull();
    }
  });

  it('still leaves out money set aside for education, health or someone else', () => {
    for (const subtype of ['529', 'education savings account', 'health reimbursement arrangement', 'ugma', 'utma']) {
      expect(classifyRetirement('investment', subtype)).toBeNull();
    }
  });
});

describe('monthsUntil', () => {
  it('counts monthly payments left through maturity, never negative', () => {
    expect(monthsUntil('2051-06-01', today)).toBe(295);
    expect(monthsUntil('2026-12-01', today)).toBe(1);
    expect(monthsUntil('2020-01-01', today)).toBe(0);
    expect(monthsUntil(null, today)).toBeNull();
  });
});
