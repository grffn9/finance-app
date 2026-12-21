import { type FormEvent, useState } from 'react';
import { Brand } from './chrome';
import { Icon, type IconName } from './icons';

const POINTS: ReadonlyArray<readonly [IconName, string, string]> = [
  ['accounts', 'Every balance in one place', 'Banks, cards, loans and accounts you add by hand.'],
  ['payoff', 'A payoff plan that keeps up', 'What to pay on each debt this month, rebuilt from today’s balances.'],
  ['lock', 'Private until you share', 'It runs on your household’s own server, and you choose what others see.'],
];

/** The sign-in screen: each person has their own username and password. `serverUrl` is null on the website, which already knows its server. */
export function LoginForm({ message, serverUrl, onSubmit }: { message: string | null; serverUrl: string | null; onSubmit: (serverUrl: string, username: string, password: string) => Promise<void> }) {
  const [address, setAddress] = useState(serverUrl ?? '');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !username.trim() || !password) return;
    setBusy(true);
    try {
      await onSubmit(address.trim(), username.trim(), password);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <section className="login-story" aria-label="About this app">
        <div>
          <p className="login-headline">Know what you owe, and what to do about it.</p>
          <ul>
            {POINTS.map(([icon, title, text]) => (
              <li key={icon}>
                <Icon name={icon} size={20} />
                <span>
                  <strong>{title}</strong>
                  {text}
                </span>
              </li>
            ))}
          </ul>
        </div>
        <svg className="login-steps" viewBox="0 0 600 220" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 20h90v28h80v34h90v26h70v42h95v24h85v30h90v16H0z" />
        </svg>
      </section>
      <form className="login-form" onSubmit={submit} aria-label="Log in">
        <Brand />
        <p className="muted">Log in with your own username and password.</p>
        {message && (
          <p className="notice notice-warn" role="alert">
            {message}
          </p>
        )}
        {serverUrl !== null && (
          <label className="field">
            <span>Server URL</span>
            <input type="url" name="serverUrl" inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="https://your-server.example" value={address} onChange={(e) => setAddress(e.target.value)} />
          </label>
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
