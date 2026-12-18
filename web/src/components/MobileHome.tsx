import { useEffect, useState } from 'react';
import { type Api, UnauthorizedError } from '../api';
import { formatCents } from '../format';
import type { PayoffPlanView, Scope, SessionUser, SpendingSummaryResponse } from '../types';

type HomeData = { spending: SpendingSummaryResponse; payoff: PayoffPlanView };

/** The server applies the scope and sharing rules before either response reaches this view. */
export function MobileHome({ api, user, onLogout, onUnauthorized }: {
  api: Api;
  user: SessionUser;
  onLogout: () => void;
  onUnauthorized: () => void;
}) {
  const [scope, setScope] = useState<Scope>('personal');
  const [data, setData] = useState<HomeData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setData(null);
    setError(null);
    Promise.all([api.getSpendingSummary(scope), api.getPayoffPlan(scope)])
      .then(([spending, payoff]) => {
        if (current) setData({ spending, payoff });
      })
      .catch((err: unknown) => {
        if (!current) return;
        if (err instanceof UnauthorizedError) onUnauthorized();
        else setError(err instanceof Error ? err.message : 'Could not load your progress.');
      });
    return () => { current = false; };
  }, [api, scope, onUnauthorized]);

  return (
    <div className="mobile-home">
      <header className="mobile-home-header">
        <div>
          <p className="muted small">Signed in as {user.displayName}</p>
          <h1>Home</h1>
        </div>
        <button type="button" onClick={onLogout}>Log out</button>
      </header>
      <main className="mobile-home-content">
        <div className="mobile-scope" role="group" aria-label="Progress view">
          <button type="button" className={scope === 'personal' ? 'primary' : ''} aria-pressed={scope === 'personal'} onClick={() => setScope('personal')}>Personal</button>
          <button type="button" className={scope === 'household' ? 'primary' : ''} aria-pressed={scope === 'household'} onClick={() => setScope('household')}>Household</button>
        </div>
        {error && <p className="notice notice-bad" role="alert">{error}</p>}
        {!data && !error && <p className="muted">Loading progress…</p>}
        {data && <>
          <section aria-labelledby="mobile-budget-heading">
            <div className="mobile-section-heading">
              <h2 id="mobile-budget-heading">Budget progress</h2>
              <span className="muted small">Weekly and monthly</span>
            </div>
            {data.spending.targets.length === 0 ? <p className="card muted">No category targets yet.</p> : (
              <ul className="mobile-progress-list">
                {data.spending.targets.map((target) => (
                  <li className="card mobile-progress-card" key={target.id}>
                    <div className="mobile-progress-title"><h3>{target.name}</h3><span className="pill">{target.cadence}</span></div>
                    {scope === 'household' && <p className="muted small">{target.ownerDisplayName}</p>}
                    <progress value={Math.min(target.spentCents, target.amountCents)} max={Math.max(1, target.amountCents)} aria-label={`${target.name} spent`}/>
                    <div className="mobile-progress-values"><span>Spent {formatCents(target.spentCents)}</span><strong>Remaining {formatCents(target.remainingCents)}</strong></div>
                    <p className="muted small">Target {formatCents(target.amountCents)}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-labelledby="mobile-debt-heading">
            <div className="mobile-section-heading"><h2 id="mobile-debt-heading">Debt payoff progress</h2></div>
            <p className="card mobile-debt-total">Total owed <strong>{formatCents(data.payoff.totalOwedCents)}</strong></p>
            {data.payoff.debts.length === 0 ? <p className="card muted">No debts to pay off.</p> : (
              <ul className="mobile-progress-list">
                {data.payoff.debts.map((debt) => (
                  <li className="card mobile-progress-card" key={debt.accountId}>
                    <div className="mobile-progress-title"><h3>{debt.name}</h3><strong>{formatCents(debt.balanceOwedCents)}</strong></div>
                    {scope === 'household' && <p className="muted small">{debt.ownerDisplayName}</p>}
                    <progress value={Math.min(debt.paidThisCycleCents, Math.max(1, debt.recommendedPaymentCents))} max={Math.max(1, debt.recommendedPaymentCents)} aria-label={`${debt.name} paid this cycle`}/>
                    <div className="mobile-progress-values"><span>Paid this cycle {formatCents(debt.paidThisCycleCents)}</span><strong>Plan {formatCents(debt.recommendedPaymentCents)}</strong></div>
                    <p className="muted small">{debt.payoffMonth ? `Estimated payoff ${debt.payoffMonth}` : 'Payoff date unavailable'}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>}
      </main>
    </div>
  );
}
