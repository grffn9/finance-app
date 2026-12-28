import { type FormEvent, useEffect, useId, useState } from 'react';
import type { Api } from '../api';
import type { PayoffPlans } from '../payoffPlans';
import { gapsText } from '../balances';
import { DASH, formatApr, formatCents } from '../format';
import type { PayoffPlanDebt, PayoffPlanView, PayoffStrategyComparison, ProfileData, Scope, SessionUser } from '../types';
import { DebtPaymentStatus } from './DebtPaymentStatus';
import { centsToInput, parseDollarsInput } from './profileForm';
import { PageHeader } from './chrome';
import { SharedBy, ShareToggle } from './ShareToggle';

interface DebtPayoffPageProps {
  api: Api;
  me: SessionUser;
  /** The member's plans, kept current by the dashboard (usePayoffPlans). */
  plans: PayoffPlans;
  /** Why each view's newest load failed; its last good plan stays in `plans`. */
  errors: Record<Scope, unknown>;
  refresh: (scopes?: readonly Scope[]) => Promise<void>;
  /** Re-reads the plan when the profile (income, tax location) changes. */
  profileData: ProfileData | null;
  refreshKey?: number;
  /** After a debt is shared or unshared, which Accounts shows too. */
  onDebtsChanged: () => void;
  onError: (err: unknown) => void;
}

/** How often an open page re-reads the plan, so background syncs show up without a reload. */
const POLL_MS = 60_000;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Says how many debts the plan's total counts as $0 because their bank never sent a balance. */
export function missingNote(plan: PayoffPlanView) {
  const text = gapsText({ missing: plan.debts.filter((d) => d.balanceOwedCents === null).length, old: 0 });
  return text && <span className="muted small"> {text}</span>;
}

/** "2027-04" → "Apr 2027". */
export function formatPlanMonth(month: string | null): string {
  if (month === null) return 'Not at this rate';
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

const monthsText = (n: number | null) => (n === null ? 'Not paid off within 50 years at this rate' : n === 0 ? 'Debt-free now' : `Debt-free in ${n} month${n === 1 ? '' : 's'}`);

/**
 * Debt Payoff: compares the payoff strategies, lets the member activate one, shows the extra money
 * for debt each month (derived from their profile, or their override) and what to pay on each debt
 * this month. The server rebuilds the plan from current balances on every read, so this page only
 * has to read it again: on open, after a change, when the window regains focus, and every minute.
 */
export function DebtPayoffPage({ api, me, plans, errors, refresh, profileData, refreshKey = 0, onDebtsChanged, onError }: DebtPayoffPageProps) {
  const [scope, setScope] = useState<Scope>('personal');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void refresh([scope]);
  }, [refresh, scope, profileData, refreshKey]);

  // Balances change on their own (scheduled syncs, webhooks, edits on another device).
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === 'visible') void refresh([scope]);
    };
    const timer = setInterval(again, POLL_MS);
    window.addEventListener('focus', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [refresh, scope]);

  /** Runs a change (the API refreshes the plans before it resolves). Reports whether it worked. */
  const change = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    try {
      await fn();
      return true;
    } catch (err) {
      onError(err);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const plan = plans[scope];
  const loadError = errors[scope] ? message(errors[scope]) : null;
  const current = plan !== null && plan.scope === scope ? plan : null;

  return (
    <div className="payoff-page">
      <PageHeader
        title="Debt Payoff"
        id="payoff-heading"
        description={
          scope === 'personal'
            ? 'Your debts. They are private to you until you share them with the household.'
            : 'Household: your debts plus what other members have shared. Totals count only these.'
        }
      >
        <div className="tabs" role="tablist" aria-label="Debt Payoff view">
          {(['personal', 'household'] as const).map((s) => (
            <button key={s} type="button" role="tab" className="tab" aria-selected={scope === s} onClick={() => setScope(s)}>
              {s === 'personal' ? 'Personal' : 'Household'}
            </button>
          ))}
        </div>
      </PageHeader>
      <section>
        {loadError !== null && (
          <div className="notice notice-bad" role="alert">
            <p style={{ margin: 0 }}>
              {current ? "Couldn't refresh your payment plan, so these figures may be out of date: " : "Couldn't load your payment plan: "}
              {loadError}
            </p>
            <button type="button" className="compact" disabled={busy} onClick={() => void change(() => refresh([scope]))}>
              Retry
            </button>
          </div>
        )}
        {current === null ? (
          loadError === null && <p className="card empty muted small">Loading your payment plan…</p>
        ) : (
          <dl className="payoff-headline">
            <div>
              <dt className="muted small">Total owed</dt>
              <dd>
                {formatCents(current.totalOwedCents)}
                {missingNote(current)}
              </dd>
            </div>
            <div>
              <dt className="muted small">Paid toward debt each month</dt>
              <dd>{formatCents(current.monthlyBudgetCents)}</dd>
            </div>
            <div>
              <dt className="muted small">Active strategy</dt>
              <dd>{current.strategies.find((s) => s.isActive)?.label}{current.strategyChosen ? '' : ' (default)'}</dd>
            </div>
          </dl>
        )}
      </section>

      {current && (
        <>
          <ExtraSection plan={current} busy={busy} onSave={(cents) => change(() => api.setExtraOverride(cents))} />
          <StrategySection plan={current} busy={busy} onActivate={(id) => void change(() => api.activatePayoffStrategy(id))} />
          <PlanTable
            plan={current}
            meId={me.id}
            onShare={(d, isShared) =>
              change(async () => {
                await api.setAccountSharing(d.accountId, isShared);
                onDebtsChanged();
              })
            }
          />
        </>
      )}
    </div>
  );
}

function ExtraSection({ plan, busy, onSave }: { plan: PayoffPlanView; busy: boolean; onSave: (cents: number | null) => Promise<boolean> }) {
  const { extra } = plan;
  const inputId = useId();
  const hintId = useId();
  const [text, setText] = useState(() => centsToInput(extra.overrideCents));
  const [formError, setFormError] = useState<string | null>(null);

  // Follow the saved override (after a save, a clear, or a change on another device).
  useEffect(() => {
    setText(centsToInput(extra.overrideCents));
  }, [extra.overrideCents]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = parseDollarsInput(text);
    if (parsed.error) return setFormError(parsed.error);
    setFormError(null);
    await onSave(parsed.value);
  }

  const income = extra.estimatedMonthlyTakeHomeCents;
  return (
    <section className="card payoff-extra" aria-labelledby="payoff-money-heading">
      <h3 id="payoff-money-heading">Money for debt each month</h3>
      <dl className="debt-stats">
        <div className="payoff-extra-figure">
          <dt className="muted small">Extra each month</dt>
          <dd>
            {formatCents(extra.effectiveCents)}
            {extra.overrideCents !== null && <span className="pill payoff-override-pill">Override</span>}
          </dd>
        </div>
        <div>
          <dt className="muted small">From your profile</dt>
          <dd>{extra.derivedCents === null ? 'Add income in Profile' : formatCents(extra.derivedCents)}</dd>
        </div>
        {plan.rolledOverMinimumsCents > 0 && (
          <div>
            <dt className="muted small">Minimums freed by paid-off debts</dt>
            <dd>{formatCents(plan.rolledOverMinimumsCents)}</dd>
          </div>
        )}
      </dl>
      {income === null ? (
        <p className="muted small">Add your paychecks in Our plan, or set your monthly income in Profile, and this is worked out for you: income minus category targets minus minimum payments.</p>
      ) : (
        <dl className="debt-stats payoff-breakdown">
          <div>
            <dt className="muted small">Monthly income after tax</dt>
            <dd>{formatCents(income)}</dd>
          </div>
          <div>
            <dt className="muted small">Category targets (monthly)</dt>
            <dd>−{formatCents(extra.activeTargetsMonthlyCents)}</dd>
          </div>
          <div>
            <dt className="muted small">Your minimum payments</dt>
            <dd>−{formatCents(extra.minimumDebtPaymentsCents)}</dd>
          </div>
          {extra.overCommittedCents > 0 && (
            <div>
              <dt className="muted small">Short each month</dt>
              <dd className="text-bad">{formatCents(extra.overCommittedCents)}</dd>
            </div>
          )}
        </dl>
      )}
      <form className="payoff-override" onSubmit={(e) => void submit(e)} noValidate>
        <div className="field">
          <label htmlFor={inputId}>Override extra amount ($)</label>
          <input
            id={inputId}
            inputMode="decimal"
            value={text}
            aria-describedby={hintId}
            aria-invalid={formError ? true : undefined}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Save
          </button>
          {extra.overrideCents !== null && (
            <button type="button" disabled={busy} onClick={() => void onSave(null)}>
              Clear override
            </button>
          )}
        </div>
        <p id={hintId} className="muted small">
          {formError ?? 'Leave it blank to use the amount worked out for you. It updates as your income, targets and minimums change.'}
        </p>
      </form>
    </section>
  );
}

function StrategySection({ plan, busy, onActivate }: { plan: PayoffPlanView; busy: boolean; onActivate: (id: string) => void }) {
  return (
    <section className="group" aria-labelledby="payoff-strategies-heading">
      <h3 id="payoff-strategies-heading">Compare strategies</h3>
      <p className="muted small">
        {plan.activeStrategyId === 'minimums-only'
          ? `Minimums only pays just the minimums, ${formatCents(plan.monthlyBudgetCents)} a month in total. When a debt is paid off, its payment stops. The others also pay the extra, and move a paid-off debt’s money on to the next.`
          : `Each one pays every minimum first. Avalanche and Snowball use ${formatCents(plan.monthlyBudgetCents)} a month in total, and when a debt is paid off, its money moves on to the next. Minimums only stops at the minimums.`}
      </p>
      <ul className="payoff-strategies">
        {plan.strategies.map((s) => (
          <StrategyCard key={s.id} strategy={s} chosen={plan.strategyChosen} busy={busy} onActivate={onActivate} />
        ))}
      </ul>
    </section>
  );
}

function StrategyCard({ strategy: s, chosen, busy, onActivate }: { strategy: PayoffStrategyComparison; chosen: boolean; busy: boolean; onActivate: (id: string) => void }) {
  const inUse = s.isActive && chosen;
  return (
    <li className={`card payoff-strategy${s.isActive ? ' is-active' : ''}`} aria-label={s.label}>
      <div className="section-title-row">
        <h4>{s.label}</h4>
        {inUse ? (
          <span className="pill">Active</span>
        ) : (
          <button type="button" className={s.isActive ? 'primary compact' : 'compact'} disabled={busy} onClick={() => onActivate(s.id)}>
            Activate
          </button>
        )}
      </div>
      <p className="muted small">{s.description}</p>
      {s.isActive && !chosen && <p className="muted small">Used until you activate a strategy.</p>}
      <dl className="debt-stats">
        <div>
          <dt className="muted small">{monthsText(s.monthsToDebtFree)}</dt>
          <dd>{s.monthsToDebtFree === 0 ? '—' : formatPlanMonth(s.debtFreeMonth)}</dd>
        </div>
        <div>
          <dt className="muted small">Total interest</dt>
          <dd>{s.totalInterestCents === null ? '—' : formatCents(s.totalInterestCents)}</dd>
        </div>
      </dl>
    </li>
  );
}

function PlanTable({ plan, meId, onShare }: { plan: PayoffPlanView; meId: string; onShare: (d: PayoffPlanDebt, isShared: boolean) => Promise<unknown> }) {
  const active = plan.strategies.find((s) => s.isActive);
  const rollovers = plan.debts.filter((d) => d.paidOff && d.minimumRollsTo !== null && (d.minimumPaymentCents ?? 0) > 0);
  return (
    <section className="card" aria-labelledby="payoff-plan-heading">
      <h3 id="payoff-plan-heading">This month’s payments</h3>
      <p className="muted small">
        {active?.label}: what to pay on each debt this month, from today’s balances. It changes by itself when a balance does.
      </p>
      {plan.debts.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          {plan.scope === 'personal' ? 'No debts yet. Add one on Accounts, or connect a bank.' : 'No debts in the household view yet.'}
        </p>
      ) : (
        <div className="table-wrap">
          <table className="payoff-table">
            <thead>
              <tr>
                {['Debt', 'Balance', 'APR', 'Minimum', 'Recommended', 'Above minimum', 'Paid off', 'Sharing'].map((h) => (
                  <th key={h} scope="col" className={['Balance', 'APR', 'Minimum', 'Recommended', 'Above minimum'].includes(h) ? 'num' : undefined}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {plan.debts.map((d) => (
                <tr key={d.accountId}>
                  <th scope="row">
                    {d.name}
                    {d.missing.includes('apr') && <span className="pill">No APR</span>}
                    {d.missing.includes('minimumPayment') && <span className="pill">No minimum</span>}
                    <DebtPaymentStatus debt={d} />
                  </th>
                  <td className="num">
                    <span className="sr-only">Balance </span>
                    {formatCents(d.balanceOwedCents)}
                  </td>
                  <td className="num">{formatApr(d.aprBps)}</td>
                  <td className="num">{formatCents(d.minimumPaymentCents)}</td>
                  <td className="num">
                    <span className="sr-only">Recommended payment </span>
                    <strong>{formatCents(d.recommendedPaymentCents)}</strong>
                  </td>
                  <td className="num">{formatCents(d.aboveMinimumCents)}</td>
                  <td>{d.balanceOwedCents === null ? DASH : d.balanceOwedCents === 0 ? 'Paid off' : formatPlanMonth(d.payoffMonth)}</td>
                  <td>
                    {d.userId === meId ? (
                      <ShareToggle name={d.name} shared={d.isShared} inherited={d.connectionShared} onChange={(next) => onShare(d, next)} />
                    ) : (
                      <SharedBy name={d.ownerDisplayName} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                <td className="num">{formatCents(plan.totalOwedCents)}</td>
                <td />
                <td />
                <td className="num">
                  <strong>{formatCents(plan.totalRecommendedCents)}</strong>
                </td>
                <td colSpan={3} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {/* Paragraphs, not list items: each names two debts, and must never read as either debt's row. */}
      {rollovers.map((d) => (
        <p key={d.accountId} className="notice small payoff-rollover" role="status">
          {d.name} is paid off. Its {formatCents(d.minimumPaymentCents)} minimum now goes to {d.minimumRollsTo!.name}.
        </p>
      ))}
    </section>
  );
}
