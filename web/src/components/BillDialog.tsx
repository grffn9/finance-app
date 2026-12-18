import { useState } from 'react';
import { addCadence, defaultToleranceCents, MAX_RECURRING_TOLERANCE_CENTS, RECURRING_CADENCES } from '../../../src/domain/recurring';
import { isIsoCalendarDay, isoDayToUtcDate, localIsoDay } from '../../../src/domain/spending';
import { formatCents } from '../format';
import { MAX_STORED_CENTS, type RecurringCadence } from '../types';
import { Field, FormDialog, ShareCheck } from './formDialog';
import { centsToInput, parseDollarsInput } from './profileForm';

export const CADENCE_LABELS: Record<RecurringCadence, string> = { weekly: 'Weekly', monthly: 'Monthly', annual: 'Annually' };
const CADENCE_UNITS: Record<RecurringCadence, string> = { weekly: 'week', monthly: 'month', annual: 'year' };

/** "Jan 15, 2027" for a YYYY-MM-DD day. */
export const formatDay = (iso: string) =>
  isoDayToUtcDate(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

export interface BillFormValues {
  payee: string;
  cadence: RecurringCadence;
  expectedAmountCents: number;
  amountToleranceCents: number;
  /** Only when the dialog asks for it. */
  nextDueDate?: string;
  isShared: boolean;
}

export interface BillFormInitial {
  payee: string;
  cadence: RecurringCadence;
  expectedAmountCents: number | null;
  /** Null: the default (5% of the amount, at least $1.00). */
  amountToleranceCents: number | null;
  nextDueDate: string | null;
  isShared: boolean;
}

/**
 * The form for a recurring bill: who it is paid to, how often, the usual amount and how far a payment
 * may differ from it and still count. Marking a payment recurring (`paidOn` is its date) shows the
 * next due date it leads to; adding or editing a bill (`askNextDue`) asks for it.
 */
export function BillDialog({ label, title, submitLabel, initial, paidOn, askNextDue, askShare, onSubmit, onCancel }: {
  label: string;
  title: string;
  submitLabel: string;
  initial: BillFormInitial;
  paidOn?: string;
  askNextDue?: boolean;
  askShare?: boolean;
  onSubmit: (values: BillFormValues) => Promise<void>;
  onCancel: () => void;
}) {
  const [payee, setPayee] = useState(initial.payee);
  const [cadence, setCadence] = useState<RecurringCadence>(initial.cadence);
  const [amountText, setAmountText] = useState(centsToInput(initial.expectedAmountCents));
  const [toleranceText, setToleranceText] = useState(centsToInput(initial.amountToleranceCents));
  const [nextDue, setNextDue] = useState(initial.nextDueDate ?? localIsoDay());
  const [isShared, setIsShared] = useState(initial.isShared);
  const amount = parseDollarsInput(amountText);

  const validate = (): string | BillFormValues => {
    const name = payee.trim();
    if (!name) return 'Enter who the bill is paid to.';
    if (name.length > 80) return 'Keep the payee to 80 characters or fewer.';
    if (amount.error) return amount.error;
    if (amount.value === null || amount.value <= 0 || amount.value > MAX_STORED_CENTS) return 'Enter the usual amount, greater than $0.00.';
    const tolerance = parseDollarsInput(toleranceText);
    if (tolerance.error) return tolerance.error;
    if (tolerance.value !== null && (tolerance.value < 0 || tolerance.value > MAX_RECURRING_TOLERANCE_CENTS)) return 'Keep the difference allowed under $1,000,000.00.';
    if (askNextDue && !isIsoCalendarDay(nextDue)) return 'Enter the next due date.';
    return {
      payee: name, cadence, expectedAmountCents: amount.value, amountToleranceCents: tolerance.value ?? defaultToleranceCents(amount.value),
      ...(askNextDue ? { nextDueDate: nextDue } : {}), isShared,
    };
  };

  const defaultTolerance = amount.value !== null && amount.value > 0 ? `${formatCents(defaultToleranceCents(amount.value))} (default)` : '5%, at least $1.00';

  return (
    <FormDialog label={label} title={title} submitLabel={submitLabel} validate={validate} onSubmit={onSubmit} onCancel={onCancel}>
      <div className="terms-grid">
        <Field label="How often">
          {(id) => (
            <select id={id} value={cadence} onChange={(e) => setCadence(e.target.value as RecurringCadence)} autoFocus>
              {RECURRING_CADENCES.map((c) => (
                <option key={c} value={c}>{CADENCE_LABELS[c]}</option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Payee">
          {(id) => <input id={id} type="text" value={payee} maxLength={80} placeholder="e.g. City Water" onChange={(e) => setPayee(e.target.value)} />}
        </Field>
        <Field label="Usual amount ($)">
          {(id) => <input id={id} type="text" inputMode="decimal" value={amountText} placeholder="0.00" onChange={(e) => setAmountText(e.target.value)} />}
        </Field>
        <Field label="Allowed difference ($)">
          {(id) => <input id={id} type="text" inputMode="decimal" value={toleranceText} placeholder={defaultTolerance} onChange={(e) => setToleranceText(e.target.value)} />}
        </Field>
        {askNextDue && <Field label="Next due">{(id) => <input id={id} type="date" value={nextDue} onChange={(e) => setNextDue(e.target.value)} />}</Field>}
      </div>
      {paidOn && (
        <p className="muted small" role="status">
          Next due {formatDay(addCadence(paidOn, cadence))}: one {CADENCE_UNITS[cadence]} after this payment.
        </p>
      )}
      <p className="muted small">
        Payments whose merchant or description contains the payee, within the allowed difference of the usual amount, mark the bill paid when they sync. Plain text and amount matching.
      </p>
      {askShare && <ShareCheck checked={isShared} onChange={setIsShared} />}
    </FormDialog>
  );
}
