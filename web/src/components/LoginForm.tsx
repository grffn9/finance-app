import { type FormEvent, useState } from 'react';

/** The sign-in screen: each person has their own username and password. */
export function LoginForm({ message, onSubmit }: { message: string | null; onSubmit: (username: string, password: string) => Promise<void> }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !username.trim() || !password) return;
    setBusy(true);
    try {
      await onSubmit(username.trim(), password);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="gate">
      <form className="card gate-card" onSubmit={submit} aria-label="Log in">
        <h1>Household finances</h1>
        <p className="muted">Log in with your own username and password.</p>
        {message && (
          <p className="notice notice-warn" role="alert">
            {message}
          </p>
        )}
        <label className="field">
          <span>Username</span>
          <input type="text" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
        </label>
        <label className="field">
          <span>Password</span>
          <input type="password" name="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button type="submit" className="primary" disabled={busy || !username.trim() || !password}>
          {busy ? 'Logging in…' : 'Log in'}
        </button>
      </form>
    </main>
  );
}
