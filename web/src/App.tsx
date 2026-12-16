import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, createApi, UnauthorizedError } from './api';
import { Dashboard } from './components/Dashboard';
import { LoginForm } from './components/LoginForm';
import { KEYS, local } from './storage';
import type { SessionUser } from './types';

type Auth = { status: 'loading' } | { status: 'out'; message: string | null } | { status: 'in'; user: SessionUser };

/**
 * Login state lives on the server: the browser holds only an HTTP-only session cookie, so a reload
 * asks the server who is signed in instead of remembering anything itself.
 */
export function App() {
  const api = useMemo(() => createApi(), []);
  const [auth, setAuth] = useState<Auth>({ status: 'loading' });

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
    setAuth({ status: 'out', message: null });
  }, [api]);

  /** The server stopped recognising this session (it expired, or the account was removed). */
  const onUnauthorized = useCallback(() => {
    setAuth({ status: 'out', message: 'Your session has ended. Please log in again.' });
  }, []);

  if (auth.status === 'loading') return <p className="muted gate">Loading…</p>;
  if (auth.status === 'out') return <LoginForm message={auth.message} onSubmit={logIn} />;
  return <Dashboard api={api} user={auth.user} onLogout={logOut} onUnauthorized={onUnauthorized} />;
}

function errorText(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}
