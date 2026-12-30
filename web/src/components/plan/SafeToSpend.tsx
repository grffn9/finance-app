import { daysUntil, formatCents } from '../../format';
import type { HouseholdPlanView } from '../../types';
import { Notes } from './parts';
import { dayText, minus, wholeDollars, weekdayText } from './text';

/** The page's one big number. Without a paycheck or a checking balance it says what is missing instead. */
export function SafeToSpend({ plan }: { plan: HouseholdPlanView }) {
  const safe = plan.safeToSpend;
  const notes = <Notes warnings={plan.warnings} kinds={['stale-bank', 'missing-balance', 'old-balance']} />;
  if (safe.amountCents === null) {
    return (
      <section className="card plan-hero" aria-labelledby="plan-safe-heading">
        <h2 id="plan-safe-heading">Safe to spend</h2>
        <p>
          {plan.period !== null && safe.checkingShared
            ? 'This shows up once the bank sends a balance for the shared checking account.'
            : 'This shows up once the plan knows about a paycheck and a shared checking account.'}
        </p>
        {notes}
      </section>
    );
  }

  const short = safe.shortCents > 0;
  const days = safe.through ? daysUntil(safe.through) + 1 : 0;
  /** Unticked things that can wait a payday. Taxes can't. */
  const canWaitCents = plan.payday
    .filter((i) => !i.done && (i.kind === 'extra' || (i.kind === 'fund' && plan.funds.find((f) => `fund:${f.id}` === i.key)?.kind !== 'tax')))
    .reduce((sum, i) => sum + i.amountCents, 0);
  /** Everything between today's balance and the tightest day, so the rows below add up to the figure above. */
  const flowCents = safe.amountCents - safe.shortCents - safe.checkingCents + safe.cushionCents + safe.fundsHeldInCheckingCents + safe.newCardPurchasesCents;
  const rows: Array<[string, number]> = [
    ['In shared checking now', safe.checkingCents],
    [`Money in and out${safe.tightestDay ? ` through ${dayText(safe.tightestDay)}` : ''}`, flowCents],
    ['New card purchases to pay back', minus(safe.newCardPurchasesCents)],
    ['Money in funds that savings does not cover', minus(safe.fundsHeldInCheckingCents)],
    ['Cushion you keep back', minus(safe.cushionCents)],
  ];

  return (
    <section className="card plan-hero" aria-labelledby="plan-safe-heading">
      <h2 id="plan-safe-heading">Safe to spend{safe.through ? ` until ${dayText(safe.through)}` : ''}</h2>
      <p className="plan-hero-figure">{formatCents(safe.amountCents)}</p>
      {short ? (
        <p className="notice notice-warn" role="status">
          The plan is {formatCents(safe.shortCents)} short of what is coming up.
          {safe.tightestDay && ` The tightest day is ${weekdayText(safe.tightestDay)}.`}
          {canWaitCents > 0 && ` Set-asides other than taxes, and extra debt payments, can wait. That is ${formatCents(canWaitCents)} this payday.`}
        </p>
      ) : (
        <p className="muted">
          For groceries, gas, eating out and anything else, on cards or in cash.
          {days > 1 && safe.amountCents > 0 && ` That is about ${wholeDollars(Math.floor(safe.amountCents / days / 100) * 100)} a day.`}
        </p>
      )}
      {notes}
      <details className="plan-details">
        <summary>How this is worked out</summary>
        <dl className="plan-figures">
          {rows.filter(([, cents], i) => i < 2 || cents !== 0).map(([label, cents]) => (
            <div key={label}><dt>{label}</dt><dd>{formatCents(cents)}</dd></div>
          ))}
          <div className="is-total"><dt>{short ? 'Short by' : 'Safe to spend'}</dt><dd>{formatCents(short ? safe.shortCents : safe.amountCents)}</dd></div>
        </dl>
        <p className="muted small">Money in and out is paychecks, bills, debt payments, set-asides and, after the next payday, everyday spending. The plan looks about five weeks ahead and uses the day shared checking would be lowest.</p>
      </details>
    </section>
  );
}
