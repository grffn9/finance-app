import { type FormEvent, useId, useState } from 'react';
import { formatApr, formatCents } from '../format';
import type { Debt, DebtTermsInput } from '../types';

type Field = 'apr' | 'minimum' | 'dueDay';
type Errors = Partial<Record<Field, string>>;

/** Parses the form. Blank fields become null, which clears the manual value. */
export function parseTerms(values: Record<Field, string>): { terms: DebtTermsInput; errors: Errors } {
  const errors: Errors = {};
  const clean = (v: string) => v.replace(/[$,%\s]/g, '');

  let aprBps: number | null = null;
  const apr = clean(values.apr);
  if (apr) {
    const n = Number(apr);
    if (!Number.isFinite(n) || n < 0 || n > 100) errors.apr = 'APR must be between 0 and 100.';
    else aprBps = Math.round(n * 100);
  }

  let minimumPaymentCents: number | null = null;
  const min = clean(values.minimum);
  if (min) {
    const n = Number(min);
    if (!Number.isFinite(n) || n < 0) errors.minimum = 'Minimum payment must be a dollar amount.';
    else minimumPaymentCents = Math.round(n * 100);
  }

  let paymentDueDay: number | null = null;
  const day = clean(values.dueDay);
  if (day) {
    const n = Number(day);
    if (!Number.isInteger(n) || n < 1 || n > 31) errors.dueDay = 'Due day must be a whole number from 1 to 31.';
    else paymentDueDay = n;
  }

  return { terms: { aprBps, minimumPaymentCents, paymentDueDay }, errors };
}

/** Prefills only values the user entered before; bank-provided values show as placeholders. */
function initialValues(d: Debt): Record<Field, string> {
  return {
    apr: d.aprSource === 'manual' && d.aprBps !== null ? String(d.aprBps / 100) : '',
    minimum: d.minimumPaymentSource === 'manual' && d.minimumPaymentCents !== null ? String(d.minimumPaymentCents / 100) : '',
    // The stored rule, not the day of the next date: a rule of 31 shows as Nov 30.
    dueDay: d.manualPaymentDueDay !== null ? String(d.manualPaymentDueDay) : '',
  };
}

export function EditTermsForm({
  debt,
  onSave,
  onCancel,
}: {
  debt: Debt;
  onSave: (terms: DebtTermsInput) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [values, setValues] = useState(() => initialValues(debt));
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);
  const id = useId();

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = parseTerms(values);
    setErrors(parsed.errors);
    if (Object.keys(parsed.errors).length) return;
    setSaving(true);
    const ok = await onSave(parsed.terms);
    if (!ok) setSaving(false);
  }

  const input = (field: Field, label: string, placeholder: string, mode: 'decimal' | 'numeric') => (
    <label className="field">
      <span>{label}</span>
      <input
        inputMode={mode}
        value={values[field]}
        placeholder={placeholder}
        aria-invalid={errors[field] ? true : undefined}
        aria-describedby={errors[field] ? `${id}-${field}-err` : undefined}
        onChange={(e) => setValues((v) => ({ ...v, [field]: e.target.value }))}
      />
      {errors[field] && (
        <span id={`${id}-${field}-err`} className="field-error">
          {errors[field]}
        </span>
      )}
    </label>
  );

  const bank = (source: Debt['aprSource'], text: string) => (source === 'provider' ? `Bank: ${text}` : 'Not set');

  return (
    <form aria-label={`Edit terms for ${debt.name}`} className="terms-form" onSubmit={submit} noValidate>
      <p className="muted small">Leave a field blank to use the bank's value when it has one.</p>
      <div className="terms-grid">
        {input('apr', 'APR (%)', bank(debt.aprSource, formatApr(debt.aprBps)), 'decimal')}
        {input('minimum', 'Minimum payment ($)', bank(debt.minimumPaymentSource, formatCents(debt.minimumPaymentCents)), 'decimal')}
        {input('dueDay', 'Due day of month', bank(debt.dueDateSource, debt.nextPaymentDueDate ?? ''), 'numeric')}
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button type="button" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </form>
  );
}
