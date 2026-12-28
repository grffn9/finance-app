import { useState } from 'react';
import { isUsd } from '../../../src/domain/currency';
import { duplicateWarnings } from '../accountKinds';
import { isOldBalance } from '../balances';
import { formatCents } from '../format';
import { type Account, type Connection, type ConnectionStatus, MANUAL_PROVIDER, type ManualAssetAccount } from '../types';
import { SharedBy, ShareToggle } from './ShareToggle';

const STATUS: Record<ConnectionStatus, { label: string; tone: 'ok' | 'warn' | 'bad' }> = {
  active: { label: 'Connected', tone: 'ok' },
  reauth_required: { label: 'Needs sign-in', tone: 'warn' },
  error: { label: 'Sync error', tone: 'warn' },
  disconnected: { label: 'Disconnected', tone: 'bad' },
};

const TYPE_LABEL: Record<Account['type'], string> = {
  depository: 'Bank',
  credit: 'Credit card',
  loan: 'Loan',
  investment: 'Investment',
  other: 'Other',
};

export function AccountsByBank({
  connections,
  assets = [],
  onEditAssets,
  meId,
  onSync,
  onReconnect,
  onRemove,
  onShareConnection,
  onShareAccount,
}: {
  connections: Connection[];
  /** Checking, savings, investment and retirement accounts the signed-in member added by hand. */
  assets?: ManualAssetAccount[];
  onEditAssets?: () => void;
  /** The signed-in member: only their own banks get actions and sharing switches. */
  meId: string;
  onSync: (c: Connection) => Promise<unknown>;
  onReconnect: (c: Connection) => Promise<unknown>;
  onRemove: (c: Connection) => Promise<unknown>;
  onShareConnection: (c: Connection, isShared: boolean) => Promise<unknown>;
  onShareAccount: (a: Account, isShared: boolean) => Promise<unknown>;
}) {
  // One entry per bank with an action in flight, so finishing one never re-enables another.
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());

  async function act(c: Connection, fn: (c: Connection) => Promise<unknown>) {
    setPending((p) => new Set(p).add(c.id));
    try {
      await fn(c);
    } finally {
      setPending((p) => {
        const next = new Set(p);
        next.delete(c.id);
        return next;
      });
    }
  }

  function remove(c: Connection) {
    const ok = window.confirm(
      c.provider === MANUAL_PROVIDER
        ? `Remove ${c.institutionName}? This will delete every debt you added by hand here, with its balance history.`
        : `Remove ${c.institutionName}? The app will lose access to these accounts. ` +
            'This does not free a Plaid connection slot. To fix a broken login, use Reconnect instead.',
    );
    if (ok) void act(c, onRemove);
  }

  return (
    <section aria-labelledby="accounts-heading" className="section">
      <h2 id="accounts-heading">Accounts by bank</h2>
      {connections.length === 0 && assets.length === 0 && <p className="card empty muted">No banks connected yet. Use “Connect a bank” to add one.</p>}
      {connections.map((c) => {
        const status = STATUS[c.status] ?? { label: c.status, tone: 'warn' as const };
        // Debts added by hand: no bank behind them, so nothing to sync or sign in to.
        const manual = c.provider === MANUAL_PROVIDER;
        // Another member's bank, shown because they shared it (or some of its accounts): look, don't touch.
        const mine = c.userId === meId;
        const needsSignIn = mine && !manual && c.status === 'reauth_required';
        const nameId = `bank-${c.id}`;
        return (
          <article key={c.id} aria-labelledby={nameId} className="card bank">
            <div className="bank-head">
              <div>
                <h3 id={nameId}>{c.institutionName}</h3>
                <div className="bank-meta muted small">
                  {!mine && <SharedBy name={c.ownerDisplayName} />}
                  {manual ? (
                    <span>No bank behind these. Update their balances in the Debts list.</span>
                  ) : (
                    <>
                      <span className={`pill pill-${status.tone}`}>{status.label}</span>
                      <span>{c.lastSyncedAt ? `Synced ${new Date(c.lastSyncedAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}` : 'Never synced'}</span>
                    </>
                  )}
                </div>
              </div>
              <div className="row">
                {mine && !manual && (
                  <ShareToggle name={c.institutionName} shared={c.isShared} onChange={(next) => onShareConnection(c, next)} />
                )}
                {mine && !manual && (
                  <>
                    <button type="button" disabled={pending.has(c.id)} onClick={() => act(c, onSync)}>
                      {pending.has(c.id) ? 'Working…' : 'Sync now'}
                    </button>
                    <button type="button" className={needsSignIn ? 'primary' : undefined} disabled={pending.has(c.id)} onClick={() => act(c, onReconnect)}>
                      Reconnect
                    </button>
                  </>
                )}
                {mine && (
                  <button type="button" className="danger" disabled={pending.has(c.id)} onClick={() => remove(c)}>
                    Remove
                  </button>
                )}
              </div>
            </div>

            {needsSignIn && (
              <p className="notice notice-warn small">
                Your bank needs you to sign in to {c.institutionName} again. Click Reconnect; it won't use a new connection slot.
              </p>
            )}
            {!needsSignIn && !manual && c.lastSyncError && <p className="notice notice-warn small">Last sync failed: {c.lastSyncError}</p>}
            {duplicateWarnings(c, meId).map((text) => (
              <p key={text} className="notice notice-warn small">
                {text}
              </p>
            ))}

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Account</th>
                    <th scope="col">Type</th>
                    <th scope="col" className="num">
                      Balance
                    </th>
                    <th scope="col" className="num">
                      Available / limit
                    </th>
                    {mine && (
                      <th scope="col">
                        <span className="sr-only">Household sharing</span>
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {c.accounts.map((a) => (
                    <tr key={a.id} className={a.isClosed ? 'closed' : undefined}>
                      <td>
                        {a.name}
                        {a.mask ? <span className="muted"> ••{a.mask}</span> : null}
                        {a.isClosed ? <span className="muted"> (closed)</span> : null}
                        {isUsd(a) ? null : <span className="muted small"> · {a.currency}, not in totals</span>}
                      </td>
                      <td>
                        {TYPE_LABEL[a.type] ?? a.type}
                        {a.subtype && a.subtype !== TYPE_LABEL[a.type]?.toLowerCase() ? <span className="muted small"> · {a.subtype}</span> : null}
                      </td>
                      <td className="num">
                        {formatCents(a.currentBalanceCents, a.currency)}
                        {!a.isClosed && a.currentBalanceCents === null && <div className="muted small">No balance from the bank</div>}
                        {!a.isClosed && isOldBalance(a, c) && (
                          <div className="muted small">as of {new Date(a.balanceAsOf!).toLocaleDateString('en-US', { dateStyle: 'medium' })}</div>
                        )}
                      </td>
                      <td className="num">
                        {a.type === 'credit' || a.type === 'loan'
                          ? formatCents(a.creditLimitCents, a.currency)
                          : formatCents(a.availableBalanceCents, a.currency)}
                      </td>
                      {mine && (
                        <td>
                          <ShareToggle name={a.name} shared={a.isShared} inherited={c.isShared} onChange={(next) => onShareAccount(a, next)} />
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </article>
        );
      })}
      {assets.length > 0 && (
        <article aria-labelledby="bank-assets" className="card bank">
          <div className="bank-head">
            <div>
              <h3 id="bank-assets">Savings and investments added by hand</h3>
              <div className="bank-meta muted small">
                <span>Private to you. No bank behind these, so you keep their balances up to date.</span>
              </div>
            </div>
            <button type="button" onClick={onEditAssets}>
              Edit on Profile
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Account</th>
                  <th scope="col">Type</th>
                  <th scope="col" className="num">
                    Balance
                  </th>
                </tr>
              </thead>
              <tbody>
                {assets.map((a) => (
                  <tr key={a.id}>
                    <td>{a.name}</td>
                    <td>{a.kind.charAt(0).toUpperCase() + a.kind.slice(1)}</td>
                    <td className="num">{formatCents(a.balanceCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </article>
      )}
    </section>
  );
}
