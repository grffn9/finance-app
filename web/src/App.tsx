import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, createApi, UnauthorizedError } from './api';
import { Brand, LoadingScreen } from './components/chrome';
import { Dashboard } from './components/Dashboard';
import { LoginForm } from './components/LoginForm';
import { MobileHome } from './components/MobileHome';
import { ProfileSetup } from './components/ProfileSetup';
import { ACCESS_LOGOUT_PATH, browser, servedByItsServer, signsInWithAccess } from './server';
import { KEYS, local, session } from './storage';
import type { AppConfig, ProfileData, SessionUser } from './types';

type Auth = { status: 'loading' } | { status: 'out'; message: string | null } | { status: 'in'; user: SessionUser };
type ProfileGate =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: ProfileData; config: AppConfig | null };
type ConnectionSettings = { serverUrl: string; token: string | null };

/**
 * Same-origin sessions use an HTTP-only cookie. A remote server needs its bearer token saved
 * locally because the Capacitor bundle and API have different origins.
 */
export function App() {
  const [connection, setConnection] = useState<ConnectionSettings>(savedConnection);
  const remote = isRemoteServer(connection.serverUrl);
  const [phone, setPhone] = useState(isPhoneOrNative);
  const showMobileHome = remote || phone;
  const api = useMemo(() => createApi(connection.token, undefined, connection.serverUrl), [connection]);
  const [auth, setAuth] = useState<Auth>(() => (signedOutHere() ? { status: 'out', message: null } : { status: 'loading' }));
  const [profileGate, setProfileGate] = useState<ProfileGate>({ status: 'loading' });
  const [profileLoadKey, setProfileLoadKey] = useState(0);

  useEffect(() => {
    const update = () => setPhone(isPhoneOrNative());
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  useEffect(() => {
    local.remove(KEYS.legacyApiKey); // the old API-key screen stored the key here
    local.remove(KEYS.sessionToken); // old token had no server URL bound to it
    let discarded = false;
    // Logged out in this browser: no tab may sign back in from whatever connection or cookie is left over.
    if (signedOutHere()) {
      setAuth({ status: 'out', message: null });
      return;
    }
    if (remote && !connection.token) {
      setAuth({ status: 'out', message: null });
      return;
    }
    api
      .getSession()
      .then(({ user }) => {
        if (discarded) return;
        if (!user) clearActiveConnectionIfCurrent(connection);
        setAuth(user ? { status: 'in', user } : { status: 'out', message: null });
      })
      .catch((err: unknown) => {
        if (discarded) return;
        if (err instanceof UnauthorizedError) {
          clearActiveConnectionIfCurrent(connection);
          setConnection((current) => ({ ...current, token: null }));
        }
        setAuth({ status: 'out', message: err instanceof UnauthorizedError ? null : errorText(err) });
      });
    return () => {
      discarded = true;
    };
    // Restore only once. Subsequent API changes come from an explicit login or logout.
  }, []);

  const logIn = useCallback(
    async (address: string, username: string, password: string) => {
      try {
        const nextUrl = normalizeServerUrl(address);
        local.set(KEYS.serverUrl, nextUrl);
        const nextRemote = isRemoteServer(nextUrl);
        const { user, token: nextToken } = await createApi(null, undefined, nextUrl).login(username, password);
        const active = { serverUrl: nextUrl, token: nextRemote ? nextToken : null };
        // One write commits the URL and auth mode together, even if another tab logs in.
        local.set(KEYS.activeConnection, JSON.stringify(active));
        local.remove(KEYS.legacyRemoteSession);
        local.remove(KEYS.signedOut);
        setConnection(active);
        setProfileGate({ status: 'loading' });
        setAuth({ status: 'in', user });
      } catch (err) {
        setAuth({ status: 'out', message: errorText(err) });
      }
    },
    [],
  );

  const logOut = useCallback(async () => {
    session.remove(KEYS.tab); // the next person starts on their own first page
    if (signsInWithAccess()) {
      local.remove(KEYS.userId);
      browser.open(ACCESS_LOGOUT_PATH);
      return;
    }
    // Recorded first, so a reload during the request already stays signed out.
    local.set(KEYS.signedOut, '1');
    try {
      await api.logout();
    } catch {
      // The session may already be gone; either way this browser is done with it.
    }
    clearActiveConnectionIfCurrent(connection);
    setConnection((current) => ({ ...current, token: null }));
    local.remove(KEYS.userId);
    setProfileGate({ status: 'loading' });
    setAuth({ status: 'out', message: null });
  }, [api, connection]);

  /** The server stopped recognising this session (it expired, or the account was removed). */
  const onUnauthorized = useCallback(() => {
    clearActiveConnectionIfCurrent(connection);
    setConnection((current) => ({ ...current, token: null }));
    setProfileGate({ status: 'loading' });
    setAuth({ status: 'out', message: 'Your session has ended. Please log in again.' });
  }, [connection]);

  useEffect(() => {
    if (auth.status !== 'in' || showMobileHome) return;
    let discarded = false;
    setProfileGate({ status: 'loading' });
    Promise.all([api.getProfile(), api.getConfig()])
      .then(([data, config]) => {
        if (!discarded) setProfileGate({ status: 'ready', data, config });
      })
      .catch((err: unknown) => {
        if (discarded) return;
        if (err instanceof UnauthorizedError) onUnauthorized();
        else setProfileGate({ status: 'error', message: errorText(err) });
      });
    return () => {
      discarded = true;
    };
  }, [api, auth, profileLoadKey, onUnauthorized, showMobileHome]);

  if (auth.status === 'loading') return <LoadingScreen />;
  if (auth.status === 'out' && signsInWithAccess()) {
    return (
      <main className="gate">
        <div className="card gate-card">
          <Brand />
          <p className="notice notice-warn" role="alert">
            {auth.message ?? "Couldn't sign you in. Reload the page to try again."}
          </p>
          <button type="button" className="primary" onClick={() => browser.reload()}>
            Reload
          </button>
        </div>
      </main>
    );
  }
  if (auth.status === 'out') return <LoginForm message={auth.message} serverUrl={servedByItsServer() ? null : (local.get(KEYS.serverUrl) ?? connection.serverUrl)} onSubmit={logIn} />;
  if (showMobileHome) return <MobileHome api={api} user={auth.user} onLogout={logOut} onUnauthorized={onUnauthorized} />;
  if (profileGate.status === 'loading') return <LoadingScreen />;
  if (profileGate.status === 'error') {
    return (
      <main className="gate">
        <div className="card gate-card">
          <Brand />
          <p className="notice notice-bad" role="alert">
            {profileGate.message}
          </p>
          <div className="row">
            <button type="button" className="primary" onClick={() => setProfileLoadKey((n) => n + 1)}>
              Try again
            </button>
            <button type="button" onClick={() => void logOut()}>
              Log out
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (profileGate.data.profile.setupCompletedAt === null) {
    return (
      <ProfileSetup
        api={api}
        user={auth.user}
        config={profileGate.config}
        initialData={profileGate.data}
        onComplete={(data) => setProfileGate({ status: 'ready', data, config: profileGate.config })}
        onLogout={logOut}
        onUnauthorized={onUnauthorized}
      />
    );
  }

  return (
    <Dashboard
      api={api}
      user={auth.user}
      profileData={profileGate.data}
      onProfileChanged={(change) => setProfileGate((prev) => (prev.status === 'ready' ? { ...prev, data: change(prev.data) } : prev))}
      onLogout={logOut}
      onUnauthorized={onUnauthorized}
    />
  );
}

function normalizeServerUrl(value: string): string {
  if (!value.trim()) return '';
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ApiError(0, 'Enter a valid server URL starting with http:// or https://.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ApiError(0, 'Enter a server URL starting with http:// or https://, without credentials or a query.');
  }
  // URL.search/hash are empty for a trailing bare "?" or "#", but href keeps them.
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/+$/, '');
}

function isRemoteServer(serverUrl: string): boolean {
  try {
    return Boolean(serverUrl && new URL(serverUrl).origin !== window.location.origin);
  } catch {
    return false;
  }
}

function savedConnection(): ConnectionSettings {
  // An address saved from when the website still asked for one would leave no way to change it.
  if (servedByItsServer()) return { serverUrl: '', token: null };
  for (const key of [KEYS.activeConnection, KEYS.legacyRemoteSession]) {
    const raw = local.get(key);
    if (!raw) continue;
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value === 'object' && value !== null && 'serverUrl' in value && 'token' in value &&
          typeof value.serverUrl === 'string' && (value.token === null || (typeof value.token === 'string' && value.token.length > 0)) &&
          normalizeServerUrl(value.serverUrl) === value.serverUrl) {
        if (key === KEYS.legacyRemoteSession) {
          local.set(KEYS.activeConnection, JSON.stringify(value));
          local.remove(KEYS.legacyRemoteSession);
        }
        return { serverUrl: value.serverUrl, token: value.token };
      }
    } catch {
      // An invalid saved session cannot be used for authentication.
    }
    local.remove(key);
  }
  return { serverUrl: local.get(KEYS.serverUrl) ?? '', token: null };
}

/** Only clear the connection this tab used; another tab may have signed in elsewhere since. */
function clearActiveConnectionIfCurrent(connection: ConnectionSettings): void {
  const raw = local.get(KEYS.activeConnection);
  if (!raw) return;
  try {
    const saved: unknown = JSON.parse(raw);
    if (typeof saved === 'object' && saved !== null && 'serverUrl' in saved && 'token' in saved &&
        saved.serverUrl === connection.serverUrl && saved.token === connection.token) {
      local.remove(KEYS.activeConnection);
    }
  } catch {
    local.remove(KEYS.activeConnection);
  }
}

function signedOutHere(): boolean {
  // A mark left from when this site had its own login form would keep them out for good.
  return !signsInWithAccess() && local.get(KEYS.signedOut) !== null;
}

function isPhoneOrNative(): boolean {
  const capacitor = (window as Window & { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return capacitor?.isNativePlatform?.() === true || window.innerWidth <= 767;
}

function errorText(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}
