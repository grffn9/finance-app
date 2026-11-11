import type { PathMonth, PathView } from './types';

/**
 * A replayed path as a table, one row per month, in today's dollars: what the "Month by month"
 * section shows and what its CSV download holds. Money is in dollars and cents (12345.67).
 */

export type Cell = number | string | null;

export interface PathColumn {
  label: string;
  /** How the on-page table formats it; the CSV keeps the raw value. */
  kind: 'month' | 'dollars' | 'count' | 'months' | 'percent' | 'text';
  /** `i` is the month's index in the path. */
  value: (m: PathMonth, toToday: (cents: number) => number, i: number) => Cell;
}

const dollars = (label: string, cents: (m: PathMonth) => number): PathColumn => ({ label, kind: 'dollars', value: (m, today) => today(cents(m)) });

/** "$1,234" from dollars, for event text. */
const wholeDollars = (d: number) => `$${Math.round(d).toLocaleString('en-US')}`;

export function pathColumns(path: PathView): PathColumn[] {
  const name = new Map(path.debts.map((d) => [d.id, d.name]));
  const names = (ids: string[]) => ids.map((id) => name.get(id) ?? id).join(', ');
  /** A running total of each month's amount in today's dollars, deflated by its own month (as the scorecard adds it up). */
  const runningTotal = (cents: (m: PathMonth) => number) => {
    let total = 0;
    return path.months.map((m, i) => (total += Math.round(cents(m) / (path.deflators[i] ?? 1))) / 100);
  };
  const interestSoFar = runningTotal((m) => m.interestCents);
  const afterTaxSoFar = runningTotal((m) => m.interestAfterTaxCents);
  return [
    { label: 'Month', kind: 'month', value: (m) => m.month },
    dollars('Total debt', (m) => m.totalDebtCents),
    ...path.debts.map((d) => dollars(d.name, (m) => m.debts[d.id]?.balanceCents ?? 0)),
    { label: 'Open debts', kind: 'count', value: (m) => m.openDebts },
    dollars('Interest', (m) => m.interestCents),
    dollars('Interest after tax', (m) => m.interestAfterTaxCents),
    { label: 'Interest so far', kind: 'dollars', value: (_m, _today, i) => interestSoFar[i]! },
    { label: 'Interest after tax so far', kind: 'dollars', value: (_m, _today, i) => afterTaxSoFar[i]! },
    dollars('Gross pay', (m) => m.grossPayCents),
    // A bonus is kept apart from the monthly budget, but its withholding is in the month's taxes.
    dollars('Bonus', (m) => m.bonusGrossCents),
    dollars('Taxes (bonus included)', (m) => m.taxCents),
    dollars('Take-home pay', (m) => m.netPayCents),
    dollars('Bonus take-home', (m) => m.bonusNetCents),
    // Last year's tax, settled each April: an amount owed is paid before leftover.
    dollars('Tax refund', (m) => m.taxRefundCents),
    dollars('Tax owed', (m) => m.taxOwedCents),
    dollars('Leftover after minimums', (m) => m.leftoverCents),
    dollars('Cash', (m) => m.cashCents),
    { label: 'Cash buffer (months)', kind: 'months', value: (m) => (m.bufferMonths === null ? null : Math.round(m.bufferMonths * 100) / 100) },
    dollars('Traditional', (m) => m.traditionalCents),
    dollars('Roth', (m) => m.rothCents),
    dollars('Taxable', (m) => m.taxableCents),
    dollars('HSA', (m) => m.hsaCents),
    dollars('Employer match', (m) => m.matchCents),
    dollars('Unvested match', (m) => m.unvestedMatchCents),
    dollars('Net worth', (m) => m.netWorthCents),
    dollars('Required payments', (m) => m.obligationsCents),
    { label: 'Card utilization (%)', kind: 'percent', value: (m) => (m.utilizationBps === null ? null : m.utilizationBps / 100) },
    { label: 'Credit score', kind: 'count', value: (m) => m.creditScore },
    { label: 'Score band', kind: 'text', value: (m) => m.scoreBand },
    {
      label: 'Events',
      kind: 'text',
      value: (m, today) => {
        const e = m.events;
        return [
          e.missedPayments.length ? `Missed payment: ${names(e.missedPayments)}` : '',
          e.shortfallBorrowingCents ? `Shortfall borrowing: ${wholeDollars(today(e.shortfallBorrowingCents))}` : '',
          e.tapped401k ? '401(k) tapped' : '',
          e.refinanced.length ? `Refinanced: ${e.refinanced.join(', ')}` : '',
          e.newLoans.length ? `New loan: ${e.newLoans.join(', ')}` : '',
          e.pmiRemoved.length ? `PMI removed: ${names(e.pmiRemoved)}` : '',
        ]
          .filter(Boolean)
          .join('; ');
      },
    },
  ];
}

/** The path's header and rows, money converted to today's dollars. */
export function pathTable(path: PathView): { header: string[]; rows: Cell[][]; columns: PathColumn[] } {
  const columns = pathColumns(path);
  const rows = path.months.map((m, i) => {
    const deflator = path.deflators[i] ?? 1;
    const today = (cents: number) => Math.round(cents / deflator) / 100;
    return columns.map((c) => c.value(m, today, i));
  });
  return { header: columns.map((c) => c.label), rows, columns };
}

/** RFC 4180 CSV: fields with commas, quotes or line breaks are quoted; rows end in CRLF. */
export function toCsv(header: string[], rows: Cell[][]): string {
  const field = (v: Cell) => {
    if (v === null) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header, ...rows].map((r) => `${r.map(field).join(',')}\r\n`).join('');
}
