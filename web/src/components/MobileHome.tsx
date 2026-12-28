import { useEffect, useState } from 'react';
import { localIsoDay } from '../../../src/domain/spending';
import { type Api, UnauthorizedError } from '../api';
import { CanIBuy } from './CanIBuy';
import { PageSkeleton } from './chrome';
import { formatPlanMonth, missingNote } from './DebtPayoffPage';
import { PlanPage } from './plan/PlanPage';
import { usePlan } from './plan/usePlan';
import { useLocalDay } from './useLocalDay';
import { formatCents } from '../format';
import type { PayoffPlanView, Scope, SessionUser, SpendingSummaryResponse } from '../types';

interface MobileHomeProps {
  api: Api;
  user: SessionUser;
  onLogout: () => void;
  onUnauthorized: () => void;
}

type View = 'plan' | 'home';
const VIEWS: ReadonlyArray<readonly [View, string]> = [['plan', 'Our plan'], ['home', 'Home']];

/** The phone app: the household plan and the personal home, opening on the plan for people who are in one. */
export function MobileHome({ api, user, onLogout, onUnauthorized }: MobileHomeProps) {
  const plan = usePlan(api, onUnauthorized);
  const [picked, setPicked] = useState<View | null>(null);
  const view = picked ?? (plan.openedActive === null ? null : plan.openedActive ? 'plan' : 'home');

  function pick(next: View) {
    if (next === view) return;
    setPicked(next);
    if (next === 'plan') void plan.refresh();
    document.documentElement.scrollTop = 0;
  }

  return (
    <div className="mobile-home">
      <header className="mobile-home-header">
        <div className="mobile-user">
          <span className="avatar" aria-hidden="true">{user.displayName.slice(0, 1).toUpperCase()}</span>
          <div>
            <h1>{VIEWS.find(([id]) => id === view)?.[1] ?? 'Household finances'}</h1>
            <p className="muted small">Signed in as {user.displayName}</p>
          </div>
        </div>
        <button type="button" onClick={onLogout}>Log out</button>
      </header>
      <main className="mobile-home-content">
        <div className="mobile-scope segmented" role="tablist" aria-label="Pages">
          {VIEWS.map(([id, label]) => (
            <button key={id} type="button" role="tab" className={view === id ? 'is-selected' : ''} aria-selected={view === id} onClick={() => pick(id)}>{label}</button>
          ))}
        </div>
        {view === null && <PageSkeleton />}
        {view === 'plan' && <PlanPage api={api} meId={user.id} plan={plan} onUnauthorized={onUnauthorized} />}
        {view === 'home' && <Progress api={api} user={user} onUnauthorized={onUnauthorized} />}
      </main>
    </div>
  );
}

/** Budget and debt progress. The server applies the scope and sharing rules before either response reaches this view. */
function Progress({ api, user, onUnauthorized }: Omit<MobileHomeProps, 'onLogout'>) {
  const [scope, setScope] = useState<Scope>('personal');
  const [spending, setSpending] = useState<SpendingSummaryResponse | null>(null);
  const [payoff, setPayoff] = useState<PayoffPlanView | null>(null);
  const [spendingError, setSpendingError] = useState<string | null>(null);
  const [payoffError, setPayoffError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const error = spendingError ?? payoffError;
  const reload = () => setRefresh((n) => n + 1);
  // A new day reloads below. Coming back on the same day only retries a failed load.
  const [today, recordDay] = useLocalDay(() => {
    if (error) reload();
  });

  useEffect(() => {
    setSpending(null);
    setPayoff(null);
    setSpendingError(null);
    setPayoffError(null);
  }, [scope]);

  useEffect(() => {
    let current = true;
    async function load<T>(request: Promise<T>, setResult: (data: T) => void, setError: (error: string | null) => void) {
      try {
        const result = await request;
        if (!current) return;
        setResult(result);
        setError(null);
      } catch (err) {
        if (!current) return;
        if (err instanceof UnauthorizedError) onUnauthorized();
        else setError(err instanceof Error ? err.message : 'Could not load your progress.');
      }
    }

    void load(api.getSpendingSummary(scope, localIsoDay()), setSpending, setSpendingError);
    void load(api.getPayoffPlan(scope), setPayoff, setPayoffError);
    return () => { current = false; };
  }, [api, scope, refresh, today, onUnauthorized]);

  // A purchase can finish before the midnight check runs; the new day then reloads on its own.
  const logged = () => {
    if (!recordDay(localIsoDay())) reload();
  };

  return (
    <>
      <div className="mobile-scope segmented" role="group" aria-label="Progress view">
        <button type="button" className={scope === 'personal' ? 'is-selected' : ''} aria-pressed={scope === 'personal'} onClick={() => setScope('personal')}>Personal</button>
        <button type="button" className={scope === 'household' ? 'is-selected' : ''} aria-pressed={scope === 'household'} onClick={() => setScope('household')}>Household</button>
      </div>
      {error && <p className="notice notice-bad" role="alert">{error}</p>}
      {!spending && !payoff && !error && <div className="loading-screen" role="status"><span className="spinner" aria-hidden="true" /><p className="muted">Loading progress…</p></div>}
      {spending && <>
        <CanIBuy api={api} scope={scope} day={today} targets={spending.targets.filter((t) => t.userId === user.id)} onLogged={logged} onUnauthorized={onUnauthorized} />
        <section aria-labelledby="mobile-budget-heading">
          <div className="mobile-section-heading">
            <h2 id="mobile-budget-heading">Budget progress</h2>
            <span className="muted small">Weekly and monthly</span>
          </div>
          {spending.targets.length === 0 ? <p className="card muted">No category targets yet.</p> : (
            <ul className="mobile-progress-list">
              {spending.targets.map((target) => (
                <li className="card mobile-progress-card" key={target.id}>
                  <div className="mobile-progress-title"><h3>{target.name}</h3><span className="pill">{target.cadence === 'weekly' ? 'Weekly' : 'Monthly'}</span></div>
                  {scope === 'household' && <p className="muted small">{target.ownerDisplayName}</p>}
                  <progress className={target.overCents > 0 ? 'is-over' : undefined} value={Math.min(target.spentCents, target.amountCents)} max={Math.max(1, target.amountCents)} aria-label={`${target.name} spent`}/>
                  <div className="mobile-progress-values"><span>Spent {formatCents(target.spentCents)}</span><strong>Remaining {formatCents(target.remainingCents)}</strong></div>
                  <p className="muted small">Target {formatCents(target.amountCents)}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </>}
      {payoff && (
        <section aria-labelledby="mobile-debt-heading">
          <div className="mobile-section-heading"><h2 id="mobile-debt-heading">Debt payoff progress</h2></div>
          <p className="card mobile-debt-total">Total owed <strong>{formatCents(payoff.totalOwedCents)}{missingNote(payoff)}</strong></p>
          {payoff.debts.length === 0 ? <p className="card muted">No debts to pay off.</p> : (
            <ul className="mobile-progress-list">
              {payoff.debts.map((debt) => (
                <li className="card mobile-progress-card" key={debt.accountId}>
                  <div className="mobile-progress-title"><h3>{debt.name}</h3><strong>{formatCents(debt.balanceOwedCents)}</strong></div>
                  {scope === 'household' && <p className="muted small">{debt.ownerDisplayName}</p>}
                  <progress value={Math.min(debt.paidThisCycleCents, Math.max(1, debt.recommendedPaymentCents))} max={Math.max(1, debt.recommendedPaymentCents)} aria-label={`${debt.name} paid this cycle`}/>
                  <div className="mobile-progress-values"><span>Paid this cycle {formatCents(debt.paidThisCycleCents)}</span><strong>Plan {formatCents(debt.recommendedPaymentCents)}</strong></div>
                  <p className="muted small">{debt.payoffMonth ? `Estimated payoff ${formatPlanMonth(debt.payoffMonth)}` : 'Payoff date unavailable'}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </>
  );
}
