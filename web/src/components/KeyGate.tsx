import { type FormEvent, useState } from 'react';

export function KeyGate({ message, onSubmit }: { message: string | null; onSubmit: (key: string) => void }) {
  const [key, setKey] = useState('');

  function submit(e: FormEvent) {
    e.preventDefault();
    if (key.trim()) onSubmit(key.trim());
  }

  return (
    <main className="gate">
      <form className="card gate-card" onSubmit={submit}>
        <h1>Household finances</h1>
        <p className="muted">Enter the app's API key once. This browser will remember it.</p>
        {message && (
          <p className="notice notice-warn" role="status">
            {message}
          </p>
        )}
        <label className="field">
          <span>API key</span>
          <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} autoFocus />
        </label>
        <button type="submit" className="primary" disabled={!key.trim()}>
          Continue
        </button>
      </form>
    </main>
  );
}
