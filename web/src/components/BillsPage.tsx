import { useCallback, useEffect, useRef, useState } from 'react';
import { dueDatesWithin } from '../../../src/domain/recurring';
import { localIsoDay } from '../../../src/domain/spending';
import type { Api } from '../api';
import { formatCents } from '../format';
import type { RecurringBill, RecurringSuggestion, Scope, SessionUser } from '../types';
import { BillDialog, CADENCE_LABELS, formatDay } from './BillDialog';
import { PageHeader } from './chrome';
import { SharedBy, ShareToggle } from './ShareToggle';

interface BillsPageProps {
  api: Api;
  me: SessionUser;
  refreshKey?: number;
  onError: (err: unknown) => void;
}

interface Loaded {
  scope: Scope;
  day: string;
  /** Tracked bills, soonest due first, then the member's own dismissed suggestions. */
  bills: RecurringBill[];
  suggestions: RecurringSuggestion[];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The status pill of a bill: paid, upcoming, due or overdue. */
function StatusPill({ bill }: { bill: RecurringBill }) {
  const days = bill.daysUntilDue ?? 0;
  switch (bill.paymentStatus) {
    case 'paid':
      return <span className="pill pill-ok">Paid</span>;
    case 'upcoming':
      return <span className="pill">Upcoming</span>;
    case 'due':
      return <span className="pill pill-warn">{days === 0 ? 'Due today' : `Due ${plural(-days, 'day')} ago`}</span>;
    case 'overdue':
      return <span className="pill pill-bad">Overdue</span>;
    default:
      return null;
  }
}

function whenDue(bill: RecurringBill): string {
  if (bill.nextDueDate === null) return '';
  const days = bill.daysUntilDue ?? 0;
  const relative = days > 0 ? `in ${plural(days, 'day')}` : days === 0 ? 'today' : `${plural(-days, 'day')} ago`;
  return `${formatDay(bill.nextDueDate)} (${relative})`;
}

type Editing = { bill: RecurringBill | null };

/**
 * Recurring bills and subscriptions: the member's tracked bills (and what others shared, in the
 * household view) with when each is next due and whether it is paid, the probable bills the server's
 * matching rules found in their payments to confirm or dismiss, and "Add bill" to track a payee.
 */
export function BillsPage({ api, me, refreshKey = 0, onError }: BillsPageProps) {
  const [scope, setScope] = useState<Scope>('household');
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [showDismissed, setShowDismissed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  /** Bumped by every load; a response that isn't from the newest load is dropped. */
  const latestLoad = useRef(0);

  const load = useCallback(async () => {
    const seq = ++latestLoad.current;
    const day = localIsoDay();
    setLoadError(null);
    try {
      const [bills, suggestions] = await Promise.all([api.getRecurringBills(scope, day, true), api.getRecurringSuggestions(day)]);
      if (seq === latestLoad.current) setLoaded({ scope, day, bills, suggestions });
    } catch (err) {
      if (seq !== latestLoad.current) return;
      setLoaded(null);
      setLoadError(message(err));
      onError(err);
    }
  }, [api, scope, onError]);

  // A change can finish after a view switch. Reload the view now on screen.
  const loadCurrent = useRef(load);
  useEffect(() => {
    loadCurrent.current = load;
  }, [load]);
  const reload = useCallback(() => loadCurrent.current(), []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // Drop any response still in flight when the page goes away.
  useEffect(() => () => void (latestLoad.current += 1), []);

  /** Runs a change, then reloads what is on screen; failures go to `onError`. */
  const change = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
      await reload();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(null);
    }
  };

  const current = loaded?.scope === scope ? loaded : null;
  const day = current?.day ?? localIsoDay();
  async function dismiss(suggestion: RecurringSuggestion) {
    const bill = await api.dismissRecurringSuggestion(suggestion.key, day);
    setLoaded((previous) => previous && ({
      ...previous,
      bills: [...previous.bills.filter((b) => b.id !== bill.id), bill],
      suggestions: previous.suggestions.filter((s) => s.payeeKey !== suggestion.payeeKey),
    }));
  }

  const bills = (current?.bills ?? []).filter((b) => b.status === 'active');
  const dismissed = (current?.bills ?? []).filter((b) => b.status === 'dismissed' && b.userId === me.id);
  const suggestions = current?.suggestions ?? [];
  const loading = current === null && loadError === null;
  // What each bill asks for in the next 30 days: its usual amount once per due date, so a weekly bill counts several times.
  const dueSoon = bills.map((b) => b.expectedAmountCents * dueDatesWithin(b, day, 30).length).filter((cents) => cents > 0);

  return (
    <div className="spending-page bills-page">
      {editing && (
        <BillDialog
          label={editing.bill ? 'Edit bill' : 'New bill'}
          title={editing.bill ? `Edit ${editing.bill.payee}` : 'Add bill'}
          submitLabel={editing.bill ? 'Save' : 'Save bill'}
          initial={
            editing.bill ?? { payee: '', cadence: 'monthly', expectedAmountCents: null, amountToleranceCents: null, nextDueDate: null, isShared: false }
          }
          askNextDue
          askShare={editing.bill === null}
          onCancel={() => setEditing(null)}
          onSubmit={async ({ isShared, ...values }) => {
            if (editing.bill) await api.updateRecurringBill(editing.bill.id, values);
            else await api.createRecurringBill({ ...values, isShared });
            setEditing(null);
            await reload();
          }}
        />
      )}

      <PageHeader title="Bills" description="Recurring bills and subscriptions: when each is next due, and whether this cycle’s payment has come through.">
        <div className="tabs" role="tablist" aria-label="Bills scope">
          {(['personal', 'household'] as const).map((s) => (
            <button key={s} type="button" role="tab" className="tab" aria-selected={scope === s} onClick={() => setScope(s)}>
              {s === 'personal' ? 'Personal' : 'Household'}
            </button>
          ))}
        </div>
        <button type="button" className="primary" onClick={() => setEditing({ bill: null })}>Add bill</button>
      </PageHeader>

      <section>
        {loadError !== null ? (
          <div className="notice notice-bad" role="alert">
            <p style={{ margin: 0 }}>Couldn't load your bills: {loadError}</p>
            <button type="button" className="compact" style={{ marginTop: 8 }} onClick={() => void load()}>Retry</button>
          </div>
        ) : (
          <p className="callout" role="status">
            {loading
              ? 'Loading your bills…'
              : dueSoon.length === 0
                ? 'Nothing due in the next 30 days.'
                : `Due in the next 30 days: ${formatCents(dueSoon.reduce((s, cents) => s + cents, 0))} across ${plural(dueSoon.length, 'bill')}.`}
          </p>
        )}
      </section>

      <section className="group" aria-labelledby="upcoming-bills-heading">
        <h3 id="upcoming-bills-heading">Upcoming bills</h3>
        {bills.length === 0 ? (
          <p className="card muted small empty">
            {loading ? 'Loading…' : 'No bills tracked yet. Confirm a probable bill below, use “Mark recurring” on a purchase in Spending, or “Add bill”.'}
          </p>
        ) : (
          <ul className="debts">
            {bills.map((b) => {
              const mine = b.userId === me.id;
              const titleId = `bill-${b.id}`;
              return (
                <li key={b.id} className="card debt" aria-labelledby={titleId}>
                  <header className="debt-head">
                    <p className="target-title-block">
                      <strong id={titleId} className="debt-name">{b.payee}</strong>
                      <span className="debt-meta muted small">
                        <span className="sr-only"> · </span>
                        {CADENCE_LABELS[b.cadence]} · {formatCents(b.expectedAmountCents)}
                        {b.amountToleranceCents > 0 && ` ± ${formatCents(b.amountToleranceCents)}`}
                      </span>
                    </p>
                    <span className="flags">
                      <StatusPill bill={b} />
                      {!mine && <SharedBy name={b.ownerDisplayName} />}
                      {mine && (
                        <>
                          <ShareToggle name={b.payee} shared={b.isShared} onChange={(next) => change(b.id, () => api.setRecurringBillSharing(b.id, next))} />
                          <button type="button" className="compact" onClick={() => setEditing({ bill: b })}>Edit</button>
                          <button type="button" className="compact danger" disabled={busy === b.id} onClick={() => void change(b.id, () => api.deleteRecurringBill(b.id))}>
                            Stop tracking
                          </button>
                        </>
                      )}
                    </span>
                  </header>
                  <dl className="debt-stats bill-stats">
                    <div>
                      <dt className="muted small">Next due</dt>
                      <dd>{whenDue(b)}</dd>
                    </div>
                    <div>
                      <dt className="muted small">Last payment</dt>
                      <dd>{b.lastPaidDate === null ? 'None yet' : `${formatDay(b.lastPaidDate)} · ${formatCents(b.lastPaidCents)}`}</dd>
                    </div>
                    <div>
                      <dt className="muted small">Payments matched</dt>
                      <dd>{b.occurrences}</dd>
                    </div>
                  </dl>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="card" aria-labelledby="probable-bills-heading">
        <h3 id="probable-bills-heading">Probable bills</h3>
        <p className="muted small">
          Found in your own payments by matching rules: the same merchant, amounts within a small difference, and a regular weekly, monthly or yearly gap. Confirm one to track it; a dismissed one isn’t suggested again. Only you see these.
        </p>
        {suggestions.length === 0 ? (
          <p className="muted small empty-note">{loading ? 'Looking through your payments…' : 'No probable bills right now.'}</p>
        ) : (
          <ul className="rule-list">
            {suggestions.map((s) => (
              <li key={s.key}>
                <span>
                  <strong>{s.payee}</strong>
                  <span className="muted small">
                    {' · '}
                    {CADENCE_LABELS[s.cadence]} · {formatCents(s.expectedAmountCents)} · {plural(s.occurrences, 'payment')} since {formatDay(s.firstDate)} · next due{' '}
                    {formatDay(s.nextDueDate)}
                  </span>
                </span>
                <span className="row">
                  <button type="button" className="compact primary" disabled={busy === s.key} onClick={() => void change(s.key, () => api.confirmRecurringSuggestion(s.key, day))}>
                    Confirm
                  </button>
                  <button type="button" className="compact" disabled={busy === s.key} onClick={() => void change(s.key, () => dismiss(s))}>
                    Dismiss
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
        {dismissed.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <button type="button" className="compact" aria-expanded={showDismissed} onClick={() => setShowDismissed((v) => !v)}>
              {showDismissed ? 'Hide dismissed' : `Show dismissed (${dismissed.length})`}
            </button>
            {showDismissed && (
              <ul className="rule-list" style={{ marginTop: 8 }}>
                {dismissed.map((b) => (
                  <li key={b.id}>
                    <span className="muted">
                      {b.payee} · {CADENCE_LABELS[b.cadence]} · {formatCents(b.expectedAmountCents)}
                    </span>
                    <button type="button" className="compact" disabled={busy === b.id} onClick={() => void change(b.id, () => api.deleteRecurringBill(b.id))}>
                      Suggest again
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
