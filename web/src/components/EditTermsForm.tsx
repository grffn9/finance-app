import { type FormEvent, useId, useState } from 'react';
import { isUsd } from '../../../src/domain/currency';
import { parseHundredths } from '../amounts';
import { formatApr, formatCents } from '../format';
import { type Debt, type DebtEditInput, type DebtTermsInput, MAX_STORED_CENTS } from '../types';

/** Error for an amount above what the server can store. */
export const TOO_LARGE = `Must be at most ${formatCents(MAX_STORED_CENTS)}.`;

export type TermField = 'apr' | 'minimum' | 'dueDay' | 'paymentMatch';
type Errors = Partial<Record<TermField, string>>;

export const PAYMENT_MATCH_LABEL = 'Payments show in the bank as';
export const PAYMENT_MATCH_HINT =
  "Optional. Text from the bank's description of a payment, e.g. IRS USATAXPYMT. Those payments then aren't counted as spending too.";

/** Parses the form. Blank fields become null, which clears the manual value. Use `terms` only when `errors` is empty. */
export function parseTerms(values: Record<TermField, string>): { terms: Required<DebtTermsInput>; errors: Errors } {
  const errors: Errors = {};

  const aprBps = parseHundredths('percent', values.apr);
  if (Number.isNaN(aprBps)) errors.apr = 'APR must be a percentage, e.g. 19.99.';
  else if (aprBps !== null && (aprBps < 0 || aprBps > 10_000)) errors.apr = 'APR must be between 0 and 100.';

  const minimumPaymentCents = parseHundredths('dollars', values.minimum);
  if (minimumPaymentCents !== null) {
    if (Number.isNaN(minimumPaymentCents) || minimumPaymentCents < 0) errors.minimum = 'Minimum payment must be a dollar amount.';
    else if (minimumPaymentCents > MAX_STORED_CENTS) errors.minimum = TOO_LARGE;
  }

  const day = values.dueDay.trim();
  const paymentDueDay = day ? Number(day) : null;
  if (paymentDueDay !== null && (!/^\d+$/.test(day) || paymentDueDay < 1 || paymentDueDay > 31)) errors.dueDay = 'Due day must be a whole number from 1 to 31.';

  const match = values.paymentMatch.trim();
  if (match.length > 80) errors.paymentMatch = 'Keep it to 80 characters or fewer.';

  return { terms: { aprBps, minimumPaymentCents, paymentDueDay, paymentMatch: match || null }, errors };
}

/** Prefills only values the user entered before; bank-provided values show as placeholders. */
function initialValues(d: Debt): Record<TermField, string> {
  return {
    apr: d.aprSource === 'manual' && d.aprBps !== null ? String(d.aprBps / 100) : '',
    minimum: d.minimumPaymentSource === 'manual' && d.minimumPaymentCents !== null ? String(d.minimumPaymentCents / 100) : '',
    // The stored rule, not the day of the next date: a rule of 31 shows as Nov 30.
    dueDay: d.manualPaymentDueDay !== null ? String(d.manualPaymentDueDay) : '',
    paymentMatch: d.paymentMatch ?? '',
  };
}

/** A labelled text input with its error, shared by the debt forms. */
export function FormInput({
  id,
  label,
  value,
  error,
  placeholder,
  hint,
  mode = 'text',
  autoFocus,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  error?: string;
  placeholder?: string;
  hint?: string;
  mode?: 'decimal' | 'numeric' | 'text';
  autoFocus?: boolean;
  onChange: (value: string) => void;
}) {
  const described = [error ? `${id}-err` : null, hint ? `${id}-hint` : null].filter(Boolean).join(' ') || undefined;
  return (
    <label className="field">
      <span>{label}</span>
      <input
        inputMode={mode}
        value={value}
        placeholder={placeholder}
        autoFocus={autoFocus}
        aria-invalid={error ? true : undefined}
        aria-describedby={described}
        onChange={(e) => onChange(e.target.value)}
      />
      {hint && (
        <span id={`${id}-hint`} className="field-hint">
          {hint}
        </span>
      )}
      {error && (
        <span id={`${id}-err`} className="field-error">
          {error}
        </span>
      )}
    </label>
  );
}

export function EditTermsForm({
  debt,
  onSave,
  onCancel,
}: {
  debt: Debt;
  onSave: (terms: DebtEditInput) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [values, setValues] = useState(() => initialValues(debt));
  const [errors, setErrors] = useState<Errors>({});
  const wasPaidBy = debt.responsibility?.paidBy ?? null;
  const [othersPay, setOthersPay] = useState(wasPaidBy !== null);
  const [payer, setPayer] = useState(wasPaidBy ?? '');
  const [payerError, setPayerError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const id = useId();

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = parseTerms(values);
    setErrors(parsed.errors);
    const paidBy = othersPay ? payer.trim() : null;
    const badPayer = paidBy === '' ? 'Enter who pays it.' : paidBy !== null && paidBy.length > 80 ? 'Keep it to 80 characters or fewer.' : undefined;
    setPayerError(badPayer);
    if (Object.keys(parsed.errors).length || badPayer) return;
    setSaving(true);
    const ok = await onSave(paidBy === wasPaidBy ? parsed.terms : { ...parsed.terms, paidBy });
    if (!ok) setSaving(false);
  }

  const input = (field: TermField, label: string, placeholder: string, mode: 'decimal' | 'numeric' | 'text', hint?: string) => (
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

  const bank = (source: Debt['aprSource'], text: string) => (source === 'provider' ? `Bank: ${text}` : 'Not set');

  return (
    <form aria-label={`Edit terms for ${debt.name}`} className="terms-form" onSubmit={submit} noValidate>
      <p className="muted small">{debt.isManual ? 'Blank fields stay unknown.' : "Leave a field blank to use the bank's value when it has one."}</p>
      <div className="terms-grid">
        {input('apr', 'APR (%)', bank(debt.aprSource, formatApr(debt.aprBps)), 'decimal')}
        {input('minimum', `Minimum payment (${isUsd(debt) ? '$' : debt.currency})`, bank(debt.minimumPaymentSource, formatCents(debt.minimumPaymentCents, debt.currency)), 'decimal')}
        {input('dueDay', 'Due day of month', bank(debt.dueDateSource, debt.nextPaymentDueDate ?? ''), 'numeric')}
        {input('paymentMatch', PAYMENT_MATCH_LABEL, 'Not set', 'text', PAYMENT_MATCH_HINT)}
      </div>
      <label className="check">
        <input type="checkbox" checked={othersPay} onChange={(e) => setOthersPay(e.target.checked)} />
        <span>Someone else pays this</span>
      </label>
      {othersPay && (
        <div className="terms-grid">
          <FormInput
            id={`${id}-payer`}
            label="Name of who pays"
            value={payer}
            error={payerError}
            hint="You only cosigned it: it stays listed, but out of your totals and payoff plan."
            onChange={setPayer}
          />
        </div>
      )}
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
