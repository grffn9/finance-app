import type { ReactNode } from 'react';
import { formatCents, formatDueDate } from '../format';
import type { Summary } from '../summarize';

export function SummaryCards({ summary }: { summary: Summary }) {
  const { nextDue } = summary;
  return (
    <section aria-label="Summary" className="summary">
      <Stat label="Total owed" value={formatCents(summary.totalOwedCents)}>
        {summary.debtCount} {summary.debtCount === 1 ? 'debt' : 'debts'}
      </Stat>
      <Stat label="Minimum payments" value={formatCents(summary.minimumDueCents)}>
        {summary.minimumMissingCount > 0 ? `${summary.minimumMissingCount} unknown` : 'this cycle'}
      </Stat>
      <Stat label="Cash in bank" value={formatCents(summary.cashCents)}>
        checking and savings
      </Stat>
      <Stat label="Next payment" value={nextDue ? formatDueDate(nextDue.date) : '—'}>
        {nextDue
          ? `${nextDue.institutionName} ${nextDue.accountName}${nextDue.minimumPaymentCents !== null ? ` · ${formatCents(nextDue.minimumPaymentCents)}` : ''}`
          : 'no due dates yet'}
      </Stat>
    </section>
  );
}

function Stat({ label, value, children }: { label: string; value: string; children: ReactNode }) {
  const id = `stat-${label.toLowerCase().replace(/\W+/g, '-')}`;
  return (
    <div role="group" aria-labelledby={id} className="card stat">
      <div id={id} className="stat-label">
        {label}
      </div>
      <div className="stat-value">{value}</div>
      <div className="stat-note muted">{children}</div>
    </div>
  );
}
