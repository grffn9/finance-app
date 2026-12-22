import { useRef, useState } from 'react';
import { isIsoCalendarDay } from '../../../../src/domain/spending';
import type { Api } from '../../api';
import { formatCents } from '../../format';
import type { BonusAllocation, HouseholdPlanView, PlanBonusInput, PlanBonusView } from '../../types';
import { FormDialog } from '../formDialog';
import { centsToInput, parseDollarsInput } from '../profileForm';
import { ConfirmDialog, DateField, MoneyField, PlanSection, SelectField, TextField } from './parts';
import { ALLOCATION_KINDS, dayText } from './text';
import type { PlanController } from './usePlan';

type Open = { form: 'new' } | { form: 'edit' | 'delete'; bonus: PlanBonusView };

export function BonusSection({ api, plan, controller }: { api: Api; plan: HouseholdPlanView; controller: PlanController }) {
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  return (
    <PlanSection
      title="Bonus"
      note="Decide together where it goes before it arrives."
      action={<button type="button" onClick={() => setOpen({ form: 'new' })}>Add a bonus</button>}
    >
      {plan.bonuses.length === 0 ? (
        <p className="card muted plan-empty">Expecting a bonus or a tax refund? Add it here and split it up.</p>
      ) : (
        plan.bonuses.map((bonus) => (
          <article className="card plan-bonus" key={bonus.id} aria-label={bonus.label}>
            <div className="plan-fund-head">
              <h3>{bonus.label}</h3>
              <span className="plan-amount">{formatCents(bonus.expectedNetCents)}</span>
            </div>
            <p className="muted small">Expected {dayText(bonus.expectedOn)}</p>
            <dl className="plan-figures">
              {bonus.allocations.map((a, i) => <div key={i}><dt>{a.label}</dt><dd>{formatCents(a.amountCents)}</dd></div>)}
              <div className="is-total">
                <dt>{bonus.unallocatedCents > 0 ? 'Still undecided' : 'All decided'}</dt>
                <dd>{formatCents(bonus.unallocatedCents)}</dd>
              </div>
            </dl>
            <div className="row">
              <button type="button" aria-label={`Divide ${bonus.label}`} onClick={() => setOpen({ form: 'edit', bonus })}>Divide it up</button>
              <button type="button" aria-label={`Remove ${bonus.label}`} onClick={() => setOpen({ form: 'delete', bonus })}>Remove</button>
            </div>
          </article>
        ))
      )}

      {(open?.form === 'new' || open?.form === 'edit') && (
        <BonusDialog
          bonus={open.form === 'edit' ? open.bonus : undefined}
          onCancel={close}
          onSubmit={async (values) => {
            await controller.change(() => (open.form === 'edit' ? api.updatePlanBonus(open.bonus.id, values) : api.createPlanBonus(values)));
            close();
          }}
        />
      )}
      {open?.form === 'delete' && (
        <ConfirmDialog
          title={`Remove ${open.bonus.label}?`}
          text="The bonus and how you divided it come off the plan."
          confirmLabel="Remove"
          onCancel={close}
          onConfirm={async () => {
            await controller.change(() => api.deletePlanBonus(open.bonus.id));
            close();
          }}
        />
      )}
    </PlanSection>
  );
}

interface Line {
  id: number;
  kind: BonusAllocation['kind'];
  label: string;
  amount: string;
}

function BonusDialog({ bonus, onSubmit, onCancel }: {
  bonus?: PlanBonusView;
  onSubmit: (bonus: PlanBonusInput) => Promise<void>;
  onCancel: () => void;
}) {
  const nextId = useRef(bonus?.allocations.length ?? 0);
  const [label, setLabel] = useState(bonus?.label ?? '');
  const [amount, setAmount] = useState(centsToInput(bonus?.expectedNetCents));
  const [expectedOn, setExpectedOn] = useState(bonus?.expectedOn ?? '');
  const [lines, setLines] = useState<Line[]>(() =>
    (bonus?.allocations ?? []).map((a, id) => ({ id, kind: a.kind, label: a.label, amount: centsToInput(a.amountCents) })),
  );
  const setLine = (id: number, changes: Partial<Line>) => setLines((prev) => prev.map((l) => (l.id === id ? { ...l, ...changes } : l)));

  const totalCents = parseDollarsInput(amount).value ?? 0;
  const undecidedCents = totalCents - lines.reduce((sum, l) => sum + (parseDollarsInput(l.amount).value ?? 0), 0);

  const validate = (): string | PlanBonusInput => {
    if (!label.trim()) return 'Give the bonus a name.';
    const net = parseDollarsInput(amount);
    if (net.error) return net.error;
    if (!net.value) return 'Enter about how much will land in the bank.';
    if (!isIsoCalendarDay(expectedOn)) return 'Enter about when it arrives.';
    const allocations: BonusAllocation[] = [];
    for (const line of lines) {
      const part = parseDollarsInput(line.amount);
      if (part.error) return part.error;
      if (!part.value) continue;
      allocations.push({ kind: line.kind, label: line.label.trim() || ALLOCATION_KINDS.find(([k]) => k === line.kind)![1], amountCents: part.value });
    }
    if (undecidedCents < 0) return `The parts add up to ${formatCents(-undecidedCents)} more than the bonus.`;
    return { label: label.trim(), expectedNetCents: net.value, expectedOn, allocations };
  };

  const title = bonus ? `Divide ${bonus.label}` : 'Add a bonus';
  return (
    <FormDialog label={title} title={title} submitLabel="Save" validate={validate} onSubmit={onSubmit} onCancel={onCancel}>
      <div className="terms-grid">
        <TextField label="Name" value={label} onChange={setLabel} placeholder="Spring bonus" autoFocus={!bonus} />
        <MoneyField label="Amount that lands in the bank ($)" value={amount} onChange={setAmount} hint="After tax. A guess is fine." />
        <DateField label="Expected around" value={expectedOn} onChange={setExpectedOn} />
      </div>
      {lines.map((line, i) => (
        <fieldset className="plan-part" key={line.id}>
          <legend>Part {i + 1}</legend>
          <div className="terms-grid">
            <SelectField label="Goes to" value={line.kind} options={ALLOCATION_KINDS} onChange={(kind) => setLine(line.id, { kind })} />
            <TextField label="Called (optional)" value={line.label} onChange={(text) => setLine(line.id, { label: text })} />
            <MoneyField label="Part amount ($)" value={line.amount} onChange={(text) => setLine(line.id, { amount: text })} />
          </div>
          <button type="button" className="link plan-link" aria-label={`Remove part ${i + 1}`} onClick={() => setLines((prev) => prev.filter((l) => l.id !== line.id))}>
            Remove this part
          </button>
        </fieldset>
      ))}
      <button type="button" onClick={() => setLines((prev) => [...prev, { id: nextId.current++, kind: prev.length === 0 ? 'tax' : 'debt', label: '', amount: '' }])}>
        Add a part
      </button>
      {totalCents > 0 && (
        <p role="status">
          {undecidedCents < 0 ? `${formatCents(-undecidedCents)} more than the bonus` : `${formatCents(undecidedCents)} still undecided`}
        </p>
      )}
    </FormDialog>
  );
}
