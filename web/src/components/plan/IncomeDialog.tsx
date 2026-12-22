import { useState } from 'react';
import { isIsoCalendarDay } from '../../../../src/domain/spending';
import type { PlanIncomeInput, PlanIncomeView, PlanPayFrequency } from '../../types';
import { FormDialog } from '../formDialog';
import { centsToInput, parseDollarsInput } from '../profileForm';
import { DateField, MoneyField, SelectField, TextField } from './parts';
import { PAY_FREQUENCIES } from './text';

const PAYDAY_HINTS: Partial<Record<PlanPayFrequency, string>> = {
  SEMI_MONTHLY: 'Any payday. The other one is taken as 15 days from it, such as the 15th and the last day.',
  MONTHLY: 'Any payday. The plan repeats it on the same day each month.',
};

export function IncomeDialog({ income, onSubmit, onCancel }: {
  income?: PlanIncomeView;
  onSubmit: (income: PlanIncomeInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [label, setLabel] = useState(income?.label ?? '');
  const [net, setNet] = useState(centsToInput(income?.netCents));
  const [payFrequency, setPayFrequency] = useState<PlanPayFrequency>(income?.payFrequency ?? 'BIWEEKLY');
  const [anchorPayday, setAnchorPayday] = useState(income?.anchorPayday ?? '');
  const [endsOn, setEndsOn] = useState(income?.endsOn ?? '');

  const validate = (): string | PlanIncomeInput => {
    if (!label.trim()) return 'Give the paycheck a name, such as where it comes from.';
    const amount = parseDollarsInput(net);
    if (amount.error) return amount.error;
    if (!amount.value) return 'Enter the amount that lands in the bank each payday.';
    if (!isIsoCalendarDay(anchorPayday)) return 'Enter one payday, past or coming up.';
    if (endsOn && !isIsoCalendarDay(endsOn)) return 'Enter the date it ends, or leave it blank.';
    return { label: label.trim(), netCents: amount.value, payFrequency, anchorPayday, endsOn: endsOn || null };
  };

  const title = income ? `Edit ${income.label}` : 'Add your paycheck';
  return (
    <FormDialog label={title} title={title} submitLabel="Save" validate={validate} onSubmit={onSubmit} onCancel={onCancel}>
      <div className="terms-grid">
        <TextField label="Name" value={label} onChange={setLabel} placeholder="Hospital job" autoFocus />
        <MoneyField label="Amount that lands in the bank ($)" value={net} onChange={setNet} hint="One paycheck, after tax and everything else taken out." />
        <SelectField label="How often" value={payFrequency} options={PAY_FREQUENCIES} onChange={setPayFrequency} />
        <DateField label="A payday" value={anchorPayday} onChange={setAnchorPayday} hint={PAYDAY_HINTS[payFrequency] ?? 'Any payday, past or coming up.'} />
        <DateField label="Ends on (optional)" value={endsOn} onChange={setEndsOn} hint="If you know this income will stop." />
      </div>
    </FormDialog>
  );
}
