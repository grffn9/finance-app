import type { ReactNode } from 'react';
import { type BalanceGaps, gapsText } from '../balances';
import { formatCents, formatDueDate } from '../format';
import type { Summary } from '../summarize';

export function SummaryCards({ summary }: { summary: Summary }) {
  const { nextDue } = summary;
  const held = (
    [
      ['savings', summary.savingsCents],
      ['investments', summary.investmentsCents],
      ['retirement', summary.retirementCents],
    ] as const
  ).filter(([, cents]) => cents !== 0);
  return (
    <section aria-label="Summary" className="summary">
      <Stat label="Total owed" value={formatCents(summary.totalOwedCents)}>
        {summary.debtCount} {summary.debtCount === 1 ? 'debt' : 'debts'}
        {summary.cosignedCents > 0 && `, plus ${formatCents(summary.cosignedCents)} cosigned`}
        <Gaps of={summary.gaps.owed} />
      </Stat>
      <Stat label="Minimum payments" value={formatCents(summary.minimumDueCents)}>
        {summary.minimumMissingCount > 0 ? `${summary.minimumMissingCount} unknown` : 'this cycle'}
      </Stat>
      <Stat label="Cash in bank" value={formatCents(summary.cashCents)}>
        checking and savings
        <Gaps of={summary.gaps.cash} />
      </Stat>
      <Stat label="Savings and investments" value={formatCents(summary.savingsCents + summary.investmentsCents + summary.retirementCents)}>
        {held.length > 0 ? held.map(([label, cents]) => `${label} ${formatCents(cents)}`).join(' · ') : summary.gaps.held.missing > 0 ? 'no figures yet' : 'none added yet'}
        <Gaps of={summary.gaps.held} />
      </Stat>
      <Stat label="Next payment" value={nextDue ? <DueValue text={formatDueDate(nextDue.date)} /> : '—'}>
        {nextDue
          ? `${nextDue.institutionName} ${nextDue.accountName}${nextDue.minimumPaymentCents !== null ? ` · ${formatCents(nextDue.minimumPaymentCents, nextDue.currency)}` : ''}`
          : 'no due dates yet'}
      </Stat>
    </section>
  );
}

/** "Nov 20 · in 13 days": the date large, the countdown smaller, so the card doesn't wrap. */
function DueValue({ text }: { text: string }) {
  const [date, ...rest] = text.split(' · ');
  return (
    <>
      {date}
      {rest.length > 0 && <span className="stat-sub"> · {rest.join(' · ')}</span>}
    </>
  );
}

/** Says when a total leaves out a balance or counts an old one. */
function Gaps({ of }: { of: BalanceGaps }) {
  const text = gapsText(of);
  return text && <> · {text}</>;
}

function Stat({ label, value, children }: { label: string; value: ReactNode; children: ReactNode }) {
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
