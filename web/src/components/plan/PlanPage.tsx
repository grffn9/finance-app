import { useState } from 'react';
import type { Api } from '../../api';
import type { HouseholdPlanView } from '../../types';
import { PageSkeleton } from '../chrome';
import { BonusSection } from './BonusSection';
import { CardsSection } from './CardsSection';
import { DebtSection } from './DebtSection';
import { FundsSection } from './FundsSection';
import { IncomeDialog } from './IncomeDialog';
import { MonthSection } from './MonthSection';
import { PaydayList } from './PaydayList';
import { PEOPLE_ID, PeopleSection } from './PeopleSection';
import { PlanStart } from './PlanStart';
import { SafeToSpend } from './SafeToSpend';
import { ShareAccounts } from './ShareAccounts';
import type { PlanController } from './usePlan';
import { WhatIf } from './WhatIf';

interface PlanPageProps {
  api: Api;
  meId: string;
  /** Owned by the shell (Dashboard or MobileHome), which also decides from it which page to open on. */
  plan: PlanController;
  onUnauthorized: () => void;
  /** After sharing changed here, so the rest of the app can catch up. */
  onAccountsChanged?: () => void;
}

/** "Our plan": one number, a short list, then the rest. The same page on the dashboard and the phone. */
export function PlanPage({ api, meId, plan: controller, onUnauthorized, onAccountsChanged }: PlanPageProps) {
  const { response, loadError, refresh } = controller;
  return (
    <div className="plan-page">
      {loadError && (
        <div className="notice notice-bad" role="alert">
          <span>{response ? `These figures may be out of date. ${loadError}` : loadError}</span>
          <button type="button" className="link plan-link" onClick={() => void refresh()}>Try again</button>
        </div>
      )}
      {!response && !loadError && <PageSkeleton />}
      {response && response.membership !== 'active' && (
        <PlanStart api={api} meId={meId} plan={controller} membership={response.membership} planExists={response.planExists} />
      )}
      {response?.membership === 'active' && (
        <ActivePlan api={api} meId={meId} plan={response.plan} controller={controller} onUnauthorized={onUnauthorized} onAccountsChanged={onAccountsChanged} />
      )}
    </div>
  );
}

function ActivePlan({ api, meId, plan, controller, onUnauthorized, onAccountsChanged }: Omit<PlanPageProps, 'plan'> & {
  plan: HouseholdPlanView;
  controller: PlanController;
}) {
  const [open, setOpen] = useState<'income' | 'share' | null>(null);
  const addIncome = () => setOpen('income');
  const share = () => setOpen('share');
  const asking = plan.members.filter((m) => m.status === 'pending');

  return (
    <>
      {asking.length > 0 && (
        <div className="notice plan-asking">
          <span>{asking.map((m) => m.displayName).join(' and ')} asked to join.</span>
          <button type="button" className="link plan-link" onClick={() => document.getElementById(PEOPLE_ID)?.scrollIntoView()}>Review</button>
        </div>
      )}
      <SafeToSpend plan={plan} />
      <NextSteps plan={plan} onAddIncome={addIncome} onShare={share} />
      <PaydayList plan={plan} controller={controller} />
      <CardsSection plan={plan} />
      <FundsSection api={api} plan={plan} controller={controller} />
      <MonthSection plan={plan} />
      <DebtSection plan={plan} />
      <WhatIf api={api} plan={plan} onUnauthorized={onUnauthorized} />
      <BonusSection api={api} plan={plan} controller={controller} />
      <PeopleSection api={api} meId={meId} plan={plan} controller={controller} onAddIncome={addIncome} onShare={share} />

      {open === 'income' && (
        <IncomeDialog
          onCancel={() => setOpen(null)}
          onSubmit={async (income) => {
            await controller.change(() => api.createPlanIncome(income));
            setOpen(null);
          }}
        />
      )}
      {open === 'share' && (
        <ShareAccounts
          api={api}
          meId={meId}
          onClose={() => setOpen(null)}
          onUnauthorized={onUnauthorized}
          onChanged={() => {
            void controller.refresh();
            onAccountsChanged?.();
          }}
        />
      )}
    </>
  );
}

/** What the plan still needs before its figures are complete. Gone once nothing is missing. */
function NextSteps({ plan, onAddIncome, onShare }: { plan: HouseholdPlanView; onAddIncome: () => void; onShare: () => void }) {
  const noPaycheck = plan.period === null;
  /** The figure also stays empty while the bank sends no balance for a checking account that is already shared. */
  const noChecking = !noPaycheck && plan.safeToSpend.amountCents === null && !plan.safeToSpend.checkingShared;
  const unshared = plan.yourUnsharedAccounts;
  if (!noPaycheck && !noChecking && unshared === 0) return null;
  return (
    <section className="card plan-steps" aria-label="Next steps">
      {noPaycheck && (
        <div>
          <p><strong>Add a paycheck.</strong> The plan works from one payday to the next.</p>
          <button type="button" className="primary" onClick={onAddIncome}>Add your paycheck</button>
        </div>
      )}
      {noChecking && (
        <div>
          <p><strong>Share the checking account</strong> your bills are paid from, so the plan can see what is in it.</p>
          <button type="button" className="primary" onClick={onShare}>Share a checking account</button>
        </div>
      )}
      {unshared > 0 && !noChecking && (
        <div>
          <p>
            {unshared === 1 ? 'One of your accounts isn\'t shared, so the plan leaves it out.' : `${unshared} of your accounts aren't shared, so the plan leaves them out.`} That's fine if you meant it.
          </p>
          <button type="button" onClick={onShare}>Choose what to share</button>
        </div>
      )}
    </section>
  );
}
