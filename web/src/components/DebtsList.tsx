import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { isUsd } from '../../../src/domain/currency';
import { parseHundredths } from '../amounts';
import { formatApr, formatCents, formatDueDate } from '../format';
import { type Debt, type DebtEditInput, type ManualDebtInput, MAX_STORED_CENTS, type MissingTerm, type TermSource } from '../types';
import { AddDebtForm } from './AddDebtForm';
import { EditTermsForm, FormInput, TOO_LARGE } from './EditTermsForm';
import { SharedBy, ShareToggle } from './ShareToggle';
import { DebtPaymentStatus } from './DebtPaymentStatus';

const MISSING_LABEL: Record<MissingTerm, string> = { apr: 'APR', minimumPayment: 'minimum payment', dueDate: 'due date' };

type Open = { accountId: string; form: 'terms' | 'balance' } | null;

export function DebtsList({
  debts,
  meId,
  onSaveTerms,
  onAddDebt,
  onUpdateBalance,
  onDelete,
  onShare,
}: {
  debts: Debt[];
  /** The signed-in member: only their own debts can be edited, deleted or shared. */
  meId: string;
  onShare: (debt: Debt, isShared: boolean) => Promise<unknown>;
  onSaveTerms: (debt: Debt, terms: DebtEditInput) => Promise<boolean>;
  onAddDebt: (debt: ManualDebtInput) => Promise<boolean>;
  onUpdateBalance: (debt: Debt, balanceCents: number) => Promise<boolean>;
  onDelete: (debt: Debt) => Promise<boolean>;
}) {
  const [open, setOpen] = useState<Open>(null);
  const [adding, setAdding] = useState(false);
  const isOpen = (d: Debt, form: 'terms' | 'balance') => open?.accountId === d.accountId && open.form === form;

  function remove(d: Debt) {
    if (window.confirm(`Delete ${d.name}? It was added by hand, so its balance history goes too.`)) void onDelete(d);
  }

  return (
    <section aria-labelledby="debts-heading" className="section">
      <div className="section-title-row">
        <h2 id="debts-heading">Debts</h2>
        {!adding && (
          <button type="button" onClick={() => setAdding(true)}>
            Add a debt
          </button>
        )}
      </div>

      {adding && (
        <AddDebtForm
          onCancel={() => setAdding(false)}
          onSave={async (debt) => {
            const ok = await onAddDebt(debt);
            if (ok) setAdding(false);
            return ok;
          }}
        />
      )}

      {debts.length === 0 ? (
        <p className="card empty muted">No credit cards or loans yet. Connect a bank to see them here, or add a debt by hand.</p>
      ) : (
        <ul className="debts">
          {debts.map((d) => {
            const nameId = `debt-${d.accountId}`;
            // Another member's debt, here because they shared it: only they can change it.
            const mine = d.userId === meId;
            return (
              <li key={d.accountId} aria-labelledby={nameId} className="card debt">
                <div className="debt-head">
                  <div>
                    <div id={nameId} className="debt-name">
                      {d.name}
                    </div>
                    <div className="muted small">
                      {d.institutionName}
                      {d.mask ? ` ••${d.mask}` : ''}
                    </div>
                  </div>
                  <div className="flags">
                    {d.isOverdue && <span className="pill pill-bad">Overdue</span>}
                    <DebtPaymentStatus debt={d} />
                    {d.responsibility && <span className="pill">Cosigned, paid by {d.responsibility.paidBy}</span>}
                    {!isUsd(d) && <span className="pill">{d.currency}, not in totals</span>}
                    {!mine && <SharedBy name={d.ownerDisplayName} />}
                    {mine && (
                      <ShareToggle name={d.name} shared={d.isShared} inherited={d.connectionShared} onChange={(next) => onShare(d, next)} />
                    )}
                    {mine && d.isManual && !isOpen(d, 'balance') && (
                      <button type="button" className="compact" onClick={() => setOpen({ accountId: d.accountId, form: 'balance' })}>
                        Update balance
                      </button>
                    )}
                    {mine && !isOpen(d, 'terms') && (
                      <button type="button" className="compact" onClick={() => setOpen({ accountId: d.accountId, form: 'terms' })}>
                        {d.missing.length ? 'Add details' : 'Edit'}
                      </button>
                    )}
                    {mine && d.isManual && (
                      <button type="button" className="compact danger" onClick={() => remove(d)}>
                        Delete
                      </button>
                    )}
                  </div>
                </div>

                <dl className="debt-stats">
                  <Term label="Owed" value={formatCents(d.balanceOwedCents, d.currency)} />
                  <Term label="APR" value={formatApr(d.aprBps)} source={d.aprSource} />
                  <Term label="Minimum" value={formatCents(d.minimumPaymentCents, d.currency)} source={d.minimumPaymentSource} />
                  <Term label="Due" value={<DueDate date={d.nextPaymentDueDate} />} source={d.dueDateSource} />
                </dl>

                {mine && d.missing.length > 0 && (
                  <p className="notice notice-warn small">
                    Missing: {d.missing.map((m, i) => (i === 0 ? MISSING_LABEL[m].replace(/^\w/, (c) => c.toUpperCase()) : MISSING_LABEL[m])).join(', ')}.
                    You can find {d.missing.length === 1 ? 'it' : 'these'} on your statement.
                  </p>
                )}

                {isOpen(d, 'balance') && (
                  <BalanceForm
                    debt={d}
                    onCancel={() => setOpen(null)}
                    onSave={async (cents) => {
                      const ok = await onUpdateBalance(d, cents);
                      if (ok) setOpen(null);
                      return ok;
                    }}
                  />
                )}

                {isOpen(d, 'terms') && (
                  <EditTermsForm
                    debt={d}
                    onCancel={() => setOpen(null)}
                    onSave={async (terms) => {
                      const ok = await onSaveTerms(d, terms);
                      if (ok) setOpen(null);
                      return ok;
                    }}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** The current balance of a debt added by hand; no bank keeps it up to date. */
function BalanceForm({ debt, onSave, onCancel }: { debt: Debt; onSave: (cents: number) => Promise<boolean>; onCancel: () => void }) {
  const [value, setValue] = useState(debt.balanceOwedCents === null ? '' : String(debt.balanceOwedCents / 100));
  const [error, setError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const id = useId();

  async function submit(e: FormEvent) {
    e.preventDefault();
    const cents = parseHundredths('dollars', value);
    if (cents === null || Number.isNaN(cents) || cents < 0) {
      setError('Enter the balance owed as a dollar amount.');
      return;
    }
    if (cents > MAX_STORED_CENTS) {
      setError(TOO_LARGE);
      return;
    }
    setError(undefined);
    setSaving(true);
    const ok = await onSave(cents);
    if (!ok) setSaving(false);
  }

  return (
    <form aria-label={`Balance of ${debt.name}`} className="terms-form" onSubmit={submit} noValidate>
      <div className="terms-grid">
        <FormInput id={`${id}-balance`} label="Balance owed ($)" value={value} error={error} mode="decimal" onChange={setValue} />
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button type="button" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** The date, with how far off it is on the line below. */
function DueDate({ date }: { date: string | null }) {
  const [day, relative] = formatDueDate(date).split(' · ');
  return (
    <>
      {day}
      {relative && (
        <>
          <span className="sr-only"> · </span>
          <span className="term-source">{relative}</span>
        </>
      )}
    </>
  );
}

function Term({ label, value, source }: { label: string; value: ReactNode; source?: TermSource }) {
  return (
    <div>
      <dt className="muted small">{label}</dt>
      <dd>
        {value}
        {source === 'manual' && <span className="term-source">entered by you</span>}
      </dd>
    </div>
  );
}
