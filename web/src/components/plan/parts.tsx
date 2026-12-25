import { type ReactNode, useId, useState } from 'react';
import type { PlanWarning } from '../../types';
import { Field, FormDialog } from '../formDialog';
import { dayText } from './text';
import { errorText } from './usePlan';

export function PlanSection({ title, note, action, children, id }: { title: string; note?: ReactNode; action?: ReactNode; children: ReactNode; id?: string }) {
  const headingId = useId();
  return (
    <section className="plan-section" aria-labelledby={headingId} id={id}>
      <div className="plan-section-head">
        <div>
          <h2 id={headingId}>{title}</h2>
          {note && <p className="muted small">{note}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** The server's notes that belong with one part of the page. */
export function Notes({ warnings, kinds }: { warnings: PlanWarning[]; kinds: ReadonlyArray<PlanWarning['kind']> }) {
  const shown = warnings.filter((w) => kinds.includes(w.kind));
  if (shown.length === 0) return null;
  return (
    <ul className="plan-notes">
      {shown.map((w) => (
        <li key={`${w.kind}:${w.message}`}>{w.message.replace(/\b\d{4}-\d{2}-\d{2}\b/g, dayText)}</li>
      ))}
    </ul>
  );
}

/** A button for one change, which says so beside it when the change fails. */
export function ActionButton({ children, className, onAction }: { children: ReactNode; className?: string; onAction: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run() {
    setBusy(true);
    setError(null);
    try {
      await onAction();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button type="button" className={className} disabled={busy} onClick={() => void run()}>{children}</button>
      {error && <p className="notice notice-bad plan-action-error" role="alert">{error}</p>}
    </>
  );
}

export function MoneyField({ label, value, onChange, hint, autoFocus }: {
  label: string;
  value: string;
  onChange: (text: string) => void;
  hint?: string;
  autoFocus?: boolean;
}) {
  return (
    <Field label={label}>
      {(id) => (
        <>
          <input
            id={id} type="text" inputMode="decimal" placeholder="0.00" autoComplete="off" autoFocus={autoFocus} value={value}
            aria-describedby={hint ? `${id}-hint` : undefined} onChange={(e) => onChange(e.target.value)}
          />
          {hint && <span id={`${id}-hint`} className="field-hint">{hint}</span>}
        </>
      )}
    </Field>
  );
}

export function DateField({ label, value, onChange, hint }: { label: string; value: string; onChange: (text: string) => void; hint?: string }) {
  return (
    <Field label={label}>
      {(id) => (
        <>
          <input id={id} type="date" value={value} aria-describedby={hint ? `${id}-hint` : undefined} onChange={(e) => onChange(e.target.value)} />
          {hint && <span id={`${id}-hint`} className="field-hint">{hint}</span>}
        </>
      )}
    </Field>
  );
}

export function TextField({ label, value, onChange, placeholder, autoFocus }: {
  label: string;
  value: string;
  onChange: (text: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
}) {
  return (
    <Field label={label}>
      {(id) => <input id={id} type="text" maxLength={80} value={value} placeholder={placeholder} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value)} />}
    </Field>
  );
}

export function SelectField<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (next: T) => void;
}) {
  return (
    <Field label={label}>
      {(id) => (
        <select id={id} value={value} onChange={(e) => onChange(e.target.value as T)}>
          {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
        </select>
      )}
    </Field>
  );
}

export function ConfirmDialog({ title, text, confirmLabel, onConfirm, onCancel }: {
  title: string;
  text: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}) {
  return (
    <FormDialog label={title} title={title} submitLabel={confirmLabel} validate={() => ({})} onSubmit={onConfirm} onCancel={onCancel}>
      <p>{text}</p>
    </FormDialog>
  );
}
