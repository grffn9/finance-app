import { useState } from 'react';
import type { Api } from '../../api';
import { formatCents } from '../../format';
import type { HouseholdPlanView, PlanIncomeView, PlanSettingsChanges, PlanStrategyId } from '../../types';
import { FormDialog } from '../formDialog';
import { centsToInput, parseDollarsInput } from '../profileForm';
import { IncomeDialog } from './IncomeDialog';
import { ActionButton, ConfirmDialog, MoneyField, PlanSection, SelectField } from './parts';
import { dayText, payFrequencyText, STRATEGIES } from './text';
import type { PlanController } from './usePlan';

export const PEOPLE_ID = 'plan-people';

type Open = { form: 'settings' | 'leave' } | { form: 'edit' | 'delete'; income: PlanIncomeView };

export function PeopleSection({ api, meId, plan, controller, onAddIncome, onShare }: {
  api: Api;
  meId: string;
  plan: HouseholdPlanView;
  controller: PlanController;
  onAddIncome: () => void;
  onShare: () => void;
}) {
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  const active = plan.members.filter((m) => m.status === 'active');
  const asking = plan.members.filter((m) => m.status === 'pending');

  return (
    <PlanSection title="People and settings" id={PEOPLE_ID}>
      <div className="card plan-group">
        <h3>People</h3>
        {asking.map((m) => (
          <div className="plan-request" key={m.userId}>
            <p><strong>{m.displayName}</strong> asked to join. They would see everything on this page.</p>
            <div className="row">
              <ActionButton className="primary" onAction={() => controller.change(() => api.approvePlanMember(m.userId))}>Approve {m.displayName}</ActionButton>
              <ActionButton onAction={() => controller.change(() => api.removePlanMember(m.userId))}>Not now</ActionButton>
            </div>
          </div>
        ))}
        <p>{active.map((m) => (m.userId === meId ? `${m.displayName} (you)` : m.displayName)).join(', ')}</p>
        <div className="row">
          <button type="button" onClick={onShare}>Choose what to share</button>
          <button type="button" onClick={() => setOpen({ form: 'leave' })}>Leave the plan</button>
        </div>
      </div>

      <div className="card plan-group">
        <h3>Paychecks</h3>
        {plan.incomes.length === 0 && <p className="muted">None yet.</p>}
        {plan.incomes.length > 0 && (
          <ul className="plan-share-list">
            {plan.incomes.map((income) => (
              <li key={income.id} className="plan-income">
                <div className="plan-row">
                  <span className="plan-row-main">
                    <span className="plan-row-name">{income.label}</span>
                    <span className="muted small">
                      {income.ownerDisplayName}, {payFrequencyText(income.payFrequency)}.{' '}
                      {income.nextPayday ? `Next ${dayText(income.nextPayday)}` : 'Ended'}
                      {income.nextPayday && income.endsOn && `, ends ${dayText(income.endsOn)}`}
                    </span>
                  </span>
                  <span className="plan-amount">{formatCents(income.netCents)}</span>
                </div>
                {income.userId === meId && (
                  <div className="row">
                    <button type="button" aria-label={`Edit ${income.label}`} onClick={() => setOpen({ form: 'edit', income })}>Edit</button>
                    <button type="button" aria-label={`Remove ${income.label}`} onClick={() => setOpen({ form: 'delete', income })}>Remove</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <button type="button" onClick={onAddIncome}>Add your paycheck</button>
      </div>

      <div className="card plan-group">
        <h3>Settings</h3>
        <dl className="plan-figures">
          <div><dt>Cushion kept in checking</dt><dd>{formatCents(plan.cushionCents)}</dd></div>
          <div><dt>Extra toward debt each month</dt><dd>{formatCents(plan.extraDebtMonthlyCents)}</dd></div>
          <div><dt>Which debt goes first</dt><dd>{plan.strategyId === 'snowball' ? 'Smallest balance' : 'Highest interest'}</dd></div>
        </dl>
        <button type="button" onClick={() => setOpen({ form: 'settings' })}>Change settings</button>
      </div>

      {open?.form === 'settings' && (
        <SettingsDialog
          plan={plan}
          onCancel={close}
          onSubmit={async (changes) => {
            await controller.change(() => api.updateHouseholdPlan(changes));
            close();
          }}
        />
      )}
      {open?.form === 'edit' && (
        <IncomeDialog
          income={open.income}
          onCancel={close}
          onSubmit={async (income) => {
            await controller.change(() => api.updatePlanIncome(open.income.id, income));
            close();
          }}
        />
      )}
      {open?.form === 'delete' && (
        <ConfirmDialog
          title={`Remove ${open.income.label}?`}
          text="The plan stops counting this paycheck. If the job is ending on a known date, you can set that date under Edit instead."
          confirmLabel="Remove"
          onCancel={close}
          onConfirm={async () => {
            await controller.change(() => api.deletePlanIncome(open.income.id));
            close();
          }}
        />
      )}
      {open?.form === 'leave' && (
        <ConfirmDialog
          title="Leave the plan?"
          text={active.length === 1
            ? "You are the only one in the plan. If you leave, starting again wipes its funds, bonuses and ticks. Your accounts and paychecks stay as they are."
            : 'The plan stops counting your accounts, and you stop seeing it. You can ask to join again.'}
          confirmLabel="Leave the plan"
          onCancel={close}
          onConfirm={() => controller.change(() => api.removePlanMember(meId))}
        />
      )}
    </PlanSection>
  );
}

function SettingsDialog({ plan, onSubmit, onCancel }: {
  plan: HouseholdPlanView;
  onSubmit: (changes: PlanSettingsChanges) => Promise<void>;
  onCancel: () => void;
}) {
  const [cushion, setCushion] = useState(centsToInput(plan.cushionCents));
  const [extra, setExtra] = useState(centsToInput(plan.extraDebtMonthlyCents));
  const [strategyId, setStrategyId] = useState<PlanStrategyId>(plan.strategyId);

  const validate = (): string | PlanSettingsChanges => {
    const kept = parseDollarsInput(cushion);
    const more = parseDollarsInput(extra);
    if (kept.error ?? more.error) return (kept.error ?? more.error)!;
    return { cushionCents: kept.value ?? 0, extraDebtMonthlyCents: more.value ?? 0, strategyId };
  };

  return (
    <FormDialog label="Change settings" title="Change settings" submitLabel="Save" validate={validate} onSubmit={onSubmit} onCancel={onCancel}>
      <MoneyField label="Cushion kept in checking ($)" value={cushion} onChange={setCushion} hint="Never counted as safe to spend." autoFocus />
      <MoneyField label="Extra toward debt each month ($)" value={extra} onChange={setExtra} hint="On top of the minimums." />
      <SelectField label="Which debt goes first" value={strategyId} options={STRATEGIES} onChange={setStrategyId} />
    </FormDialog>
  );
}
