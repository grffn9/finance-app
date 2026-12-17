import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, createApi, UnauthorizedError } from './api';
import { Dashboard } from './components/Dashboard';
import { LoginForm } from './components/LoginForm';
import { ProfileSetup } from './components/ProfileSetup';
import { KEYS, local } from './storage';
import type { AppConfig, ProfileData, SessionUser } from './types';

type Auth = { status: 'loading' } | { status: 'out'; message: string | null } | { status: 'in'; user: SessionUser };
type ProfileGate =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: ProfileData; config: AppConfig | null };

/**
 * Login state lives on the server: the browser holds only an HTTP-only session cookie, so a reload
 * asks the server who is signed in instead of remembering anything itself.
 */
export function App() {
  const api = useMemo(() => createApi(), []);
  const [auth, setAuth] = useState<Auth>({ status: 'loading' });
  const [profileGate, setProfileGate] = useState<ProfileGate>({ status: 'loading' });
  const [profileLoadKey, setProfileLoadKey] = useState(0);

  useEffect(() => {
    local.remove(KEYS.legacyApiKey); // the old API-key screen stored the key here
    let discarded = false;
    api
      .getSession()
      .then(({ user }) => {
        if (!discarded) setAuth(user ? { status: 'in', user } : { status: 'out', message: null });
      })
      .catch((err: unknown) => {
        if (discarded) return;
        setAuth({ status: 'out', message: err instanceof UnauthorizedError ? null : errorText(err) });
      });
    return () => {
      discarded = true;
    };
  }, [api]);

  const logIn = useCallback(
    async (username: string, password: string) => {
      try {
        const { user } = await api.login(username, password);
        setProfileGate({ status: 'loading' });
        setAuth({ status: 'in', user });
      } catch (err) {
        setAuth({ status: 'out', message: errorText(err) });
      }
    },
    [api],
  );

  const logOut = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // The session may already be gone; either way this browser is done with it.
    }
    local.remove(KEYS.userId);
    setProfileGate({ status: 'loading' });
    setAuth({ status: 'out', message: null });
  }, [api]);

  /** The server stopped recognising this session (it expired, or the account was removed). */
  const onUnauthorized = useCallback(() => {
    setProfileGate({ status: 'loading' });
    setAuth({ status: 'out', message: 'Your session has ended. Please log in again.' });
  }, []);

  useEffect(() => {
    if (auth.status !== 'in') return;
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
  }, [api, auth, profileLoadKey, onUnauthorized]);

  if (auth.status === 'loading') return <p className="muted gate">Loading…</p>;
  if (auth.status === 'out') return <LoginForm message={auth.message} onSubmit={logIn} />;
  if (profileGate.status === 'loading') return <p className="muted gate">Loading…</p>;
  if (profileGate.status === 'error') {
    return (
      <main className="gate">
        <div className="card gate-card">
          <h1>Household finances</h1>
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
      onProfileChanged={(data) => setProfileGate((prev) => (prev.status === 'ready' ? { ...prev, data } : prev))}
      onLogout={logOut}
      onUnauthorized={onUnauthorized}
    />
  );
}

function errorText(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}
