import { useCallback, useEffect, useRef, useState } from 'react';
import { isUsd } from '../../../../src/domain/currency';
import { type Api, UnauthorizedError } from '../../api';
import type { Connection, Debt } from '../../types';
import { Dialog } from '../formDialog';
import { ShareToggle } from '../ShareToggle';
import { errorText } from './usePlan';

interface Choice {
  id: string;
  name: string;
  detail: string;
  shared: boolean;
  /** Shared because its whole bank is. */
  inherited: boolean;
}

/** Investments and retirement never count in the plan, so there is no need to offer them here. */
const COUNTED: ReadonlySet<string> = new Set(['depository', 'credit', 'loan']);

/** The plan is in US dollars, so sharing an account in another currency doesn't add it. */
const currencyNote = (a: { currency?: string | null }) => (isUsd(a) ? '' : ` · ${a.currency}, not in the plan`);

function choicesFrom(connections: Connection[], debts: Debt[]): Choice[] {
  const accounts = connections.flatMap((c) =>
    c.accounts
      .filter((a) => !a.isClosed && COUNTED.has(a.type))
      .map((a) => ({ id: a.id, name: a.name, detail: `${c.institutionName}${a.mask ? ` ending ${a.mask}` : ''}${currencyNote(a)}`, shared: a.isShared, inherited: c.isShared })),
  );
  const listed = new Set(connections.flatMap((c) => c.accounts.map((a) => a.id)));
  const byHand = debts
    .filter((d) => !listed.has(d.accountId))
    .map((d) => ({ id: d.accountId, name: d.name, detail: `Added by hand${currencyNote(d)}`, shared: d.isShared, inherited: d.connectionShared }));
  return [...accounts, ...byHand];
}

/** The signed-in person's own accounts with a share switch each. The phone has no Accounts page, so the plan brings its own. */
export function ShareAccounts({ api, meId, onChanged, onClose, onUnauthorized }: {
  api: Api;
  meId: string;
  /** After each switch that was saved. */
  onChanged: () => void;
  onClose: () => void;
  onUnauthorized: () => void;
}) {
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const fail = useCallback((err: unknown) => {
    if (!mounted.current) return;
    if (err instanceof UnauthorizedError) onUnauthorized();
    else setError(errorText(err));
  }, [onUnauthorized]);

  useEffect(() => {
    mounted.current = true;
    Promise.all([api.getConnections(meId), api.getDebts(meId)]).then(([connections, { debts }]) => {
      if (mounted.current) setChoices(choicesFrom(connections, debts));
    }, fail);
    return () => { mounted.current = false; };
  }, [api, meId, fail]);

  async function share(id: string, isShared: boolean) {
    setError(null);
    try {
      await api.setAccountSharing(id, isShared);
      if (mounted.current) setChoices((prev) => prev?.map((c) => (c.id === id ? { ...c, shared: isShared } : c)) ?? null);
      onChanged();
    } catch (err) {
      fail(err);
    }
  }

  return (
    <Dialog label="Choose what to share" onClose={onClose}>
      <div className="terms-form">
        <h4 className="dialog-title">Choose what to share</h4>
        <p className="muted">The plan counts only shared accounts in US dollars. Everyone in the household can see a shared account's balance and transactions.</p>
        {error && <p className="notice notice-bad" role="alert">{error}</p>}
        {!choices && !error && <p className="muted" role="status">Loading your accounts…</p>}
        {choices?.length === 0 && <p>No accounts yet. Open this site on a computer and choose Connect a bank, then come back here.</p>}
        {choices && choices.length > 0 && (
          <ul className="plan-share-list">
            {choices.map((c) => (
              <li key={c.id} className="plan-row">
                <span className="plan-row-main">
                  <span className="plan-row-name">{c.name}</span>
                  <span className="muted small">{c.detail}</span>
                </span>
                <ShareToggle name={c.name} shared={c.shared} inherited={c.inherited} onChange={(next) => share(c.id, next)} />
              </li>
            ))}
          </ul>
        )}
        <div className="row dialog-actions"><button type="button" className="primary" onClick={onClose}>Done</button></div>
      </div>
    </Dialog>
  );
}
