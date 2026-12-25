import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type Api, UnauthorizedError } from '../api';
import { SimulationPage } from '../simulation/SimulationPage';
import type { SimulationView } from '../simulation/types';
import { refreshingPlansAfterChanges, usePayoffPlans } from '../payoffPlans';
import { clearOAuthReturn, isOAuthReturn, type LinkSession, linkSession, openPlaidLink } from '../plaid';
import { signsInWithAccess } from '../server';
import { KEYS, local, session } from '../storage';
import { summarize } from '../summarize';
import type { AppConfig, Connection, DebtsResponse, ProfileData, SessionUser, User } from '../types';
import { AccountsByBank } from './AccountsByBank';
import { BillsPage } from './BillsPage';
import { Brand, PageHeader, PageSkeleton } from './chrome';
import { DebtPayoffPage } from './DebtPayoffPage';
import { DebtsList } from './DebtsList';
import { Icon, type IconName } from './icons';
import { MembersPage } from './MembersPage';
import { PlanPage } from './plan/PlanPage';
import { usePlan } from './plan/usePlan';
import { ProfilePage } from './ProfilePage';
import { SpendingPage } from './SpendingPage';
import { SummaryCards } from './SummaryCards';

type Tab = 'plan' | 'accounts' | 'spending' | 'bills' | 'payoff' | 'simulation' | 'profile' | 'members';
const TABS: ReadonlyArray<readonly [Tab, string]> = [
  ['plan', 'Our plan'],
  ['accounts', 'Accounts'],
  ['spending', 'Spending'],
  ['bills', 'Bills'],
  ['payoff', 'Debt Payoff'],
  ['simulation', 'Simulation'],
  ['profile', 'Profile'],
  ['members', 'Members'],
];
const TAB_ICONS: Record<Tab, IconName> = {
  plan: 'plan', accounts: 'accounts', spending: 'spending', bills: 'bills', payoff: 'payoff', simulation: 'simulation', profile: 'profile', members: 'members',
};
/** Admins only: the server refuses everyone else too. */
const tabsFor = (user: SessionUser) => TABS.filter(([id]) => id !== 'members' || (user.isAdmin && !signsInWithAccess()));

/**
 * The "Viewing" choice that shows the signed-in member's records plus what other members shared. The
 * other choices are one member each: all of your own, or only what someone else shared.
 */
const HOUSEHOLD = 'household';

const validTab = (user: SessionUser, saved: string | null): Tab | null => (tabsFor(user).some(([id]) => id === saved) ? (saved as Tab) : null);

interface Data {
  connections: Connection[];
  debts: DebtsResponse;
}

interface DashboardProps {
  api: Api;
  /** Who is signed in. */
  user: SessionUser;
  profileData?: ProfileData | null;
  onProfileChanged?: (change: (prev: ProfileData) => ProfileData) => void;
  onLogout: () => void;
  /** The server no longer recognises this session; the app returns to the login form. */
  onUnauthorized: () => void;
}

export function Dashboard({ api: baseApi, user: me, profileData: externalProfile, onProfileChanged, onLogout, onUnauthorized }: DashboardProps) {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [users, setUsers] = useState<User[] | null>(null);
  /** A member's id, or HOUSEHOLD. */
  const [userId, setUserId] = useState<string | null>(null);
  const [data, setData] = useState<Data | null>(null);
  const [localProfile, setLocalProfile] = useState<ProfileData | null>(externalProfile ?? null);
  const [simView, setSimView] = useState<SimulationView | null>(null);
  const [linkRevision, setLinkRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** Picked in this browser tab, so a reload stays on the same page. */
  const [picked, setPicked] = useState<Tab | null>(() => validTab(me, session.get(KEYS.tab)));
  const plan = usePlan(baseApi, onUnauthorized);
  const refreshPlan = plan.refresh;
  /** Null while it isn't known yet whether to open on the plan: active members do, everyone else on the page they last used. */
  const tab: Tab | null = picked ?? (plan.openedActive === null ? null : plan.openedActive ? 'plan' : (validTab(me, local.get(KEYS.tab)) ?? 'accounts'));
  const payoff = usePayoffPlans(baseApi, onUnauthorized);
  const refreshPlans = payoff.refresh;
  /** Every page gets an API whose plan-changing calls also refresh the Debt Payoff plans. */
  const api = useMemo(() => refreshingPlansAfterChanges(baseApi, () => refreshPlans()), [baseApi, refreshPlans]);

  const profileData = externalProfile ?? localProfile;
  const updateProfileData = useCallback(
    (change: (prev: ProfileData) => ProfileData) => {
      setLocalProfile((prev) => prev && change(prev));
      onProfileChanged?.(change);
    },
    [onProfileChanged],
  );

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
   * Loads a member's data, or the household's. A response is dropped if another reload started after
   * it or a different view is now selected, so a slow request can never replace newer data. The
   * server leaves out whatever the signed-in member may not see.
   */
  const reload = useCallback(
    async (id: string) => {
      const generation = ++reloadGeneration.current;
      const [connections, debts] = await Promise.all(
        id === HOUSEHOLD ? [api.getHouseholdConnections(), api.getHouseholdDebts()] : [api.getConnections(id), api.getDebts(id)],
      );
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
            if (receivedRedirectUri) clearOAuthReturn();
            if (s.connectionId) await api.completeReauth(s.connectionId, s.userId);
            else await api.exchangePublicToken(s.userId, publicToken);
            setLinkRevision((n) => n + 1);
            void refreshPlan();
            await reload(activeUser.current ?? s.userId);
          }),
        onExit: (message) => {
          linkSession.clear();
          if (receivedRedirectUri) clearOAuthReturn();
          if (message) setError(message);
        },
      }),
    [api, reload, refreshPlan, run],
  );

  /** Banks are always linked for the signed-in member, whoever's data is on screen. */
  const startLink = (connectionId?: string) =>
    run(async () => {
      const { linkToken } = await api.createLinkToken(me.id, connectionId);
      const s: LinkSession = { linkToken, connectionId: connectionId ?? null, userId: me.id };
      linkSession.save(s); // needed if an OAuth bank redirects the whole page away and back
      if (isOAuthReturn()) clearOAuthReturn(); // an earlier return doesn't belong to this new link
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

        // Back from an OAuth bank: resume the Link flow we started.
        if (isOAuthReturn()) {
          const saved = linkSession.load();
          if (saved && saved.userId === me.id) {
            selectUser(saved.userId);
            launchLink(saved, window.location.href);
            return;
          }
          clearOAuthReturn();
          setError('The bank sign-in could not be finished. Please start again with “Connect a bank”.');
        }

        const remembered = local.get(KEYS.userId);
        if (remembered === HOUSEHOLD && list.length > 0) selectUser(HOUSEHOLD);
        else selectUser((list.find((u) => u.id === remembered) ?? list.find((u) => u.id === me.id) ?? list[0])?.id ?? null);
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

  /** Reloads what Accounts shows after another page changed a debt. The view may have changed while that was being saved. */
  const reloadAccounts = () => {
    const id = activeUser.current;
    if (id) void run(() => reload(id));
  };

  /** Owners only (the server refuses anyone else): shares a bank or an account/debt, then refreshes. */
  const shareConnection = (connectionId: string, isShared: boolean) => saveThenRefresh(() => api.setConnectionSharing(connectionId, isShared));
  const shareAccount = (accountId: string, isShared: boolean) => saveThenRefresh(() => api.setAccountSharing(accountId, isShared));

  /** Accounts the signed-in member added by hand: theirs alone, so never part of another member's view. */
  const assets = useMemo(
    () => (userId === me.id || userId === HOUSEHOLD ? (profileData?.accounts ?? []) : []),
    [profileData, userId, me.id],
  );
  const summary = useMemo(() => (data ? summarize(data.connections, data.debts, assets) : null), [data, assets]);
  const viewing = users?.find((u) => u.id === userId);

  function pickTab(next: Tab) {
    local.set(KEYS.tab, next);
    session.set(KEYS.tab, next);
    setError(null);
    setPicked(next);
    if (next === 'plan') void refreshPlan(); // other pages change what it is made of
    document.documentElement.scrollTop = 0; // a new page starts at its top
  }

  const tabLabel = TABS.find(([id]) => id === tab)?.[1];
  useEffect(() => {
    const before = document.title;
    if (tabLabel) document.title = `${tabLabel} · Household Finances`;
    return () => {
      document.title = before;
    };
  }, [tabLabel]);

  function pickUser(id: string) {
    local.set(KEYS.userId, id);
    setError(null);
    selectUser(id);
  }

  useEffect(() => {
    if (externalProfile !== undefined) return;
    let discarded = false;
    api.getProfile().then(
      (p) => !discarded && setLocalProfile(p),
      (err: unknown) => {
        if (!discarded && err instanceof UnauthorizedError) onUnauthorized();
      },
    );
    return () => {
      discarded = true;
    };
  }, [api, externalProfile, onUnauthorized]);

  // Preloads the Simulation page. Dropped while that page is open, because saving there makes it old;
  // leaving the page loads it again.
  const onSimulation = tab === 'simulation';
  useEffect(() => {
    let discarded = false;
    setSimView(null);
    if (onSimulation) return;
    api.getSimulation().then(
      (v) => !discarded && setSimView(v),
      () => {
        // SimulationPage handles surface errors if the user opens the Simulation tab.
      },
    );
    return () => {
      discarded = true;
    };
  }, [api, profileData, data, onSimulation]);

  return (
    <div className="app">
      <header className="sidebar">
        <Brand>
          {config?.plaid && config.plaid.environment !== 'production' && (
            <span className="env-tag">{config.plaid.environment}</span>
          )}
        </Brand>
        <div role="tablist" aria-label="Sections" className="nav">
          {tabsFor(me).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className="nav-item"
              // Debt Payoff opens once its plans are loaded, so it never shows a stale or empty plan.
              disabled={id === 'payoff' && !payoff.ready}
              onClick={() => pickTab(id)}
            >
              <Icon name={TAB_ICONS[id]} />
              {label}
            </button>
          ))}
        </div>
        <div className="sidebar-foot">
          <button
            type="button"
            className="sidebar-connect"
            disabled={!config?.plaid}
            title={config && !config.plaid ? 'Plaid is not configured on the server (PLAID_CLIENT_ID / PLAID_SECRET).' : undefined}
            onClick={() => void startLink()}
          >
            <Icon name="plus" size={16} />
            Connect a bank
          </button>
          <div className="sidebar-user">
            <span className="avatar" aria-hidden="true">{me.displayName.slice(0, 1).toUpperCase()}</span>
            <span className="signed-in">Signed in as {me.displayName}</span>
            <button type="button" className="sidebar-logout" onClick={onLogout}>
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

        {tab === null && <PageSkeleton />}

        {tab === 'plan' && (
          <>
            <PageHeader title="Our plan" description="What is safe to spend, and what to do with this paycheck. Everyone in the plan sees the same page." />
            <PlanPage
              api={api}
              meId={me.id}
              plan={plan}
              onUnauthorized={onUnauthorized}
              onAccountsChanged={() => {
                setLinkRevision((n) => n + 1);
                if (userId) void run(() => reload(userId));
              }}
            />
          </>
        )}

        {tab === 'simulation' && <SimulationPage api={api} initialView={simView} onError={handleError} />}

        {tab === 'profile' && (
          profileData ? (
            <ProfilePage
              api={api}
              user={me}
              config={config}
              profileData={profileData}
              linkRevision={linkRevision}
              onProfileChanged={updateProfileData}
              onStartLink={() => startLink()}
              onDebtsChanged={async () => {
                setLinkRevision((n) => n + 1);
                await reload(activeUser.current ?? me.id);
              }}
              onError={handleError}
            />
          ) : (
            <PageSkeleton />
          )
        )}

        {tab === 'members' && me.isAdmin && !signsInWithAccess() && <MembersPage api={api} onError={handleError} onChanged={refreshUsers} />}

        {tab === 'spending' && (
          <SpendingPage
            api={api}
            me={me}
            profileData={profileData}
            refreshKey={linkRevision}
            onDebtsChanged={reloadAccounts}
            onError={handleError}
          />
        )}

        {tab === 'bills' && <BillsPage api={api} me={me} refreshKey={linkRevision} onError={handleError} />}

        {tab === 'payoff' && (
          <DebtPayoffPage
            api={api}
            me={me}
            plans={payoff.plans}
            errors={payoff.errors}
            refresh={refreshPlans}
            profileData={profileData}
            refreshKey={linkRevision}
            onDebtsChanged={reloadAccounts}
            onError={handleError}
          />
        )}

        {tab === 'accounts' && (
          <PageHeader
            title="Accounts"
            description={
              userId === HOUSEHOLD
                ? 'Household: your own accounts and debts plus what other members have shared. Totals count only these.'
                : userId !== null && userId !== me.id && viewing
                  ? `Only what ${viewing.displayName} has shared with the household.`
                  : 'Your accounts and debts. They are private to you until you share them with the household.'
            }
          >
            {users && users.length > 0 && (
              <label className="field-inline">
                <span>Viewing</span>
                <select value={userId ?? ''} onChange={(e) => pickUser(e.target.value)}>
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.displayName}
                    </option>
                  ))}
                  <option value={HOUSEHOLD}>Household</option>
                </select>
              </label>
            )}
          </PageHeader>
        )}

        {tab === 'accounts' && users && users.length === 0 && (
          <div className="card empty">
            <p>No users yet. Create one from the project folder:</p>
            <pre>npm run user:create -- "Alex"</pre>
          </div>
        )}

        {tab === 'accounts' && userId && !data && !error && <PageSkeleton />}

        {tab === 'accounts' && data && summary && (
          <>
            <SummaryCards summary={summary} />
            <DebtsList
              debts={data.debts.debts}
              meId={me.id}
              onSaveTerms={(d, terms) => saveThenRefresh(() => api.saveDebtTerms(d.accountId, me.id, terms))}
              onAddDebt={(debt) => saveThenRefresh(() => api.addManualDebt(me.id, debt))}
              onUpdateBalance={(d, balanceCents) => saveThenRefresh(() => api.updateManualDebt(d.accountId, me.id, { balanceCents }))}
              onDelete={(d) => saveThenRefresh(() => api.deleteManualDebt(d.accountId, me.id))}
              onShare={(d, isShared) => shareAccount(d.accountId, isShared)}
            />
            <AccountsByBank
              connections={data.connections}
              assets={assets}
              onEditAssets={() => pickTab('profile')}
              meId={me.id}
              onShareConnection={(c, isShared) => shareConnection(c.id, isShared)}
              onShareAccount={(a, isShared) => shareAccount(a.id, isShared)}
              onSync={(c) =>
                run(async () => {
                  let syncError: unknown = null;
                  try {
                    await api.syncConnection(c.id, me.id);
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
                  await api.removeConnection(c.id, me.id);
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
