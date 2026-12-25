import { formatCents } from '../../format';
import type { HouseholdPlanView, PaydayItem, PaydayItemKind } from '../../types';
import { PlanSection } from './parts';
import { dayText } from './text';
import type { PlanController } from './usePlan';

const KIND_TEXT: Record<PaydayItemKind, string> = {
  bill: 'Bill', debt: 'Debt payment', cards: 'Since the last payday', fund: 'Set aside', extra: 'Extra toward debt',
};

/** What to pay this pay period. Bank data ticks what it has seen paid; people tick the rest. */
export function PaydayList({ plan, controller }: { plan: HouseholdPlanView; controller: PlanController }) {
  const { period, payday, members } = plan;
  if (!period) {
    return (
      <PlanSection title="This payday">
        <p className="card muted plan-empty">Add a paycheck and this becomes a short list of what to pay from it.</p>
      </PlanSection>
    );
  }
  const left = payday.filter((item) => !item.done);
  const leftCents = left.reduce((sum, item) => sum + item.amountCents, 0);
  /** Unticked first, both parts in the plan's own order. */
  const ordered = [...left, ...payday.filter((item) => item.done)];

  const detail = (item: PaydayItem) => {
    if (item.paidByBank) return 'Paid, seen in your bank';
    if (item.done) {
      const who = members.find((m) => m.userId === item.doneBy)?.displayName ?? item.doneBy;
      return who ? `Ticked by ${who}` : 'Ticked';
    }
    if (!item.dueDate) return KIND_TEXT[item.kind];
    return `${KIND_TEXT[item.kind]} · ${item.dueDate < plan.asOf ? 'was due' : 'due'} ${dayText(item.dueDate)}`;
  };

  return (
    <PlanSection title="This payday" note={`${dayText(period.start)} to ${dayText(period.end)}. The next paycheck is ${dayText(period.nextPayday)}.`}>
      {controller.tickError && <p className="notice notice-bad" role="alert">{controller.tickError}</p>}
      {payday.length === 0 ? (
        <p className="card muted plan-empty">Nothing to pay before the next paycheck.</p>
      ) : (
        <>
          <div className="plan-progress">
            <p role="status">
              {left.length === 0 ? 'All done for this payday.' : `${payday.length - left.length} of ${payday.length} done, ${formatCents(leftCents)} to go`}
            </p>
            <progress value={payday.length - left.length} max={payday.length} aria-label="Payday list done" />
          </div>
          <ul className="card plan-list">
            {ordered.map((item) => (
              <li key={item.key}>
                <label className={`plan-tick${item.done ? ' is-done' : ''}`}>
                  <input
                    type="checkbox" aria-label={item.label} checked={item.done} disabled={item.paidByBank}
                    onChange={(e) => controller.tick(period.start, item, e.target.checked)}
                  />
                  <span className="plan-row-main">
                    <span className="plan-row-name">{item.label}</span>
                    <span className={`small ${!item.done && item.dueDate !== null && item.dueDate < plan.asOf ? 'text-warn' : 'muted'}`}>{detail(item)}</span>
                  </span>
                  <span className="plan-amount">{formatCents(item.amountCents)}</span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
    </PlanSection>
  );
}
