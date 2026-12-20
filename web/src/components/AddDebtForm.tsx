import { type FormEvent, useId, useState } from 'react';
import { MAX_STORED_CENTS, type ManualDebtInput } from '../types';
import { FormInput, PAYMENT_MATCH_HINT, PAYMENT_MATCH_LABEL, parseTerms, type TermField, TOO_LARGE } from './EditTermsForm';

/** Kinds of debt, stored as the account subtype. Only a credit card is a revolving (credit) account. */
export const DEBT_KINDS = [
  ['personal', 'Personal or store loan'],
  ['credit card', 'Credit card'],
  ['auto', 'Car loan'],
  ['mortgage', 'Mortgage'],
  ['home equity', 'Home equity'],
  ['student', 'Student loan'],
  ['business', 'Business loan'],
  ['other', 'Other (tax plan, private loan, …)'],
] as const;

export type DebtField = 'name' | 'balance' | 'limit' | TermField;
type Errors = Partial<Record<DebtField, string>>;

/** Dollars typed as "15,000" or "$1,234.50" → cents. Null when blank, NaN when not a valid amount. */
function parseDollars(text: string): number | null {
  const clean = text.replace(/[$,\s]/g, '');
  if (!clean) return null;
  const n = Number(clean);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : Number.NaN;
}

/** Validates the add-a-debt form. Exported for tests of the rules alone. */
export function parseManualDebt(values: Record<DebtField, string>, kind: string): { debt: ManualDebtInput | null; errors: Errors } {
  const { terms, errors: termErrors } = parseTerms(values);
  const errors: Errors = { ...termErrors };
  const isCard = kind === 'credit card';

  const name = values.name.trim();
  if (!name) errors.name = 'Give the debt a name.';
  else if (name.length > 80) errors.name = 'Keep the name to 80 characters or fewer.';

  const balanceCents = parseDollars(values.balance);
  if (balanceCents === null) errors.balance = 'Enter the balance owed.';
  else if (Number.isNaN(balanceCents)) errors.balance = 'Balance must be a dollar amount.';
  else if (balanceCents > MAX_STORED_CENTS) errors.balance = TOO_LARGE;

  const limit = isCard ? parseDollars(values.limit) : null;
  if (Number.isNaN(limit)) errors.limit = 'Credit limit must be a dollar amount.';
  else if (limit !== null && limit > MAX_STORED_CENTS) errors.limit = TOO_LARGE;

  if (Object.keys(errors).length) return { debt: null, errors };
  return {
    debt: { name, type: isCard ? 'credit' : 'loan', subtype: kind, balanceCents: balanceCents!, creditLimitCents: limit, ...terms },
    errors,
  };
}

const blank: Record<DebtField, string> = { name: '', balance: '', limit: '', apr: '', minimum: '', dueDay: '', paymentMatch: '' };

/** Adds a debt no bank reports: an IRS plan or a private lender. */
export function AddDebtForm({ onSave, onCancel }: { onSave: (debt: ManualDebtInput) => Promise<boolean>; onCancel: () => void }) {
  const [values, setValues] = useState(blank);
  const [kind, setKind] = useState<string>(DEBT_KINDS[0][0]);
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);
  const id = useId();

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = parseManualDebt(values, kind);
    setErrors(parsed.errors);
    if (!parsed.debt) return;
    setSaving(true);
    const ok = await onSave(parsed.debt);
    if (!ok) setSaving(false);
  }

  const input = (field: DebtField, label: string, mode: 'decimal' | 'numeric' | 'text' = 'decimal', placeholder?: string, hint?: string) => (
    <FormInput
      id={`${id}-${field}`}
      label={label}
      value={values[field]}
      error={errors[field]}
      placeholder={placeholder}
      hint={hint}
      mode={mode}
      onChange={(v) => setValues((x) => ({ ...x, [field]: v }))}
    />
  );

  return (
    <form aria-label="Add a debt" className="card terms-form add-debt" onSubmit={submit} noValidate>
      <p className="muted small">For debts no bank connection reports, like a tax payment plan or a private lender. You keep the balance up to date here.</p>
      <div className="terms-grid">
        {input('name', 'Name', 'text', 'e.g. IRS installment agreement')}
        <label className="field">
          <span>Kind</span>
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            {DEBT_KINDS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {input('balance', 'Balance owed ($)')}
        {kind === 'credit card' && input('limit', 'Credit limit ($)')}
        {input('apr', 'APR (%)')}
        {input('minimum', 'Minimum payment ($)')}
        {input('dueDay', 'Due day of month', 'numeric')}
        {input('paymentMatch', PAYMENT_MATCH_LABEL, 'text', undefined, PAYMENT_MATCH_HINT)}
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? 'Adding…' : 'Add debt'}
        </button>
        <button type="button" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </form>
  );
}
