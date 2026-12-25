import type { Api } from '../../api';
import { ActionButton } from './parts';
import type { PlanController } from './usePlan';

/** What someone sees before they are part of a plan: start one, ask to join, or wait for an answer. */
export function PlanStart({ api, meId, plan, membership, planExists }: {
  api: Api;
  meId: string;
  plan: PlanController;
  membership: 'none' | 'pending';
  planExists: boolean;
}) {
  if (membership === 'pending') {
    return (
      <div className="card plan-start">
        <h2>Waiting for a yes</h2>
        <p>You asked to join. Someone already in the plan can approve it on their Our plan page, under People and settings.</p>
        <div className="row">
          <ActionButton className="primary" onAction={plan.refresh}>Check again</ActionButton>
          <ActionButton onAction={() => plan.change(() => api.removePlanMember(meId))}>Take back my request</ActionButton>
        </div>
      </div>
    );
  }
  return (
    <div className="card plan-start">
      <h2>{planExists ? 'Your household has a plan' : 'One plan for the whole household'}</h2>
      <p>
        {planExists
          ? 'Ask to join, and someone already in it can approve you. You will then both see the same figures.'
          : 'See what is safe to spend until the next payday, and what to pay when a paycheck lands. It counts only the accounts you choose to share, and it never moves any money.'}
      </p>
      <div className="row">
        <ActionButton className="primary" onAction={() => plan.change(() => api.joinHouseholdPlan())}>
          {planExists ? 'Ask to join' : 'Start our plan'}
        </ActionButton>
      </div>
    </div>
  );
}
