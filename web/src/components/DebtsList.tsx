import { useState } from 'react';
import { formatApr, formatCents, formatDueDate } from '../format';
import type { Debt, DebtTermsInput, MissingTerm, TermSource } from '../types';
import { EditTermsForm } from './EditTermsForm';

const MISSING_LABEL: Record<MissingTerm, string> = { apr: 'APR', minimumPayment: 'minimum payment', dueDate: 'due date' };

export function DebtsList({
  debts,
  onSaveTerms,
}: {
  debts: Debt[];
  onSaveTerms: (debt: Debt, terms: DebtTermsInput) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState<string | null>(null);

  return (
    <section aria-labelledby="debts-heading" className="section">
      <h2 id="debts-heading">Debts</h2>
      {debts.length === 0 ? (
        <p className="card empty muted">No credit cards or loans yet. Connect a bank to see them here.</p>
      ) : (
        <ul className="debts">
          {debts.map((d) => {
            const nameId = `debt-${d.accountId}`;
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
                    {editing !== d.accountId && (
                      <button type="button" onClick={() => setEditing(d.accountId)}>
                        {d.missing.length ? 'Add details' : 'Edit'}
                      </button>
                    )}
                  </div>
                </div>

                <dl className="debt-stats">
                  <Term label="Owed" value={formatCents(d.balanceOwedCents)} />
                  <Term label="APR" value={formatApr(d.aprBps)} source={d.aprSource} />
                  <Term label="Minimum" value={formatCents(d.minimumPaymentCents)} source={d.minimumPaymentSource} />
                  <Term label="Due" value={formatDueDate(d.nextPaymentDueDate)} source={d.dueDateSource} />
                </dl>

                {d.missing.length > 0 && (
                  <p className="notice notice-warn small">
                    Missing: {d.missing.map((m, i) => (i === 0 ? MISSING_LABEL[m].replace(/^\w/, (c) => c.toUpperCase()) : MISSING_LABEL[m])).join(', ')}.
                    You can find {d.missing.length === 1 ? 'it' : 'these'} on your statement.
                  </p>
                )}

                {editing === d.accountId && (
                  <EditTermsForm
                    debt={d}
                    onCancel={() => setEditing(null)}
                    onSave={async (terms) => {
                      const ok = await onSaveTerms(d, terms);
                      if (ok) setEditing(null);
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

function Term({ label, value, source }: { label: string; value: string; source?: TermSource }) {
  return (
    <div>
      <dt className="muted small">{label}</dt>
      <dd>
        {value}
        {source === 'manual' && <span className="muted small"> (entered by you)</span>}
      </dd>
    </div>
  );
}
