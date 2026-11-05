import { useCallback, useEffect, useMemo, useState } from 'react';
import { type Api, UnauthorizedError } from '../api';
import { isOAuthReturn, type LinkSession, linkSession, openPlaidLink } from '../plaid';
import { KEYS, local } from '../storage';
import { summarize } from '../summarize';
import type { AppConfig, Connection, DebtsResponse, User } from '../types';
import { AccountsByBank } from './AccountsByBank';
import { DebtsList } from './DebtsList';
import { SummaryCards } from './SummaryCards';

interface Data {
  connections: Connection[];
  debts: DebtsResponse;
}

export function Dashboard({ api, onUnauthorized }: { api: Api; onUnauthorized: () => void }) {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [users, setUsers] = useState<User[] | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);

  /**
   * Runs an API action and reports whether it succeeded. A rejected key returns to the key
   * screen; any other failure shows the banner.
   */
  const run = useCallback(
    async (action: () => Promise<void>): Promise<boolean> => {
      try {
        await action();
        return true;
      } catch (err) {
        if (err instanceof UnauthorizedError) onUnauthorized();
        else setError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [onUnauthorized],
  );

  const reload = useCallback(
    async (id: string) => {
      const [connections, debts] = await Promise.all([api.getConnections(id), api.getDebts(id)]);
      setData({ connections, debts });
    },
    [api],
  );

  /** Opens Plaid Link for a session; on success saves the new bank (or finishes re-auth) and refreshes. */
  const launchLink = useCallback(
    (s: LinkSession, receivedRedirectUri?: string) =>
      openPlaidLink({
        token: s.linkToken,
        receivedRedirectUri,
        onSuccess: (publicToken) =>
          void run(async () => {
            linkSession.clear();
            if (receivedRedirectUri) window.history.replaceState(null, '', window.location.pathname);
            if (s.connectionId) await api.completeReauth(s.connectionId, s.userId);
            else await api.exchangePublicToken(s.userId, publicToken);
            await reload(s.userId);
          }),
        onExit: (message) => {
          if (message) setError(message);
        },
      }),
    [api, reload, run],
  );

  const startLink = (connectionId?: string) =>
    run(async () => {
      const { linkToken } = await api.createLinkToken(userId!, connectionId);
      const s: LinkSession = { linkToken, connectionId: connectionId ?? null, userId: userId! };
      linkSession.save(s); // needed if an OAuth bank redirects the whole page away and back
      launchLink(s);
    });

  useEffect(() => {
    void run(async () => {
      const [cfg, list] = await Promise.all([api.getConfig(), api.getUsers()]);
      setConfig(cfg);
      setUsers(list);

      // Back from an OAuth bank (Schwab, Capital One): resume the Link flow we started.
      if (isOAuthReturn()) {
        const saved = linkSession.load();
        if (saved && list.some((u) => u.id === saved.userId)) {
          setUserId(saved.userId);
          launchLink(saved, window.location.href);
          return;
        }
        window.history.replaceState(null, '', window.location.pathname);
        setError('The bank sign-in could not be finished. Please start again with “Connect a bank”.');
      }

      const remembered = local.get(KEYS.userId);
      setUserId(list.find((u) => u.id === remembered)?.id ?? list[0]?.id ?? null);
    });
    // Runs once per API key. launchLink only changes when api does, so it's left out on purpose.
  }, [api, run]);

  useEffect(() => {
    if (!userId) return;
    setData(null);
    void run(() => reload(userId));
  }, [userId, reload, run]);

  const summary = useMemo(() => (data ? summarize(data.connections, data.debts) : null), [data]);

  function pickUser(id: string) {
    local.set(KEYS.userId, id);
    setError(null);
    setUserId(id);
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <h1>Household finances</h1>
          {config?.plaid && config.plaid.environment !== 'production' && (
            <span className="pill">{config.plaid.environment}</span>
          )}
        </div>
        <div className="topbar-actions">
          {users && users.length > 0 && (
            <label className="field-inline">
              <span>Viewing</span>
              <select value={userId ?? ''} onChange={(e) => pickUser(e.target.value)}>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.displayName}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            className="primary"
            disabled={!config?.plaid || !userId}
            title={config && !config.plaid ? 'Plaid is not configured on the server (PLAID_CLIENT_ID / PLAID_SECRET).' : undefined}
            onClick={() => void startLink()}
          >
            Connect a bank
          </button>
        </div>
      </header>

      <main className="content">
        {error && (
          <div role="alert" className="notice notice-bad">
            <span>{error}</span>
            <button type="button" className="link" onClick={() => setError(null)}>
              Dismiss
            </button>
          </div>
        )}

        {users && users.length === 0 && (
          <div className="card empty">
            <p>No users yet. Create one from the project folder:</p>
            <pre>npm run user:create -- "Alex"</pre>
          </div>
        )}

        {userId && !data && !error && <p className="muted">Loading…</p>}

        {data && summary && (
          <>
            <SummaryCards summary={summary} />
            <DebtsList
              debts={data.debts.debts}
              onSaveTerms={(d, terms) =>
                run(async () => {
                  await api.saveDebtTerms(d.accountId, userId!, terms);
                  await reload(userId!);
                })
              }
            />
            <AccountsByBank
              connections={data.connections}
              onSync={(c) =>
                run(async () => {
                  try {
                    await api.syncConnection(c.id, userId!);
                  } finally {
                    // A failed sync still updates status/lastSyncError, so always refresh.
                    await reload(userId!).catch(() => undefined);
                  }
                })
              }
              onReconnect={(c) => startLink(c.id)}
              onRemove={(c) =>
                run(async () => {
                  await api.removeConnection(c.id, userId!);
                  await reload(userId!);
                })
              }
            />
          </>
        )}
      </main>
    </div>
  );
}
