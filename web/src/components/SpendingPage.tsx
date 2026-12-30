import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { isOwnCharge, matchesTargetName, suggestRulePattern } from '../../../src/domain/categorization';
import { isUsd } from '../../../src/domain/currency';
import { payeeOf } from '../../../src/domain/recurring';
import { isIsoCalendarDay, isoDayToUtcDate, localIsoDay } from '../../../src/domain/spending';
import type { Api } from '../api';
import { formatCategory, formatCents } from '../format';
import {
  type CategorizationInput, type CategorizationRule, type CategorizationRuleInput, type CategoryTargetChanges, type CategoryTargetSummary,
  type Debt, type DebtLinkRule, type DebtLinkRuleFromLink, MAX_STORED_CENTS, type ProfileData, type RuleField, type Scope, type SessionUser, type SpendingSummaryResponse, type TargetCadence, type Transaction,
} from '../types';
import { PageHeader } from './chrome';
import { IconButton } from './icons';
import { BillDialog, CADENCE_LABELS } from './BillDialog';
import { Dialog, Field, FormDialog, ShareCheck } from './formDialog';
import { centsToInput, parseDollarsInput } from './profileForm';
import { SharedBy, ShareToggle } from './ShareToggle';
import { useLocalDay } from './useLocalDay';

interface SpendingPageProps {
  api: Api;
  me: SessionUser;
  /** Reloads the summary when the profile (income, tax location) changes. */
  profileData: ProfileData | null;
  refreshKey?: number;
  /** After a payment is linked, unlinked or deleted, which can change a debt's balance. */
  onDebtsChanged: () => void;
  onError: (err: unknown) => void;
}

const fmtDay = (iso: string) => isoDayToUtcDate(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
/** "Dec 19", with the year once it isn't this one. */
const fmtTxDay = (iso: string) => (iso.startsWith(String(new Date().getFullYear())) ? fmtDay(iso) : `${fmtDay(iso)}, ${iso.slice(0, 4)}`);
const formatRange = (start: string, end: string) => `${fmtDay(start)} – ${fmtDay(end)}`;
const cadenceLabel = (c: TargetCadence) => (c === 'weekly' ? 'Weekly' : 'Monthly');
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const RULE_FIELD_LABELS: Record<RuleField, string> = { any: 'merchant or description', merchant: 'merchant name', description: 'description' };

/** What a transaction row shows in its Category column. */
function CategoryCell({ tx }: { tx: Transaction }) {
  if (tx.linkedDebtAccountId !== null || tx.linkedDebtName !== null) {
    return (
      <span>
        <span className="pill" title="A payment on a debt; never counted toward a category">Paid to {tx.linkedDebtName ?? 'a private debt'}</span>
        {tx.debtLinkSource === 'rule' && <span className="muted small"> · by rule</span>}
      </span>
    );
  }
  if (tx.spendingExclusion === 'transfer') {
    return (
      <span className="pill" title="Money moved between accounts; never counted toward a category">Transfer · not spending</span>
    );
  }
  if (tx.spendingExclusion === 'debtPayment') {
    return (
      <span className="pill" title="A payment on a debt; never counted toward a category">Debt payment · not spending</span>
    );
  }
  if (tx.splits.length > 0) {
    return (
      <span className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
        {tx.splits.map((line, i) => (
          <span key={i} className="pill">{line.categoryTargetName ?? 'Private category'} {formatCents(line.amountCents, tx.currency)}</span>
        ))}
      </span>
    );
  }
  const category = tx.categoryTargetName ?? (tx.category && formatCategory(tx.category));
  if (!category) return <span className="muted">—</span>;
  return (
    <span>
      <span className="pill">{category}</span>
      {tx.categorySource === 'rule' && <span className="muted small"> · by rule</span>}
    </span>
  );
}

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

interface LoadedSpending {
  scope: Scope;
  day: string;
  summary: SpendingSummaryResponse;
  transactions: Transaction[];
  /** The signed-in member's own categorization rules. */
  rules: CategorizationRule[];
  /** The signed-in member's own payment rules (link future synced payments to a debt). */
  debtRules: DebtLinkRule[];
  /** The signed-in member's own open debts, to link payments to; null when they couldn't be loaded. */
  debts: Debt[] | null;
}

export function SpendingPage({ api, me, profileData, refreshKey = 0, onDebtsChanged, onError }: SpendingPageProps) {
  const [scope, setScope] = useState<Scope>('household');
  const [loaded, setLoaded] = useState<LoadedSpending | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  /** Bumped by every load; a response that isn't from the newest load is dropped. */
  const latestLoad = useRef(0);
  const [targetModal, setTargetModal] = useState<{ target: CategoryTargetSummary | null } | null>(null);
  const [purchaseModalOpen, setPurchaseModalOpen] = useState(false);
  const [categorizing, setCategorizing] = useState<Transaction | null>(null);
  const [linking, setLinking] = useState<Transaction | null>(null);
  const [markingRecurring, setMarkingRecurring] = useState<Transaction | null>(null);
  const [archiving, setArchiving] = useState<CategoryTargetSummary | null>(null);
  const [busyArchive, setBusyArchive] = useState(false);

  const failed = useRef(false);
  // Every return to the page reloads, so a `visibilitychange` reload never stands in for a later
  // `focus` one; other wake-ups only retry a failed load.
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
      const [summary, transactions, rules, debtRules, debts] = await Promise.all([
        api.getSpendingSummary(scope, day),
        api.getTransactions(scope),
        api.getCategorizationRules(),
        api.getDebtLinkRules(),
        // Only for linking payments: the page works without them.
        api.getDebts(me.id).then((r) => r.debts.filter((d) => d.userId === me.id), () => null),
      ]);
      if (seq === latestLoad.current) setLoaded({ scope, day, summary, transactions, rules, debtRules, debts });
    } catch (err) {
      if (seq !== latestLoad.current) return;
      setLoaded(null);
      failed.current = true;
      setLoadError(message(err));
      onError(err);
    }
  }, [api, scope, onError, recordDay, me.id]);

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
  const rules = current?.rules ?? [];
  const debtRules = current?.debtRules ?? [];
  // Keep the debts available during a scope or period reload, like the targets below.
  const ownDebts = loaded?.debts ?? null;
  const loading = current === null && loadError === null;
  const capacity = summary?.capacity ?? null;
  const activeTargets = summary?.targets ?? [];
  const archivedTargets = summary?.archivedTargets ?? [];
  // Keep the purchase options available during a scope or period reload.
  const lastTargets = loaded?.summary.targets;
  const ownActiveTargets = useMemo(() => (lastTargets ?? []).filter((t) => t.userId === me.id), [lastTargets, me.id]);
  const lastArchived = loaded?.summary.archivedTargets;
  const ownArchivedTargets = useMemo(() => (lastArchived ?? []).filter((t) => t.userId === me.id), [lastArchived, me.id]);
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

  const unlink = (tx: Transaction) =>
    change(async () => {
      await api.linkTransactionToDebt(tx.id, null);
      onDebtsChanged();
    });
  const deletePurchase = (tx: Transaction) =>
    change(async () => {
      await api.deleteManualTransaction(tx.id);
      if (tx.linkedDebtAccountId !== null) onDebtsChanged();
    });

  const logPurchaseButton = (
    <button type="button" onClick={() => setPurchaseModalOpen(true)}>Log purchase</button>
  );

  return (
    <div className="spending-page">
      {/*
        Dialogs come first in the DOM (they are fixed overlays, so this doesn't move them on screen):
        while one is open, its labelled fields and buttons are the first on the page, ahead of row
        controls such as a purchase's share switch, whose label repeats the purchase's description.
        The archive confirmation stays last, after the cards' own Archive buttons.
      */}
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

      {categorizing && (
        <CategorizeModal
          tx={categorizing}
          targets={ownActiveTargets}
          archivedTargets={ownArchivedTargets}
          onCancel={() => setCategorizing(null)}
          onSubmit={async ({ categorization, rule }) => {
            // The rule first: if it is refused (say, a duplicate), nothing has changed yet.
            if (rule) await api.createCategorizationRule(rule);
            if (categorization) await api.categorizeTransaction(categorizing.id, categorization);
            setCategorizing(null);
            await reload();
          }}
        />
      )}

      {markingRecurring && (
        <BillDialog
          label="Mark recurring"
          title={`Mark ${markingRecurring.description} recurring`}
          submitLabel="Save"
          initial={{
            payee: payeeOf(markingRecurring), cadence: 'monthly', expectedAmountCents: markingRecurring.amountCents, amountToleranceCents: null,
            nextDueDate: null, isShared: false,
          }}
          paidOn={markingRecurring.date}
          askShare
          onCancel={() => setMarkingRecurring(null)}
          onSubmit={async (values) => {
            await api.createRecurringBill({ transactionId: markingRecurring.id, ...values });
            setMarkingRecurring(null);
            await reload();
          }}
        />
      )}

      {linking && (
        <LinkDebtModal
          tx={linking}
          debts={ownDebts}
          onCancel={() => setLinking(null)}
          onSubmit={async ({ debtAccountId, rule }) => {
            // One request: the rule and the link are saved together, or (say, a duplicate rule) neither is.
            await api.linkTransactionToDebt(linking.id, debtAccountId, rule ?? undefined);
            onDebtsChanged();
            setLinking(null);
            await reload();
          }}
        />
      )}


      <PageHeader title="Spending" id="spending-heading" description="Weekly and monthly category targets linked to your remaining debt-paydown capacity.">
        <div className="tabs" role="tablist" aria-label="Spending scope">
          {(['personal', 'household'] as const).map((s) => (
            <button key={s} type="button" role="tab" className="tab" aria-selected={scope === s} onClick={() => setScope(s)}>
              {s === 'personal' ? 'Personal' : 'Household'}
            </button>
          ))}
        </div>
        {logPurchaseButton}
        <button type="button" className="primary" onClick={() => setTargetModal({ target: null })}>Add target</button>
      </PageHeader>

      <section className="card">
        {capacity === null ? (
          loadError !== null ? (
            <div className="notice notice-bad" role="alert">
              <p style={{ margin: 0 }}>Couldn't load your spending totals: {loadError}</p>
              <button type="button" className="compact" style={{ marginTop: 8 }} onClick={() => void reload()}>Retry</button>
            </div>
          ) : (
            <p className="muted" style={{ margin: 0 }} role="status">Loading your spending totals…</p>
          )
        ) : capacity.estimatedMonthlyTakeHomeCents !== null && capacity.remainingDebtPaydownCapacityCents !== null ? (
          <div className="spending-capacity">
            <Stats
              rows={[
                ...(capacity.monthlyGrossIncomeCents !== null ? [['Monthly gross income', capacity.monthlyGrossIncomeCents] as [string, number]] : []),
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
              Monthly budget capacity: monthly take-home, minus minimum payments and active category targets. Take-home comes from your paychecks in Our plan, or without any, is estimated from your profile gross income and tax location.
            </p>
          </div>
        ) : (
          <p className="muted" style={{ margin: 0 }}>
            Add your paychecks in Our plan, or set your monthly gross income in Profile, to see your monthly budget capacity and remaining debt-paydown capacity.
          </p>
        )}
      </section>

      <div className="spending-sections">
        {/* Placed first in DOM (ordered below Targets via CSS) so rowWith(category) always resolves to the Target card */}
        <section className="card spending-purchases-section">
          <div className="section-title-row">
            <div>
              <h3 id="purchases-heading">Recent purchases</h3>
              <p className="muted small">
                Synced bank transactions and manual purchases in the current {scope} view. Use Categorize to file one under a category or split it across several, Link to record a payment on one of your debts, and Mark recurring to track a bill or subscription.
              </p>
            </div>
            {logPurchaseButton}
          </div>

          {transactions.length === 0 ? (
            <p className="muted small empty-note">{empty('purchases', 'No purchases logged yet. Use “Log purchase” to record one.')}</p>
          ) : (
            <div className="table-wrap">
              <table className="tx-table">
                <thead>
                  <tr>
                    {['Date', 'Description', 'Category', 'Source', 'Amount', 'Share and actions'].map((h) => (
                      <th key={h} scope="col" className={h === 'Amount' ? 'num' : undefined}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {transactions.map((tx) => {
                    const mine = tx.userId === me.id;
                    const recurring = tx.recurringSeriesId !== null && tx.recurringCadence !== null;
                    return (
                      <tr key={tx.id}>
                        <td className="tx-date"><time dateTime={tx.date} title={tx.date}>{fmtTxDay(tx.date)}</time></td>
                        <td className="tx-description" title={tx.description}>
                          {tx.description}
                          {recurring && (
                            <span className="tx-note" title="A payment on a recurring bill (see Bills)">Recurring · {CADENCE_LABELS[tx.recurringCadence!]}</span>
                          )}
                          {!isUsd(tx) && <span className="tx-note" title="Only US dollars count toward targets and totals">{tx.currency} · not in totals</span>}
                        </td>
                        <td><CategoryCell tx={tx} /></td>
                        <td className="muted small">{tx.isManual ? 'Manual' : (tx.accountName ?? 'Bank')}</td>
                        <td className={`num${tx.amountCents < 0 ? ' tx-credit' : ''}`}>{tx.amountCents < 0 ? `+${formatCents(-tx.amountCents, tx.currency)}` : formatCents(tx.amountCents, tx.currency)}</td>
                        <td>
                          <span className="tx-actions">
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
                            {mine && tx.spendingExclusion === null && (
                              <button type="button" className="compact" onClick={() => setCategorizing(tx)}>Categorize</button>
                            )}
                            {mine && (tx.amountCents > 0 || tx.linkedDebtAccountId !== null || tx.spendingExclusion === 'debtPayment') && (
                              <IconButton icon="link" label={tx.linkedDebtAccountId === null ? 'Link to debt' : 'Change link'} onClick={() => setLinking(tx)} />
                            )}
                            {!recurring && mine && isUsd(tx) && tx.amountCents > 0 && !tx.pending && (
                              <IconButton icon="repeat" label="Mark recurring" onClick={() => setMarkingRecurring(tx)} />
                            )}
                            {mine && tx.linkedDebtAccountId !== null && (
                              <IconButton icon="unlink" label="Unlink" onClick={() => void unlink(tx)} />
                            )}
                            {mine && tx.isManual && (
                              <IconButton icon="trash" label="Delete" danger onClick={() => void deletePurchase(tx)} />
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

        {/* Before the targets in the DOM too (ordered last via CSS), for the same reason as the purchases. */}
        <section className="card spending-rules-section" aria-labelledby="rules-heading">
          <h3 id="rules-heading">Categorization rules</h3>
          {rules.length === 0 ? (
            <p className="muted small empty-note">
              No rules yet. Categorize a synced purchase and turn on “Rule for future purchases” to file matching purchases automatically when they sync.
            </p>
          ) : (
            <>
              <p className="muted small">Synced purchases are filed by these rules when they arrive (the longest matching text wins). Only you see your rules.</p>
              <ul className="rule-list">
                {rules.map((r) => (
                  <li key={r.id}>
                    <span>
                      {RULE_FIELD_LABELS[r.field]} contains <strong>“{r.pattern}”</strong> → <span className="pill">{r.categoryTargetName}</span>
                    </span>
                    <button type="button" className="compact danger" onClick={() => void change(() => api.deleteCategorizationRule(r.id))}>
                      Delete
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        {/* No aria-labelledby here: its name would mention debts, and only the link dialog's field should. */}
        <section className="card spending-rules-section">
          <h3>Payment rules</h3>
          {debtRules.length === 0 ? (
            <p className="muted small empty-note">
              No payment rules yet. Link a synced payment to a debt and turn on “Link future payments like this automatically” to link matching payments when they sync.
            </p>
          ) : (
            <>
              <p className="muted small">Synced payments that match are linked to the debt when they arrive (the longest matching text wins). Only you see your rules.</p>
              <ul className="rule-list">
                {debtRules.map((r) => (
                  <li key={r.id}>
                    <span>
                      {RULE_FIELD_LABELS[r.field]} contains <strong>“{r.pattern}”</strong>
                      {r.amountCents === null
                        ? ', any amount'
                        : `, ${formatCents(r.amountCents)}${r.amountToleranceCents > 0 ? ` ± ${formatCents(r.amountToleranceCents)}` : ''}`}{' '}
                      → <span className="pill">Paid to {r.debtName}</span>
                    </span>
                    <button type="button" className="compact danger" onClick={() => void change(() => api.deleteDebtLinkRule(r.id))}>
                      Delete
                    </button>
                  </li>
                ))}
              </ul>
            </>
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
            <div className="summary spending-totals-grid">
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
                        <span className="debt-meta muted small">
                          <span className="sr-only"> · </span>
                          {cadenceLabel(t.cadence)} ({formatRange(t.periodStart, t.periodEnd)})
                        </span>
                      </p>
                      <span className="flags">
                        {t.overCents > 0 && <span className="pill pill-bad">Over by {formatCents(t.overCents)}</span>}
                        {!mine && <SharedBy name={t.ownerDisplayName} />}
                        {mine && (
                          <>
                            <ShareToggle name={t.name} shared={t.isShared} onChange={(next) => change(() => api.setCategoryTargetSharing(t.id, next))} />
                            <button type="button" className="compact" onClick={() => setTargetModal({ target: t })}>Edit</button>
                            <button type="button" className="compact danger" onClick={() => setArchiving(t)}>Archive</button>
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
              <h4>Archived targets</h4>
              <ul className="debts">
                {archivedTargets.map((t) => (
                  <li key={t.id} className="card debt">
                    <header className="debt-head">
                      <p className="target-title-block">
                        <strong className="debt-name">{t.name}</strong>
                        <span className="debt-meta muted small">
                          <span className="sr-only"> · </span>
                          {cadenceLabel(t.cadence)} · {formatCents(t.amountCents)}
                        </span>
                      </p>
                      <span className="flags">
                        <span className="pill">Archived</span>
                        {t.userId !== me.id ? (
                          <SharedBy name={t.ownerDisplayName} />
                        ) : (
                          <button type="button" className="compact" onClick={() => void change(() => api.unarchiveCategoryTarget(t.id))}>Restore</button>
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

      {archiving && (
        <Dialog label="Confirm archive" onClose={() => !busyArchive && setArchiving(null)}>
          <h4 className="dialog-title">Archive {archiving.name}</h4>
          <p className="muted small" style={{ marginTop: 8 }}>
            Archive “{archiving.name}”? It leaves your active targets list, and its logged purchases are kept.
          </p>
          <div className="row dialog-actions">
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

/** `categorization` is null when the dialog didn't change it. */
type CategorizeValues = { categorization: CategorizationInput | null; rule: CategorizationRuleInput | null };
type SplitLine = { key: number; targetId: string; amountText: string };

/**
 * Files one transaction under a category, splits it across several (amounts in dollars that must add
 * up to the purchase), and optionally saves a merchant/description rule so future synced purchases
 * like it are filed on their own. It opens on what the purchase counts toward now, and saving that
 * unchanged sends no category: the API refuses an archived target, and clearing or filing a purchase
 * by hand stops it from matching a target by name.
 */
function CategorizeModal({ tx, targets, archivedTargets, onSubmit, onCancel }: {
  tx: Transaction;
  /** The member's own active targets, and their archived ones, oldest first. */
  targets: ReadonlyArray<{ id: string; name: string }>;
  archivedTargets: ReadonlyArray<{ id: string; name: string }>;
  onSubmit: (values: CategorizeValues) => Promise<void>;
  onCancel: () => void;
}) {
  const total = Math.abs(tx.amountCents);
  const sign = tx.amountCents < 0 ? -1 : 1;
  // The targets this purchase counted toward when the dialog opened: one, the lines of its split, or none.
  const [initial] = useState((): ReadonlyArray<{ id: string; name: string }> => {
    const filed = [{ categoryTargetId: tx.categoryTargetId, categoryTargetName: tx.categoryTargetName }, ...tx.splits]
      .flatMap((c) => (c.categoryTargetId === null ? [] : [{ id: c.categoryTargetId, name: c.categoryTargetName ?? 'Private category' }]));
    if (filed.length > 0 || !isUsd(tx)) return filed;
    const byName = [...targets, ...archivedTargets].find((t) => matchesTargetName(tx, t.name));
    return byName ? [byName] : [];
  });
  const initialId = tx.splits.length > 0 ? '' : (initial[0]?.id ?? '');
  const [mode, setMode] = useState<'single' | 'split'>(tx.splits.length > 0 ? 'split' : 'single');
  const [targetId, setTargetId] = useState(initialId);
  const nextKey = useRef(0);
  const line = (id: string, cents: number | null): SplitLine => ({ key: nextKey.current++, targetId: id, amountText: cents === null ? '' : centsToInput(Math.abs(cents)) });
  const [lines, setLines] = useState<SplitLine[]>(() =>
    tx.splits.length > 0 ? tx.splits.map((l) => line(l.categoryTargetId ?? '', l.amountCents)) : [line(targetId, null), line('', null)],
  );
  const [ruleOpen, setRuleOpen] = useState(false);
  const [pattern, setPattern] = useState(() => suggestRulePattern(tx));
  const [field, setField] = useState<RuleField>('any');

  const parsed = lines.map((l) => parseDollarsInput(l.amountText));
  const assigned = parsed.reduce((sum, a) => sum + (a.value ?? 0), 0);
  const updateLine = (key: number, changes: Partial<SplitLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...changes } : l)));

  const startSplit = () => {
    // Start from the category already chosen, with the whole amount on it.
    setLines([line(targetId, tx.amountCents), line('', null)]);
    setRuleOpen(false);
    setMode('split');
  };

  const validate = (): string | CategorizeValues => {
    if (mode === 'single') {
      let rule: CategorizationRuleInput | null = null;
      if (ruleOpen) {
        const text = pattern.trim();
        if (!text) return 'Enter the merchant or description text the rule looks for.';
        if (text.length > 80) return 'Keep the rule text to 80 characters or fewer.';
        if (!targetId) return 'Choose the category the rule files purchases under.';
        rule = { pattern: text, field, categoryTargetId: targetId };
      }
      const unchanged = tx.splits.length === 0 && targetId === initialId;
      return { categorization: unchanged ? null : { categoryTargetId: targetId || null }, rule };
    }
    if (lines.some((l) => !l.targetId)) return 'Choose a category for every line of the split.';
    if (new Set(lines.map((l) => l.targetId)).size !== lines.length) return 'Use each category only once in a split.';
    for (const a of parsed) {
      if (a.error) return a.error;
      if (a.value === null || a.value <= 0) return 'Enter an amount greater than $0.00 on every line.';
    }
    if (assigned !== total) return `The split adds up to ${formatCents(assigned, tx.currency)}; it needs to add up to ${formatCents(total, tx.currency)}.`;
    const splits = lines.map((l, i) => ({ categoryTargetId: l.targetId, amountCents: sign * parsed[i]!.value! }));
    const unchanged =
      splits.length === tx.splits.length &&
      splits.every((s, i) => s.categoryTargetId === tx.splits[i]!.categoryTargetId && s.amountCents === tx.splits[i]!.amountCents);
    return { categorization: unchanged ? null : { splits }, rule: null };
  };

  const options = (
    <>
      {targets.map((t) => (
        <option key={t.id} value={t.id}>{t.name}</option>
      ))}
      {/* Not on offer for other purchases, but this one counts toward it. */}
      {initial.filter((t) => !targets.some((x) => x.id === t.id)).map((t) => (
        <option key={t.id} value={t.id}>{t.name} (archived)</option>
      ))}
    </>
  );

  return (
    <FormDialog label="Categorize purchase" title={`Categorize ${tx.description}`} submitLabel="Save" validate={validate} onSubmit={onSubmit} onCancel={onCancel}>
      <p className="muted small" style={{ marginTop: 0 }}>
        {formatCents(tx.amountCents, tx.currency)} on {fmtTxDay(tx.date)} · {tx.isManual ? 'Manual' : (tx.accountName ?? 'Bank')}
      </p>
      {targets.length === 0 && <p className="notice notice-warn small">Add a category target first; purchases are filed under your targets.</p>}

      {mode === 'single' ? (
        <>
          <div className="terms-grid">
            <Field label="Category">
              {(id) => (
                <select id={id} value={targetId} onChange={(e) => setTargetId(e.target.value)} autoFocus>
                  <option value="">Uncategorized</option>
                  {options}
                </select>
              )}
            </Field>
          </div>
          <div className="row" style={{ marginBottom: 12 }}>
            <button type="button" className="compact" onClick={startSplit} disabled={targets.length < 2}>Split across categories</button>
            <button type="button" className="compact" aria-expanded={ruleOpen} onClick={() => setRuleOpen((o) => !o)}>Rule for future purchases</button>
          </div>
          {ruleOpen && (
            <fieldset className="terms-grid" style={{ border: 0, padding: 0, margin: '0 0 12px' }}>
              <Field label="Merchant or description contains">
                {(id) => <input id={id} type="text" value={pattern} maxLength={80} onChange={(e) => setPattern(e.target.value)} />}
              </Field>
              <Field label="Look in">
                {(id) => (
                  <select id={id} value={field} onChange={(e) => setField(e.target.value as RuleField)}>
                    <option value="any">Merchant or description</option>
                    <option value="merchant">Merchant name only</option>
                    <option value="description">Description only</option>
                  </select>
                )}
              </Field>
              <p className="muted small" style={{ gridColumn: '1 / -1', margin: 0 }}>
                Synced purchases that match are filed under the category above when they arrive. Plain text matching; only you see your rules.
              </p>
            </fieldset>
          )}
        </>
      ) : (
        <>
          {lines.map((l, i) => (
            <div key={l.key} className="terms-grid">
              <Field label={`Category ${i + 1}`}>
                {(id) => (
                  <select id={id} value={l.targetId} onChange={(e) => updateLine(l.key, { targetId: e.target.value })}>
                    <option value="">Choose…</option>
                    {options}
                  </select>
                )}
              </Field>
              <Field label={`Amount ${i + 1} ($)`}>
                {(id) => (
                  <input id={id} type="text" inputMode="decimal" value={l.amountText} placeholder="0.00" onChange={(e) => updateLine(l.key, { amountText: e.target.value })} />
                )}
              </Field>
              {lines.length > 2 && (
                <button type="button" className="compact" style={{ alignSelf: 'end' }} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                  Remove
                </button>
              )}
            </div>
          ))}
          <p className={`small ${assigned === total ? 'muted' : 'text-bad'}`} role="status">
            {assigned === total ? 'Fully assigned.' : assigned < total ? `${formatCents(total - assigned, tx.currency)} left to assign.` : `${formatCents(assigned - total, tx.currency)} too much.`}
          </p>
          <div className="row" style={{ marginBottom: 12 }}>
            <button type="button" className="compact" onClick={() => setLines((ls) => [...ls, line('', null)])} disabled={lines.length >= Math.min(20, targets.length)}>
              Add split line
            </button>
            <button type="button" className="compact" onClick={() => setMode('single')}>Use one category</button>
          </div>
        </>
      )}
    </FormDialog>
  );
}

type LinkValues = { debtAccountId: string; rule: DebtLinkRuleFromLink | null };

/**
 * Links one payment (synced or logged by hand) to one of the member's own debts, and optionally saves
 * a payment rule so future synced payments like it are linked on their own: plain text matching on the
 * merchant or description, plus an optional usual amount and how far a payment may differ from it.
 */
function LinkDebtModal({ tx, debts, onSubmit, onCancel }: {
  tx: Transaction;
  /** The member's own open debts; null when they couldn't be loaded. */
  debts: Debt[] | null;
  onSubmit: (values: LinkValues) => Promise<void>;
  onCancel: () => void;
}) {
  // A charge on a card isn't a payment to that card.
  const linkable = debts?.filter((d) => !isOwnCharge(tx, d.accountId)) ?? [];
  const [debtId, setDebtId] = useState(() => (tx.linkedDebtAccountId !== null && debts?.some((d) => d.accountId === tx.linkedDebtAccountId) ? tx.linkedDebtAccountId : ''));
  const [ruleOn, setRuleOn] = useState(false);
  const [pattern, setPattern] = useState(() => suggestRulePattern(tx));
  const [field, setField] = useState<RuleField>('any');
  const [amountText, setAmountText] = useState('');
  const [toleranceText, setToleranceText] = useState('');
  const ruleId = useId();

  const validate = (): string | LinkValues => {
    if (debts === null) return "Your debts couldn't be loaded. Close this and try again.";
    if (!debtId) return 'Choose the debt this payment went to.';
    if (!ruleOn) return { debtAccountId: debtId, rule: null };
    const text = pattern.trim();
    if (!text) return 'Enter the merchant or description text the rule looks for.';
    if (text.length > 80) return 'Keep the rule text to 80 characters or fewer.';
    const amount = parseDollarsInput(amountText);
    if (amount.error) return amount.error;
    if (amount.value !== null && (amount.value <= 0 || amount.value > MAX_STORED_CENTS)) return 'Enter a usual amount greater than $0.00, or leave it blank for any amount.';
    const tolerance = parseDollarsInput(toleranceText);
    if (tolerance.error) return tolerance.error;
    if (tolerance.value !== null && tolerance.value > 100_000_000) return 'Keep the difference allowed under $1,000,000.00.';
    return {
      debtAccountId: debtId,
      rule: { pattern: text, field, amountCents: amount.value, amountToleranceCents: amount.value === null ? 0 : (tolerance.value ?? 0) },
    };
  };

  return (
    <FormDialog label="Link payment" title={`Link ${tx.description}`} submitLabel="Link payment" validate={validate} onSubmit={onSubmit} onCancel={onCancel}>
      <p className="muted small" style={{ marginTop: 0 }}>
        {formatCents(tx.amountCents, tx.currency)} on {fmtTxDay(tx.date)} · {tx.isManual ? 'Manual' : (tx.accountName ?? 'Bank')}. A linked payment isn't counted as spending, and {isUsd(tx) ? 'on a debt you added by hand it comes off the balance' : `because it is in ${tx.currency}, it doesn't change a balance you added by hand`}.
      </p>
      {debts !== null && debts.length === 0 && <p className="notice notice-warn small">You have no debts to link it to yet. Add one on Accounts, or connect a bank.</p>}
      {debts !== null && debts.length > 0 && linkable.length === 0 && <p className="notice notice-warn small">This is a charge on your only debt, not a payment to it.</p>}
      <div className="terms-grid">
        <Field label="Debt">
          {(id) => (
            <select id={id} value={debtId} onChange={(e) => setDebtId(e.target.value)} autoFocus>
              <option value="">Choose a debt…</option>
              {linkable.map((d) => (
                <option key={d.accountId} value={d.accountId}>
                  {d.name} · {formatCents(d.balanceOwedCents, d.currency)}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <label className="check" htmlFor={ruleId}>
        <input id={ruleId} type="checkbox" checked={ruleOn} onChange={(e) => setRuleOn(e.target.checked)} />
        <span>Link future payments like this automatically</span>
      </label>
      {ruleOn && (
        <fieldset className="terms-grid" style={{ border: 0, padding: 0, margin: '0 0 12px' }}>
          <Field label="Merchant or description contains">
            {(id) => <input id={id} type="text" value={pattern} maxLength={80} onChange={(e) => setPattern(e.target.value)} />}
          </Field>
          <Field label="Look in">
            {(id) => (
              <select id={id} value={field} onChange={(e) => setField(e.target.value as RuleField)}>
                <option value="any">Merchant or description</option>
                <option value="merchant">Merchant name only</option>
                <option value="description">Description only</option>
              </select>
            )}
          </Field>
          <Field label="Usual amount ($, blank = any)">
            {(id) => <input id={id} type="text" inputMode="decimal" value={amountText} placeholder="Any amount" onChange={(e) => setAmountText(e.target.value)} />}
          </Field>
          <Field label="Allowed difference ($)">
            {(id) => (
              <input id={id} type="text" inputMode="decimal" value={toleranceText} placeholder="0.00" disabled={amountText.trim() === ''} onChange={(e) => setToleranceText(e.target.value)} />
            )}
          </Field>
          <p className="muted small" style={{ gridColumn: '1 / -1', margin: 0 }}>
            Synced payments that match are linked to this debt when they arrive. Plain text and amount matching; only you see your rules.
          </p>
        </fieldset>
      )}
    </FormDialog>
  );
}
