import { type FormEvent, type ReactNode, useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react';
import { isIsoCalendarDay, isoDayToUtcDate, localIsoDay } from '../../../src/domain/spending';
import type { Api } from '../api';
import { formatCents } from '../format';
import {
  type CategoryTargetChanges, type CategoryTargetSummary, MAX_STORED_CENTS, type ProfileData, type Scope, type SessionUser,
  type SpendingSummaryResponse, type TargetCadence, type Transaction,
} from '../types';
import { centsToInput, parseDollarsInput } from './profileForm';
import { SharedBy, ShareToggle } from './ShareToggle';

interface SpendingPageProps {
  api: Api;
  me: SessionUser;
  /** Reloads the summary when the profile (income, tax location) changes. */
  profileData: ProfileData | null;
  refreshKey?: number;
  onError: (err: unknown) => void;
}

const fmtDay = (iso: string) => isoDayToUtcDate(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const formatRange = (start: string, end: string) => `${fmtDay(start)} – ${fmtDay(end)}`;
const cadenceLabel = (c: TargetCadence) => (c === 'weekly' ? 'Weekly' : 'Monthly');
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function Stats({ rows }: { rows: ReadonlyArray<readonly [string, number]> }) {
  return (
    <dl className="debt-stats">
      {rows.map(([label, cents]) => (
        <div key={label}>
          <dt className="muted small">{label}</dt>
          <dd className={label === 'Over' && cents > 0 ? 'text-bad' : undefined}>{formatCents(cents)}</dd>
        </div>
      ))}
    </dl>
  );
}

function Dialog({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="sim-edit-overlay" role="dialog" aria-modal="true" aria-label={label}>
      <div className="profile-modal card">{children}</div>
    </div>
  );
}

/**
 * Tracks the local calendar day. The day is recomputed at local midnight, once a minute (a
 * visible tab can sleep without a resume event) and on every resume. `refresh` runs after a resume
 * that left the day unchanged (a changed day reloads through the returned `day`): `returned` is
 * true when the page became visible or the window gained focus, which always reloads, so a
 * `visibilitychange` reload never stands in for a later `focus` one.
 */
function useLocalDay(refresh: (returned: boolean) => void) {
  const [day, setDay] = useState(localIsoDay);
  const latestDay = useRef(day);
  const refreshOnResume = useEffectEvent(refresh);

  const record = useCallback((next: string) => {
    if (next === latestDay.current) return false;
    latestDay.current = next;
    setDay(next);
    return true;
  }, []);

  useEffect(() => {
    let midnight: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const now = new Date();
      const changed = record(localIsoDay(now));
      const next = new Date(now);
      next.setHours(24, 0, 0, 0);
      // Recalculate the deadline after a clock change or a resume within the same day.
      clearTimeout(midnight);
      midnight = setTimeout(check, next.getTime() - now.getTime());
      return changed;
    };
    check();
    const interval = setInterval(check, 60_000); // visible tabs can sleep without a resume event
    const resume = (returned: boolean) => {
      // The day effect already reloads if this check changed it.
      if (!check()) refreshOnResume(returned);
    };
    const wake = () => resume(false);
    const listeners: Array<[EventTarget, string, () => void]> = [
      [document, 'visibilitychange', () => document.visibilityState === 'visible' && resume(true)],
      [window, 'focus', () => resume(true)],
      [document, 'resume', wake],
      [window, 'pageshow', wake],
      [window, 'online', wake],
    ];
    for (const [target, type, fn] of listeners) target.addEventListener(type, fn);
    return () => {
      clearTimeout(midnight);
      clearInterval(interval);
      for (const [target, type, fn] of listeners) target.removeEventListener(type, fn);
    };
  }, [record]);

  return [day, record] as const;
}

interface LoadedSpending {
  scope: Scope;
  day: string;
  summary: SpendingSummaryResponse;
  transactions: Transaction[];
}

export function SpendingPage({ api, me, profileData, refreshKey = 0, onError }: SpendingPageProps) {
  const [scope, setScope] = useState<Scope>('household');
  const [loaded, setLoaded] = useState<LoadedSpending | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  /** Bumped by every load; a response that isn't from the newest load is dropped. */
  const latestLoad = useRef(0);
  const [targetModal, setTargetModal] = useState<{ target: CategoryTargetSummary | null } | null>(null);
  const [purchaseModalOpen, setPurchaseModalOpen] = useState(false);
  const [archiving, setArchiving] = useState<CategoryTargetSummary | null>(null);
  const [busyArchive, setBusyArchive] = useState(false);

  const failed = useRef(false);
  // Every return to the page reloads; other wake-ups only retry a failed load.
  const [today, recordDay] = useLocalDay((returned) => {
    if (returned || failed.current) void loadCurrent.current();
  });

  const load = useCallback(async () => {
    const seq = ++latestLoad.current;
    setLoadError(null);
    failed.current = false;
    // A purchase or target change can finish before the midnight timer runs.
    const day = localIsoDay();
    recordDay(day);
    try {
      const [summary, transactions] = await Promise.all([api.getSpendingSummary(scope, day), api.getTransactions(scope)]);
      if (seq === latestLoad.current) setLoaded({ scope, day, summary, transactions });
    } catch (err) {
      if (seq !== latestLoad.current) return;
      setLoaded(null);
      failed.current = true;
      setLoadError(message(err));
      onError(err);
    }
  }, [api, scope, onError, recordDay]);

  // Mutations can finish after a scope change. Reload the scope now on screen.
  const loadCurrent = useRef(load);
  useEffect(() => {
    loadCurrent.current = load;
  }, [load]);
  const reload = useCallback(() => loadCurrent.current(), []);

  useEffect(() => {
    void load();
  }, [load, profileData, refreshKey, today]);

  // Drop any response still in flight when the page goes away.
  useEffect(() => () => void (latestLoad.current += 1), []);

  const current = loaded !== null && loaded.scope === scope && loaded.day === today ? loaded : null;
  const summary = current?.summary ?? null;
  const transactions = current?.transactions ?? [];
  const loading = current === null && loadError === null;
  const capacity = summary?.capacity ?? null;
  const activeTargets = summary?.targets ?? [];
  const archivedTargets = summary?.archivedTargets ?? [];
  // Keep the purchase options available during a scope or period reload.
  const lastTargets = loaded?.summary.targets;
  const ownActiveTargets = useMemo(() => (lastTargets ?? []).filter((t) => t.userId === me.id), [lastTargets, me.id]);
  const empty = (what: string, none: string) => (loading ? `Loading ${what}…` : loadError !== null ? `${what[0]!.toUpperCase()}${what.slice(1)} are unavailable until the page loads.` : none);

  /** Runs a change, then reloads what is on screen; failures go to `onError`. */
  const change = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await reload();
    } catch (err) {
      onError(err);
    }
  };

  const logPurchaseButton = (
    <button type="button" onClick={() => setPurchaseModalOpen(true)}>Log purchase</button>
  );

  return (
    <div className="spending-page">
      <section className="card">
        <div className="section-title-row">
          <div>
            <h2 id="spending-heading">Spending</h2>
            <p className="muted small">Weekly and monthly category targets linked to your remaining debt-paydown capacity.</p>
          </div>
          <div className="row">
            <div className="tabs" role="tablist" aria-label="Spending scope">
              {(['personal', 'household'] as const).map((s) => (
                <button key={s} type="button" role="tab" className="tab" aria-selected={scope === s} onClick={() => setScope(s)}>
                  {s === 'personal' ? 'Personal' : 'Household'}
                </button>
              ))}
            </div>
            {logPurchaseButton}
            <button type="button" className="primary" onClick={() => setTargetModal({ target: null })}>Add target</button>
          </div>
        </div>

        {capacity === null ? (
          loadError !== null ? (
            <div className="notice notice-bad" role="alert">
              <p style={{ margin: 0 }}>Couldn't load your spending totals: {loadError}</p>
              <button type="button" className="compact" style={{ marginTop: 8 }} onClick={() => void reload()}>Retry</button>
            </div>
          ) : (
            <p className="muted" style={{ margin: 0 }} role="status">Loading your spending totals…</p>
          )
        ) : capacity.monthlyGrossIncomeCents !== null && capacity.estimatedMonthlyTakeHomeCents !== null && capacity.remainingDebtPaydownCapacityCents !== null ? (
          <div className="spending-capacity">
            <Stats
              rows={[
                ['Monthly gross income', capacity.monthlyGrossIncomeCents],
                ['Estimated monthly take-home', capacity.estimatedMonthlyTakeHomeCents],
                ['Minimum payments', capacity.minimumDebtPaymentsCents],
                ['Active targets (monthly)', capacity.activeTargetsMonthlyCents],
                ['Remaining debt-paydown capacity', capacity.remainingDebtPaydownCapacityCents],
              ]}
            />
            {capacity.overCommittedCents > 0 && (
              <p className="notice notice-warn small" role="status">
                Active targets and minimum payments exceed estimated monthly take-home by {formatCents(capacity.overCommittedCents)}.
              </p>
            )}
            <p className="muted small" style={{ marginTop: 12, marginBottom: 0 }}>
              Monthly budget capacity: estimated after-tax monthly take-home from your profile gross income and tax location, minus minimum payments and active category targets.
            </p>
          </div>
        ) : (
          <p className="muted" style={{ margin: 0 }}>
            Set your monthly gross income in Profile to see your monthly budget capacity and remaining debt-paydown capacity.
          </p>
        )}
      </section>

      <div className="spending-sections">
        {/* Placed first in DOM (ordered below Targets via CSS) so rowWith(category) always resolves to the Target card */}
        <section className="card spending-purchases-section">
          <div className="section-title-row">
            <div>
              <h3 id="purchases-heading">Recent purchases</h3>
              <p className="muted small">Synced bank transactions and manual purchases in the current {scope} view.</p>
            </div>
            {logPurchaseButton}
          </div>

          {transactions.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>{empty('purchases', 'No purchases logged yet. Use “Log purchase” to record one.')}</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    {['Date', 'Description', 'Category', 'Source', 'Amount', 'Actions'].map((h) => (
                      <th key={h} scope="col" className={h === 'Amount' ? 'num' : undefined}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {transactions.map((tx) => {
                    const mine = tx.userId === me.id;
                    const category = tx.categoryTargetName ?? tx.category;
                    return (
                      <tr key={tx.id}>
                        <td>{tx.date}</td>
                        <td>{tx.description}</td>
                        <td>{category ? <span className="pill">{category}</span> : <span className="muted">—</span>}</td>
                        <td className="muted small">{tx.isManual ? 'Manual' : (tx.accountName ?? 'Bank')}</td>
                        <td className="num">{formatCents(tx.amountCents)}</td>
                        <td>
                          <span className="row">
                            {mine ? (
                              <ShareToggle
                                name={tx.description}
                                shared={tx.isShared}
                                inherited={tx.accountShared}
                                onChange={(next) => change(() => api.setTransactionSharing(tx.id, next))}
                              />
                            ) : (
                              <span className="pill">Shared</span>
                            )}
                            {mine && tx.isManual && (
                              <button type="button" className="compact danger" onClick={() => void change(() => api.deleteManualTransaction(tx.id))}>
                                Delete
                              </button>
                            )}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="spending-targets-section">
          <div className="section-title-row">
            <div>
              <h3 id="targets-heading">Category targets</h3>
              {summary && (
                <p className="muted small" style={{ margin: '4px 0 0' }}>
                  This week: {formatRange(summary.weekStart, summary.weekEnd)} · This month: {formatRange(summary.monthStart, summary.monthEnd)}
                </p>
              )}
            </div>
            {archivedTargets.length > 0 && (
              <button type="button" onClick={() => setShowArchived((s) => !s)}>
                {showArchived ? 'Hide archived' : `Show archived (${archivedTargets.length})`}
              </button>
            )}
          </div>

          {summary && activeTargets.length > 0 && (
            <div className="summary spending-totals-grid" style={{ marginBottom: 14 }}>
              {([
                ['Period spent', 'Spent'],
                ['Period remaining', 'Remaining'],
                ['Over target', 'Over'],
              ] as const).map(([label, key]) => (
                <div key={key} className="card stat">
                  <span className="stat-label">{label}</span>
                  <span className={`stat-value${key === 'Over' && summary.totals.totalOverCents > 0 ? ' text-bad' : ''}`}>
                    {formatCents(summary.totals[`total${key}Cents`])}
                  </span>
                  <span className="stat-note muted">
                    Weekly {formatCents(summary.totals[`weekly${key}Cents`])} · Monthly {formatCents(summary.totals[`monthly${key}Cents`])}
                  </span>
                </div>
              ))}
            </div>
          )}

          {activeTargets.length === 0 ? (
            <p className="card empty muted">{empty('targets', 'No category targets yet. Use “Add target” to create a weekly or monthly limit.')}</p>
          ) : (
            <ul className="debts">
              {activeTargets.map((t) => {
                const mine = t.userId === me.id;
                const titleId = `target-${t.id}`;
                const pct = t.amountCents > 0 ? Math.min(100, Math.round((t.spentCents / t.amountCents) * 100)) : t.spentCents > 0 ? 100 : 0;
                return (
                  <li key={t.id} aria-labelledby={titleId} className="card debt">
                    <header className="debt-head">
                      <p className="target-title-block">
                        <strong id={titleId} className="debt-name">{t.name}</strong>
                        <span className="muted small">
                          {' · '}
                          {cadenceLabel(t.cadence)} ({formatRange(t.periodStart, t.periodEnd)})
                        </span>
                      </p>
                      <span className="flags">
                        {t.overCents > 0 && <span className="pill pill-bad">Over by {formatCents(t.overCents)}</span>}
                        {!mine && <SharedBy name={t.ownerDisplayName} />}
                        {mine && (
                          <>
                            <ShareToggle name={t.name} shared={t.isShared} onChange={(next) => change(() => api.setCategoryTargetSharing(t.id, next))} />
                            <button type="button" onClick={() => setTargetModal({ target: t })}>Edit</button>
                            <button type="button" className="danger" onClick={() => setArchiving(t)}>Archive</button>
                          </>
                        )}
                      </span>
                    </header>
                    <span className="target-progress-track" aria-hidden="true">
                      <span className={`target-progress-fill${t.overCents > 0 ? ' is-over' : ''}`} style={{ width: `${pct}%` }} />
                    </span>
                    <Stats rows={[['Target', t.amountCents], ['Spent', t.spentCents], ['Remaining', t.remainingCents], ['Over', t.overCents]]} />
                  </li>
                );
              })}
            </ul>
          )}

          {showArchived && archivedTargets.length > 0 && (
            <div className="spending-archived" style={{ marginTop: 18 }}>
              <h4 style={{ marginBottom: 10 }}>Archived targets</h4>
              <ul className="debts">
                {archivedTargets.map((t) => (
                  <li key={t.id} className="card debt">
                    <header className="debt-head">
                      <p className="target-title-block">
                        <strong className="debt-name">{t.name}</strong>
                        <span className="muted small">
                          {' · '}
                          {cadenceLabel(t.cadence)} · {formatCents(t.amountCents)}
                        </span>
                      </p>
                      <span className="flags">
                        <span className="pill">Archived</span>
                        {t.userId !== me.id ? (
                          <SharedBy name={t.ownerDisplayName} />
                        ) : (
                          <button type="button" onClick={() => void change(() => api.unarchiveCategoryTarget(t.id))}>Restore</button>
                        )}
                      </span>
                    </header>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>

      {targetModal && (
        <TargetModal
          initial={targetModal.target}
          onCancel={() => setTargetModal(null)}
          onSubmit={async (values) => {
            const editing = targetModal.target;
            if (editing === null) await api.createCategoryTarget(values);
            else {
              // Preserve changes made elsewhere while the dialog was open.
              const changes = changedTargetFields(editing, values);
              if (Object.keys(changes).length > 0) await api.updateCategoryTarget(editing.id, changes);
            }
            setTargetModal(null);
            await reload();
          }}
        />
      )}

      {purchaseModalOpen && (
        <LogPurchaseModal
          targets={ownActiveTargets}
          onCancel={() => setPurchaseModalOpen(false)}
          onSubmit={async (values) => {
            await api.createManualTransaction(values);
            setPurchaseModalOpen(false);
            await reload();
          }}
        />
      )}

      {archiving && (
        <Dialog label="Confirm archive">
          <h4>Archive {archiving.name}</h4>
          <p className="muted small" style={{ marginTop: 8 }}>
            Archive “{archiving.name}”? It leaves your active targets list, and its logged purchases are kept.
          </p>
          <div className="row" style={{ marginTop: 14 }}>
            <button
              type="button"
              className="danger"
              disabled={busyArchive}
              onClick={async () => {
                setBusyArchive(true);
                await change(async () => {
                  await api.archiveCategoryTarget(archiving.id);
                  setArchiving(null);
                });
                setBusyArchive(false);
              }}
            >
              {busyArchive ? 'Archiving…' : 'Confirm'}
            </button>
            <button type="button" disabled={busyArchive} onClick={() => setArchiving(null)}>Cancel</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

type TargetFormValues = { name: string; cadence: TargetCadence; amountCents: number; isShared: boolean };

function changedTargetFields(initial: CategoryTargetSummary, values: TargetFormValues): CategoryTargetChanges {
  const keys = ['name', 'cadence', 'amountCents', 'isShared'] as const;
  return Object.fromEntries(keys.filter((k) => values[k] !== initial[k]).map((k) => [k, values[k]]));
}

/** A dialog form: `validate` returns an error message or the values to submit. */
function FormDialog<T>({ label, title, submitLabel, validate, onSubmit, onCancel, children }: {
  label: string;
  title: string;
  submitLabel: string;
  validate: () => string | T;
  onSubmit: (values: T) => Promise<void>;
  onCancel: () => void;
  children: ReactNode;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const values = validate();
    if (typeof values === 'string') return setError(values);
    setError(null);
    setSaving(true);
    try {
      await onSubmit(values);
    } catch (err) {
      setError(message(err));
      setSaving(false);
    }
  }
  return (
    <Dialog label={label}>
      <form className="terms-form" style={{ marginTop: 0, paddingTop: 0, borderTop: 0 }} onSubmit={submit} noValidate>
        <h4>{title}</h4>
        {error && (
          <p className="notice notice-bad" role="alert">{error}</p>
        )}
        {children}
        <div className="row">
          <button type="submit" className="primary" disabled={saving}>{saving ? 'Saving…' : submitLabel}</button>
          <button type="button" onClick={onCancel} disabled={saving}>Cancel</button>
        </div>
      </form>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
    </div>
  );
}

function ShareCheck({ checked, onChange }: { checked: boolean; onChange: (next: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>Share with household</span>
    </label>
  );
}

function TargetModal({ initial, onSubmit, onCancel }: {
  initial: CategoryTargetSummary | null;
  onSubmit: (values: TargetFormValues) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [amountText, setAmountText] = useState(initial ? centsToInput(initial.amountCents) : '');
  const [cadence, setCadence] = useState<TargetCadence>(initial?.cadence ?? 'monthly');
  const [isShared, setIsShared] = useState(initial?.isShared ?? false);

  const validate = (): string | TargetFormValues => {
    const trimmed = name.trim();
    if (!trimmed) return 'Enter a category name.';
    if (trimmed.length > 80) return 'Keep the category name to 80 characters or fewer.';
    const amount = parseDollarsInput(amountText);
    if (amount.error) return amount.error;
    if (amount.value === null) return 'Enter a target amount.';
    return { name: trimmed, cadence, amountCents: amount.value, isShared };
  };

  return (
    <FormDialog
      label={initial ? 'Edit spending goal' : 'New spending goal'}
      title={initial ? `Edit ${initial.name}` : 'Add category target'}
      submitLabel={initial ? 'Save' : 'Save target'}
      validate={validate}
      onSubmit={onSubmit}
      onCancel={onCancel}
    >
      <div className="terms-grid">
        <Field label="Category">
          {(id) => <input id={id} type="text" value={name} placeholder="e.g. Groceries" onChange={(e) => setName(e.target.value)} autoFocus />}
        </Field>
        <Field label="Target amount ($)">
          {(id) => <input id={id} type="text" inputMode="decimal" value={amountText} placeholder="150.00" onChange={(e) => setAmountText(e.target.value)} />}
        </Field>
        <Field label="Cadence">
          {(id) => (
            <select id={id} value={cadence} onChange={(e) => setCadence(e.target.value as TargetCadence)}>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
            </select>
          )}
        </Field>
      </div>
      <ShareCheck checked={isShared} onChange={setIsShared} />
    </FormDialog>
  );
}

type PurchaseValues = { description: string; amountCents: number; date: string; categoryTargetId: string | null; isShared: boolean };

function LogPurchaseModal({ targets, onSubmit, onCancel }: {
  targets: ReadonlyArray<{ id: string; name: string }>;
  onSubmit: (values: PurchaseValues) => Promise<void>;
  onCancel: () => void;
}) {
  const [description, setDescription] = useState('');
  const [amountText, setAmountText] = useState('');
  // Preserve the selection if the available targets change while the dialog is open.
  const [selected, setSelected] = useState<{ id: string; name: string } | null>(null);
  const options = selected === null || targets.some((t) => t.id === selected.id) ? targets : [...targets, selected];
  const [date, setDate] = useState(() => localIsoDay());
  const [isShared, setIsShared] = useState(false);

  const validate = (): string | PurchaseValues => {
    const trimmed = description.trim();
    if (!trimmed) return 'Enter a description.';
    const amount = parseDollarsInput(amountText);
    if (amount.error) return amount.error;
    if (amount.value === null || amount.value <= 0 || amount.value > MAX_STORED_CENTS) return 'Enter a purchase amount greater than $0.00.';
    if (!isIsoCalendarDay(date)) return 'Enter a valid date.';
    return { description: trimmed, amountCents: amount.value, date, categoryTargetId: selected?.id ?? null, isShared };
  };

  return (
    <FormDialog label="Record purchase" title="Log purchase" submitLabel="Save purchase" validate={validate} onSubmit={onSubmit} onCancel={onCancel}>
      <div className="terms-grid">
        <Field label="Description">
          {(id) => <input id={id} type="text" value={description} placeholder="e.g. Market run" onChange={(e) => setDescription(e.target.value)} autoFocus />}
        </Field>
        <Field label="Amount ($)">
          {(id) => <input id={id} type="text" inputMode="decimal" value={amountText} placeholder="0.00" onChange={(e) => setAmountText(e.target.value)} />}
        </Field>
        <Field label="Category">
          {(id) => (
            <select id={id} value={selected?.id ?? ''} onChange={(e) => setSelected(options.find((t) => t.id === e.target.value) ?? null)}>
              <option value="">Uncategorized</option>
              {options.map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Date">{(id) => <input id={id} type="date" value={date} onChange={(e) => setDate(e.target.value)} />}</Field>
      </div>
      <ShareCheck checked={isShared} onChange={setIsShared} />
    </FormDialog>
  );
}
