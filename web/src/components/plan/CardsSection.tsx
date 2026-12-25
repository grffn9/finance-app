import { formatCents } from '../../format';
import type { CardWatch, HouseholdPlanView } from '../../types';
import { PlanSection } from './parts';
import { dayText } from './text';

/** Changes this small are day-to-day noise, the same margin the server warns above. */
const STEADY_CENTS = 2500;

function changeText(changeCents: number | null): { text: string; tone: string } {
  if (changeCents === null) return { text: 'No starting balance yet', tone: '' };
  if (changeCents < 0) return { text: `Down ${formatCents(-changeCents)}`, tone: ' pill-ok' };
  if (changeCents === 0) return { text: 'No change', tone: '' };
  return { text: `Up ${formatCents(changeCents)}`, tone: changeCents > STEADY_CENTS ? ' pill-warn' : '' };
}

export function CardsSection({ plan }: { plan: HouseholdPlanView }) {
  const known = plan.cards.filter((c): c is CardWatch & { changeCents: number } => c.changeCents !== null);
  const total = known.reduce((sum, c) => sum + c.changeCents, 0);
  return (
    <PlanSection
      title="Cards"
      note={`Change since the plan started on ${dayText(plan.startDate)}.${total < 0 ? ` Together they are down ${formatCents(-total)}.` : ''}`}
    >
      {plan.cards.length === 0 ? (
        <p className="card muted plan-empty">Shared credit cards show up here.</p>
      ) : (
        <ul className="card plan-list">
          {plan.cards.map((card) => {
            const change = changeText(card.changeCents);
            return (
              <li key={card.accountId} className="plan-row">
                <span className="plan-row-main">
                  <span className="plan-row-name">{card.name}</span>
                  <span className="muted small">
                    {card.ownerDisplayName}
                    {card.newPurchasesCents > 0 && ` · ${formatCents(card.newPurchasesCents)} of purchases this pay period`}
                  </span>
                </span>
                <span className="plan-row-end">
                  <span className="plan-amount">{formatCents(card.balanceCents)}</span>
                  <span className={`pill${change.tone}`}>{change.text}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </PlanSection>
  );
}
