import { useState } from 'react';
import { isIsoCalendarDay, localIsoDay } from '../../../../src/domain/spending';
import type { Api } from '../../api';
import { formatCents } from '../../format';
import type { HouseholdPlanView, PlanFundInput, PlanFundKind, PlanFundView } from '../../types';
import { FormDialog } from '../formDialog';
import { centsToInput, parseDollarsInput } from '../profileForm';
import { ConfirmDialog, DateField, MoneyField, Notes, PlanSection, SelectField, TextField } from './parts';
import { dayText, FUND_KINDS } from './text';
import type { PlanController } from './usePlan';

type Open =
  | { form: 'new'; kind: PlanFundKind }
  | { form: 'edit' | 'add' | 'take' | 'archive'; fund: PlanFundView };

export function FundsSection({ api, plan, controller }: { api: Api; plan: HouseholdPlanView; controller: PlanController }) {
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  const { funds } = plan;
  const noTaxFund = !funds.some((f) => f.kind === 'tax');

  return (
    <PlanSection
      title="Set aside"
      note="Money put by for things you know are coming. This only keeps track; you move the money yourself."
      action={<button type="button" onClick={() => setOpen({ form: 'new', kind: 'other' })}>Add a fund</button>}
    >
      {funds.length === 0 ? (
        <p className="card muted plan-empty">Nothing set aside yet. Taxes are a good first one, then the next trip.</p>
      ) : (
        <ul className="card plan-list">
          {funds.map((fund) => (
            <li key={fund.id} className="plan-fund">
              <div className="plan-fund-head">
                <h3>{fund.name}</h3>
                {fund.targetCents > 0 && fund.savedCents >= fund.targetCents
                  ? <span className="pill pill-ok">Ready</span>
                  : fund.dueDate !== null && <span className={`pill ${fund.onTrack ? 'pill-ok' : 'pill-warn'}`}>{fund.onTrack ? 'On track' : 'Needs a bit more'}</span>}
              </div>
              <progress value={Math.max(0, Math.min(fund.savedCents, fund.targetCents))} max={Math.max(1, fund.targetCents)} aria-label={`${fund.name} saved`} />
              <p><strong>{formatCents(fund.savedCents)}</strong> of {formatCents(fund.targetCents)}{fund.dueDate && ` by ${dayText(fund.dueDate)}`}</p>
              <p className="muted small">
                {formatCents(fund.monthlyCents)} a month
                {!fund.onTrack && fund.neededMonthlyCents !== null && `. ${formatCents(fund.neededMonthlyCents)} a month would get there in time`}
              </p>
              <div className="row">
                <button type="button" aria-label={`Add money to ${fund.name}`} onClick={() => setOpen({ form: 'add', fund })}>Add money</button>
                <button type="button" aria-label={`Take money out of ${fund.name}`} onClick={() => setOpen({ form: 'take', fund })}>Take out</button>
                <button type="button" aria-label={`Edit ${fund.name}`} onClick={() => setOpen({ form: 'edit', fund })}>Edit</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <Notes warnings={plan.warnings} kinds={['tax-fund-missing']} />
      {noTaxFund && <button type="button" className="plan-under-list" onClick={() => setOpen({ form: 'new', kind: 'tax' })}>Start a tax fund</button>}

      {open?.form === 'new' && (
        <FundDialog
          kind={open.kind}
          onCancel={close}
          onSubmit={async (fund) => {
            await controller.change(() => api.createPlanFund(fund));
            close();
          }}
        />
      )}
      {open?.form === 'edit' && (
        <FundDialog
          kind={open.fund.kind}
          fund={open.fund}
          onArchive={() => setOpen({ form: 'archive', fund: open.fund })}
          onCancel={close}
          onSubmit={async (fund) => {
            await controller.change(() => api.updatePlanFund(open.fund.id, fund));
            close();
          }}
        />
      )}
      {(open?.form === 'add' || open?.form === 'take') && (
        <EntryDialog
          key={open.form}
          fund={open.fund}
          takeOut={open.form === 'take'}
          onCancel={close}
          onSubmit={async (entry) => {
            await controller.change(() => api.addPlanFundEntry(open.fund.id, entry));
            close();
          }}
        />
      )}
      {open?.form === 'archive' && (
        <ConfirmDialog
          title={`Stop using ${open.fund.name}?`}
          text="It comes off the plan and the payday list. No money moves."
          confirmLabel="Stop using it"
          onCancel={close}
          onConfirm={async () => {
            await controller.change(() => api.updatePlanFund(open.fund.id, { isArchived: true }));
            close();
          }}
        />
      )}
    </PlanSection>
  );
}

function FundDialog({ kind: initialKind, fund, onSubmit, onArchive, onCancel }: {
  kind: PlanFundKind;
  fund?: PlanFundView;
  onSubmit: (fund: PlanFundInput) => Promise<void>;
  onArchive?: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(fund?.name ?? (initialKind === 'tax' ? 'Taxes' : ''));
  const [kind, setKind] = useState(initialKind);
  const [target, setTarget] = useState(centsToInput(fund?.targetCents));
  const [dueDate, setDueDate] = useState(fund?.dueDate ?? '');
  const [monthly, setMonthly] = useState(centsToInput(fund?.monthlyCents));

  const validate = (): string | PlanFundInput => {
    if (!name.trim()) return 'Give the fund a name.';
    const goal = parseDollarsInput(target);
    if (goal.error) return goal.error;
    if (!goal.value) return 'Enter how much it needs to reach.';
    const each = parseDollarsInput(monthly);
    if (each.error) return each.error;
    if (dueDate && !isIsoCalendarDay(dueDate)) return 'Enter the date you need it by, or leave it blank.';
    return { name: name.trim(), kind, targetCents: goal.value, dueDate: dueDate || null, monthlyCents: each.value ?? 0 };
  };

  const title = fund ? `Edit ${fund.name}` : 'Add a fund';
  return (
    <FormDialog label={title} title={title} submitLabel="Save" validate={validate} onSubmit={onSubmit} onCancel={onCancel}>
      <div className="terms-grid">
        <TextField label="Name" value={name} onChange={setName} placeholder="Summer trip" autoFocus />
        <SelectField label="What it is for" value={kind} options={FUND_KINDS} onChange={setKind} />
        <MoneyField label="Amount needed ($)" value={target} onChange={setTarget} />
        <DateField label="Needed by (optional)" value={dueDate} onChange={setDueDate} />
        <MoneyField label="Set aside each month ($)" value={monthly} onChange={setMonthly} hint="The payday list splits this across your paychecks." />
      </div>
      {onArchive && <button type="button" className="link plan-link" onClick={onArchive}>Stop using this fund</button>}
    </FormDialog>
  );
}

function EntryDialog({ fund, takeOut, onSubmit, onCancel }: {
  fund: PlanFundView;
  takeOut: boolean;
  onSubmit: (entry: { amountCents: number; date: string; note: string | null }) => Promise<void>;
  onCancel: () => void;
}) {
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(localIsoDay());
  const [note, setNote] = useState('');

  const validate = () => {
    const parsed = parseDollarsInput(amount);
    if (parsed.error) return parsed.error;
    if (!parsed.value) return 'Enter an amount above $0.00.';
    if (takeOut && parsed.value > fund.savedCents) return `There is ${formatCents(Math.max(0, fund.savedCents))} in this fund.`;
    if (!isIsoCalendarDay(date)) return 'Enter the date.';
    return { amountCents: takeOut ? -parsed.value : parsed.value, date, note: note.trim() || null };
  };

  const title = takeOut ? `Take money out of ${fund.name}` : `Add money to ${fund.name}`;
  return (
    <FormDialog label={title} title={title} submitLabel={takeOut ? 'Take out' : 'Add'} validate={validate} onSubmit={onSubmit} onCancel={onCancel}>
      <p className="muted">{formatCents(fund.savedCents)} in it now. This records what you did; it doesn't move money at your bank.</p>
      <div className="terms-grid">
        <MoneyField label="Amount ($)" value={amount} onChange={setAmount} autoFocus />
        <DateField label="Date" value={date} onChange={setDate} />
        <TextField label="Note (optional)" value={note} onChange={setNote} />
      </div>
    </FormDialog>
  );
}
