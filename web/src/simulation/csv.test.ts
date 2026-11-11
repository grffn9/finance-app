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
        'Taxes',
        'Take-home pay',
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
});
