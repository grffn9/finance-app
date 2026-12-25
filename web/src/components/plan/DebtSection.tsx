import { formatCents } from '../../format';
import type { HouseholdPlanView } from '../../types';
import { Notes, PlanSection } from './parts';
import { monthText } from './text';

export function DebtSection({ plan }: { plan: HouseholdPlanView }) {
  const { debt } = plan;
  return (
    <PlanSection title="Debt">
      <dl className="card plan-figures">
        <div><dt>Total owed</dt><dd>{formatCents(debt.totalOwedCents)}</dd></div>
        <div>
          <dt>Debt-free</dt>
          <dd>{debt.totalOwedCents === 0 ? 'Now' : debt.debtFreeMonth ? monthText(debt.debtFreeMonth) : 'No date yet'}</dd>
        </div>
        {debt.totalInterestCents !== null && debt.totalOwedCents > 0 && <div><dt>Interest until then</dt><dd>{formatCents(debt.totalInterestCents)}</dd></div>}
        {debt.target && <div><dt>Extra money goes to</dt><dd>{debt.target.name}</dd></div>}
        {debt.cosignedCents > 0 && (
          <div>
            <dt>Cosigned, paid by someone else<span className="muted small">Not part of the total</span></dt>
            <dd>{formatCents(debt.cosignedCents)}</dd>
          </div>
        )}
      </dl>
      {debt.totalOwedCents > 0 && !debt.debtFreeMonth && (
        <p className="muted small plan-under-list">A date needs an APR and a minimum payment on each debt, and payments that stay ahead of the interest.</p>
      )}
      <Notes warnings={plan.warnings} kinds={['missing-terms']} />
    </PlanSection>
  );
}
