import { type FormEvent, type ReactNode, useId, useState } from 'react';

// Dialogs and labelled fields shared by the Spending and Bills pages. Dialogs are fixed overlays; a page
// renders them first in its DOM so their labelled fields come before row controls whose labels repeat
// an item's name.

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function Dialog({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="sim-edit-overlay" role="dialog" aria-modal="true" aria-label={label}>
      <div className="profile-modal card">{children}</div>
    </div>
  );
}

/** A dialog form: `validate` returns an error message or the values to submit. */
export function FormDialog<T>({ label, title, submitLabel, validate, onSubmit, onCancel, children }: {
  label: string;
  title: string;
  submitLabel: string;
  validate: () => string | T;
  onSubmit: (values: T) => Promise<void>;
  onCancel: () => void;
  children: ReactNode;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const values = validate();
    if (typeof values === 'string') return setError(values);
    setError(null);
    setSaving(true);
    try {
      await onSubmit(values);
    } catch (err) {
      setError(message(err));
      setSaving(false);
    }
  }
  return (
    <Dialog label={label}>
      <form className="terms-form" style={{ marginTop: 0, paddingTop: 0, borderTop: 0 }} onSubmit={submit} noValidate>
        <h4>{title}</h4>
        {error && (
          <p className="notice notice-bad" role="alert">{error}</p>
        )}
        {children}
        <div className="row">
          <button type="submit" className="primary" disabled={saving}>{saving ? 'Saving…' : submitLabel}</button>
          <button type="button" onClick={onCancel} disabled={saving}>Cancel</button>
        </div>
      </form>
    </Dialog>
  );
}

export function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
    </div>
  );
}

export function ShareCheck({ checked, onChange }: { checked: boolean; onChange: (next: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>Share with household</span>
    </label>
  );
}
