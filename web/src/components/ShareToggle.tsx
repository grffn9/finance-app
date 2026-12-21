import { useState } from 'react';

/**
 * The owner's "Share with household" switch for one item. Items are private until shared. When the
 * item is already shared through what holds it (an account in a shared bank), the switch shows that
 * and can't be turned off here.
 */
export function ShareToggle({
  name,
  shared,
  inherited = false,
  onChange,
}: {
  /** What is being shared, for the accessible name ("Share Venture with the household"). */
  name: string;
  shared: boolean;
  /** Shared because its bank is; change it on the bank instead. */
  inherited?: boolean;
  onChange: (isShared: boolean) => Promise<unknown>;
}) {
  const [saving, setSaving] = useState(false);

  async function toggle(next: boolean) {
    setSaving(true);
    try {
      await onChange(next);
    } finally {
      setSaving(false);
    }
  }

  return (
    <label className="share-toggle small" title={inherited ? 'Shared along with its bank. Stop sharing the bank to make it private.' : 'Share with the household'}>
      <input
        type="checkbox"
        aria-label={`Share ${name} with the household`}
        checked={shared || inherited}
        disabled={saving || inherited}
        onChange={(e) => void toggle(e.target.checked)}
      />
      <span>Share</span>
    </label>
  );
}

/** Marks another member's item, which only they can change. */
export function SharedBy({ name }: { name: string }) {
  return <span className="pill">Shared by {name}</span>;
}
