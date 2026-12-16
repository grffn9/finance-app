import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type Api, UnauthorizedError } from '../api';
import { SimulationPage } from '../simulation/SimulationPage';
import { isOAuthReturn, type LinkSession, linkSession, openPlaidLink } from '../plaid';
import { KEYS, local } from '../storage';
import { summarize } from '../summarize';
import type { AppConfig, Connection, DebtsResponse, SessionUser, User } from '../types';
import { AccountsByBank } from './AccountsByBank';
import { DebtsList } from './DebtsList';
import { MembersPage } from './MembersPage';
import { SummaryCards } from './SummaryCards';

type Tab = 'accounts' | 'spending' | 'simulation' | 'members';
const TABS: ReadonlyArray<readonly [Tab, string]> = [
  ['accounts', 'Accounts'],
  ['spending', 'Spending'],
  ['simulation', 'Simulation'],
  ['members', 'Members'],
];
/** Admins only: the server refuses everyone else too. */
const tabsFor = (user: SessionUser) => TABS.filter(([id]) => id !== 'members' || user.isAdmin);

function savedTab(user: SessionUser): Tab {
  const saved = local.get(KEYS.tab);
  return tabsFor(user).some(([id]) => id === saved) ? (saved as Tab) : 'accounts';
}

interface Data {
  connections: Connection[];
  debts: DebtsResponse;
}

interface DashboardProps {
  api: Api;
  /** Who is signed in. */
  user: SessionUser;
  onLogout: () => void;
  /** The server no longer recognises this session; the app returns to the login form. */
  onUnauthorized: () => void;
}

export function Dashboard({ api, user: me, onLogout, onUnauthorized }: DashboardProps) {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [users, setUsers] = useState<User[] | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(() => savedTab(me));

  /** The user whose data should be on screen, readable from async callbacks without going stale. */
  const activeUser = useRef<string | null>(null);
  /** Bumped on every reload so only the newest response is applied. */
  const reloadGeneration = useRef(0);

  /** A session the server no longer accepts returns to the login form; any other failure shows the banner. */
  const handleError = useCallback(
    (err: unknown) => {
      if (err instanceof UnauthorizedError) onUnauthorized();
      else setError(err instanceof Error ? err.message : String(err));
    },
    [onUnauthorized],
  );

  /** Runs an API action and reports whether it succeeded. */
  const run = useCallback(
    async (action: () => Promise<void>): Promise<boolean> => {
      try {
        await action();
        return true;
      } catch (err) {
        handleError(err);
        return false;
      }
    },
    [handleError],
  );

  /**
   * Loads a user's data. A response is dropped if another reload started after it or a different
   * user is now selected, so a slow request can never replace newer data.
   */
  const reload = useCallback(
    async (id: string) => {
      const generation = ++reloadGeneration.current;
      const [connections, debts] = await Promise.all([api.getConnections(id), api.getDebts(id)]);
      if (generation !== reloadGeneration.current || id !== activeUser.current) return;
      setData({ connections, debts });
    },
    [api],
  );

  const selectUser = useCallback((id: string | null) => {
    activeUser.current = id;
    setUserId(id);
  }, []);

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
    // StrictMode (and a changed key) discards this run via the cleanup below. A discarded run
    // must not touch state or launch Link, or an OAuth return would open Plaid twice.
    let discarded = false;
    void (async () => {
      try {
        const [cfg, list] = await Promise.all([api.getConfig(), api.getUsers()]);
        if (discarded) return;
        setConfig(cfg);
        setUsers(list);

        // Back from an OAuth bank (Schwab, Capital One): resume the Link flow we started.
        if (isOAuthReturn()) {
          const saved = linkSession.load();
          if (saved && list.some((u) => u.id === saved.userId)) {
            selectUser(saved.userId);
            launchLink(saved, window.location.href);
            return;
          }
          window.history.replaceState(null, '', window.location.pathname);
          setError('The bank sign-in could not be finished. Please start again with “Connect a bank”.');
        }

        const remembered = local.get(KEYS.userId);
        selectUser((list.find((u) => u.id === remembered) ?? list.find((u) => u.id === me.id) ?? list[0])?.id ?? null);
      } catch (err) {
        if (!discarded) handleError(err);
      }
    })();
    return () => {
      discarded = true;
    };
    // Runs once per sign-in. launchLink only changes when api does, so it's left out on purpose.
  }, [api, handleError, selectUser, me.id]);

  /** After an admin adds someone, so they appear in the Viewing list. */
  const refreshUsers = useCallback(() => {
    api.getUsers().then(setUsers, handleError);
  }, [api, handleError]);

  useEffect(() => {
    if (!userId) return;
    setData(null);
    void run(() => reload(userId));
  }, [userId, reload, run]);

  /**
   * Saves a change, then refreshes. Reports whether the save worked: a refresh that fails afterwards
   * is shown as an error but doesn't make the form act as though the save failed, which would
   * invite a retry that adds the same debt twice.
   */
  const saveThenRefresh = useCallback(
    async (save: () => Promise<unknown>): Promise<boolean> => {
      const saved = await run(async () => {
        await save();
      });
      if (saved && userId) await run(() => reload(userId));
      return saved;
    },
    [run, reload, userId],
  );

  const summary = useMemo(() => (data ? summarize(data.connections, data.debts) : null), [data]);

  function pickTab(next: Tab) {
    local.set(KEYS.tab, next);
    setError(null);
    setTab(next);
  }

  function pickUser(id: string) {
    local.set(KEYS.userId, id);
    setError(null);
    selectUser(id);
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <h1>Household finances</h1>
            {config?.plaid && config.plaid.environment !== 'production' && (
              <span className="pill">{config.plaid.environment}</span>
            )}
          </div>
          <div role="tablist" aria-label="Sections" className="tabs">
            {tabsFor(me).map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} className="tab" onClick={() => pickTab(id)}>
                {label}
              </button>
            ))}
          </div>
          <div className="topbar-actions">
            {tab === 'accounts' && users && users.length > 0 && (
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
            <span className="muted signed-in">Signed in as {me.displayName}</span>
            <button type="button" onClick={onLogout}>
              Log out
            </button>
          </div>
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

        {tab === 'simulation' && <SimulationPage api={api} onError={handleError} />}

        {tab === 'members' && me.isAdmin && <MembersPage api={api} onError={handleError} onChanged={refreshUsers} />}

        {tab === 'spending' && (
          <section aria-labelledby="spending-heading" className="card empty">
            <h2 id="spending-heading">Spending</h2>
            <p className="muted">Weekly and monthly category targets will show up here. They are not built yet.</p>
          </section>
        )}

        {tab === 'accounts' && users && users.length === 0 && (
          <div className="card empty">
            <p>No users yet. Create one from the project folder:</p>
            <pre>npm run user:create -- "Alex"</pre>
          </div>
        )}

        {tab === 'accounts' && userId && !data && !error && <p className="muted">Loading…</p>}

        {tab === 'accounts' && data && summary && (
          <>
            <SummaryCards summary={summary} />
            <DebtsList
              debts={data.debts.debts}
              onSaveTerms={(d, terms) => saveThenRefresh(() => api.saveDebtTerms(d.accountId, userId!, terms))}
              onAddDebt={(debt) => saveThenRefresh(() => api.addManualDebt(userId!, debt))}
              onUpdateBalance={(d, balanceCents) => saveThenRefresh(() => api.updateManualDebt(d.accountId, userId!, { balanceCents }))}
              onDelete={(d) => saveThenRefresh(() => api.deleteManualDebt(d.accountId, userId!))}
            />
            <AccountsByBank
              connections={data.connections}
              onSync={(c) =>
                run(async () => {
                  let syncError: unknown = null;
                  try {
                    await api.syncConnection(c.id, userId!);
                  } catch (err) {
                    if (err instanceof UnauthorizedError) throw err;
                    syncError = err;
                  }
                  // Refresh either way: a failed sync still updates status and lastSyncError.
                  try {
                    await reload(userId!);
                  } catch (err) {
                    // Report the refresh failure unless there's a sync error to report instead.
                    if (err instanceof UnauthorizedError || syncError === null) throw err;
                  }
                  if (syncError !== null) throw syncError;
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
