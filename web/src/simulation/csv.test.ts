import { describe, expect, it } from 'vitest';
import { pathView } from '../test/simulationFixtures';
import { pathTable, toCsv } from './csv';

describe('toCsv', () => {
  it('quotes fields with commas, quotes or line breaks, and leaves blanks empty', () => {
    expect(toCsv(['Month', 'Note, if any'], [['2027-01', 'say "hi"'], ['2027-02', null], ['2027-03', 'two\nlines']])).toBe(
      'Month,"Note, if any"\r\n2027-01,"say ""hi"""\r\n2027-02,\r\n2027-03,"two\nlines"\r\n',
    );
  });
});

describe('pathTable', () => {
  it('lays a replayed path out month by month in today’s dollars, with a column per debt and each month’s events', () => {
    const { header, rows } = pathTable(pathView());
    expect(header.slice(0, 5)).toEqual(['Month', 'Total debt', 'Venture', 'Direct Loan', 'Open debts']);
    expect(header).toEqual(
      expect.arrayContaining([
        'Interest',
        'Interest after tax',
        'Interest so far',
        'Interest after tax so far',
        'Gross pay',
        'Bonus',
        'Taxes (bonus included)',
        'Take-home pay',
        'Bonus take-home',
        'Leftover after minimums',
        'Cash',
        'Cash buffer (months)',
        'Traditional',
        'Roth',
        'Taxable',
        'HSA',
        'Employer match',
        'Unvested match',
        'Net worth',
        'Required payments',
        'Card utilization (%)',
        'Credit score',
        'Score band',
        'Events',
      ]),
    );
    const col = (name: string) => header.indexOf(name);
    // Dollars, deflated by the month's deflator: $12,000 in month 2 is $9,600 today.
    expect(rows[0]![col('Total debt')]).toBe(13_000);
    expect(rows[1]![col('Total debt')]).toBe(9_600);
    expect(rows[1]![col('Venture')]).toBe(1_600);
    expect(rows[1]![col('Card utilization (%)')]).toBe(20);
    expect(rows[1]![col('Cash buffer (months)')]).toBe(2.5);
    expect(rows[1]![col('Events')]).toBe('Missed payment: Venture; Shortfall borrowing: $1,000; 401(k) tapped; PMI removed: Direct Loan');
    expect(rows[0]![col('Events')]).toBe('');
  });

  it('adds up each month’s interest in that month’s today’s dollars, so the running totals never fall', () => {
    const { header, rows } = pathTable(pathView());
    const col = (name: string) => header.indexOf(name);
    // $110 a month of interest, deflated by 1, 1.25 and 1.5: $110 + $88 + $73.33.
    expect(rows.map((r) => r[col('Interest so far')])).toEqual([110, 198, 271.33]);
    // $100 a month after tax: $100 + $80 + $66.67.
    expect(rows.map((r) => r[col('Interest after tax so far')])).toEqual([100, 180, 246.67]);
  });

  it('shows a bonus month’s bonus beside the tax that includes it', () => {
    const path = pathView();
    path.months[1] = { ...path.months[1]!, bonusGrossCents: 250_000, bonusNetCents: 150_000 };
    const { header, rows } = pathTable(path);
    expect(rows[1]![header.indexOf('Bonus')]).toBe(2_000);
    expect(rows[1]![header.indexOf('Bonus take-home')]).toBe(1_200);
    expect(rows[0]![header.indexOf('Bonus')]).toBe(0);
  });

  it('shows last year’s tax settled in April, refunded or owed', () => {
    const path = pathView();
    path.months[1] = { ...path.months[1]!, taxRefundCents: 50_000 };
    path.months[2] = { ...path.months[2]!, taxOwedCents: 30_000 };
    const { header, rows } = pathTable(path);
    const col = (name: string) => header.indexOf(name);
    expect(rows.map((r) => r[col('Tax refund')])).toEqual([0, 400, 0]);
    expect(rows.map((r) => r[col('Tax owed')])).toEqual([0, 0, 200]);
  });
});
