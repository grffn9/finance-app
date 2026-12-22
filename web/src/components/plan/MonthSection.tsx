import { formatCents } from '../../format';
import type { HouseholdPlanView } from '../../types';
import { Notes, PlanSection } from './parts';
import { minus } from './text';

function Figures({ rows, total }: { rows: Array<[string, number]>; total: [string, number] }) {
  return (
    <dl className="plan-figures">
      {rows.map(([label, cents]) => (
        <div key={label}><dt>{label}</dt><dd>{formatCents(cents)}</dd></div>
      ))}
      <div className="is-total"><dt>{total[0]}</dt><dd>{formatCents(total[1])}</dd></div>
    </dl>
  );
}

/** The month as planned, next to what recent months were really like. */
export function MonthSection({ plan }: { plan: HouseholdPlanView }) {
  const { monthly } = plan;
  const { actual } = monthly;
  const differenceCents = actual ? actual.moneyInCents - actual.spendingCents - actual.debtPaymentsCents : 0;
  return (
    <PlanSection title="Month at a glance">
      <div className="card plan-columns">
        <div>
          <h3>The plan</h3>
          <Figures
            rows={[
              ['Paychecks', monthly.incomeCents],
              ['Debt minimums', minus(monthly.debtMinimumsCents)],
              ['Bills', minus(monthly.billsCents)],
              ['Everyday spending', minus(monthly.everydayTargetsCents)],
              ['Set aside', minus(monthly.fundsCents)],
              ['Extra toward debt', minus(monthly.extraDebtCents)],
            ]}
            total={monthly.leftCents < 0 ? ['Short each month', -monthly.leftCents] : ['Left each month', monthly.leftCents]}
          />
        </div>
        <div>
          <h3>How it has gone</h3>
          {actual ? (
            <>
              <Figures
                rows={[['Money in', actual.moneyInCents], ['Debt payments', minus(actual.debtPaymentsCents)], ['Spending, cards included', minus(actual.spendingCents)]]}
                total={differenceCents < 0 ? ['Went out beyond what came in', -differenceCents] : ['Left over', differenceCents]}
              />
              <p className="muted small">
                {actual.months === 1 ? 'From the last full month' : `A monthly average of the last ${actual.months} full months`}, from shared accounts.
                New card purchases came to {formatCents(actual.newCardPurchasesCents)} a month.
              </p>
            </>
          ) : (
            <p className="muted">This fills in after a full month of bank data.</p>
          )}
        </div>
      </div>
      <Notes warnings={plan.warnings} kinds={['income-ending']} />
    </PlanSection>
  );
}
