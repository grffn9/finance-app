import { type FormEvent, useCallback, useEffect, useState } from 'react';
import type { Api } from '../api';
import type { Member } from '../types';
import { PageHeader } from './chrome';
import { Icon } from './icons';

/** The member list, and (for admins only: the server enforces it too) a form to add someone. */
export function MembersPage({ api, onError, onChanged }: { api: Api; onError: (err: unknown) => void; onChanged: () => void }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(() => api.getMembers().then(setMembers), [api]);
  useEffect(() => {
    let discarded = false;
    api
      .getMembers()
      .then((list) => !discarded && setMembers(list))
      .catch((err: unknown) => !discarded && onError(err));
    return () => {
      discarded = true;
    };
  }, [api, onError]);

  async function created() {
    setAdding(false);
    await load().catch(onError);
    onChanged();
  }

  return (
    <section aria-labelledby="members-heading" className="members">
      <PageHeader title="Household members" id="members-heading" description="People who can log in. Each one’s records stay private until they share them.">
        {!adding && (
          <button type="button" className="primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} />
            Add a member
          </button>
        )}
      </PageHeader>

      {adding && <AddMemberForm api={api} onCreated={created} onCancel={() => setAdding(false)} />}

      {!members ? (
        <p className="muted">Loading…</p>
      ) : (
        <ul className="card member-list">
          {members.map((m) => (
            <li key={m.id} className="member">
              <span className="avatar" aria-hidden="true">{m.displayName.slice(0, 1).toUpperCase()}</span>
              <span className="member-name">{m.displayName}</span>
              {m.username ? <span className="muted">{m.username}</span> : <span className="muted">no login</span>}
              {m.isAdmin && <span className="pill">Admin</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AddMemberForm({ api, onCreated, onCancel }: { api: Api; onCreated: () => Promise<void>; onCancel: () => void }) {
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [isAdmin, setIsAdmin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError(null);
    setSaving(true);
    try {
      await api.createMember({ username: username.trim(), password, displayName: displayName.trim() || undefined, isAdmin });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
      return;
    }
    await onCreated();
  }

  return (
    <form aria-label="Add a member" className="card member-form" onSubmit={submit}>
      <p className="muted small">They log in with this username and password. Share the password with them yourself; it can't be shown again.</p>
      {error && (
        <p className="notice notice-bad" role="alert">
          {error}
        </p>
      )}
      <div className="terms-grid">
        <label className="field">
          <span>Display name</span>
          <input type="text" value={displayName} onChange={(e) => setDisplayName(e.target.value)} autoComplete="off" />
        </label>
        <label className="field">
          <span>Username</span>
          <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} />
          <span className="field-hint">Letters, numbers, dots, dashes and underscores.</span>
        </label>
        <label className="field">
          <span>Password</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
          <span className="field-hint">At least 8 characters.</span>
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={isAdmin} onChange={(e) => setIsAdmin(e.target.checked)} />
        <span>Can add members (admin)</span>
      </label>
      <div className="row">
        <button type="submit" className="primary" disabled={saving || !username.trim() || !password}>
          {saving ? 'Saving…' : 'Save member'}
        </button>
        <button type="button" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </form>
  );
}
