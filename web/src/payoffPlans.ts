import { useCallback, useEffect, useRef, useState } from 'react';
import { type Api, UnauthorizedError } from './api';
import type { PayoffPlanView, Scope } from './types';

const SCOPES: readonly Scope[] = ['personal', 'household'];

export type PayoffPlans = Record<Scope, PayoffPlanView | null>;

/**
 * The signed-in member's payment plans (personal and household), kept current for the Debt Payoff
 * page so it opens with today's figures instead of a loading state. Loaded when the dashboard
 * mounts (`ready` once that first load settles), and again on `refresh`: when the page opens,
 * after any change in the app that can move the plan (see `refreshingPlansAfterChanges`), on focus,
 * and on a timer. The server rebuilds each plan from current balances on every read. A read that
 * finds the session has ended calls `onUnauthorized`.
 */
export function usePayoffPlans(api: Api, onUnauthorized: () => void) {
  const [plans, setPlans] = useState<PayoffPlans>({ personal: null, household: null });
  const [errors, setErrors] = useState<Record<Scope, unknown>>({ personal: null, household: null });
  const [ready, setReady] = useState(false);
  /** Bumped per scope by every load, so only the newest response is applied. */
  const latest = useRef<Record<Scope, number>>({ personal: 0, household: 0 });

  /** Re-reads the plans; never throws (a failure is kept in `errors`, beside the last good plan). */
  const refresh = useCallback(
    async (scopes: readonly Scope[] = SCOPES) => {
      await Promise.all(
        scopes.map(async (scope) => {
          const seq = ++latest.current[scope];
          try {
            const plan = await api.getPayoffPlan(scope);
            if (seq !== latest.current[scope]) return;
            setPlans((prev) => ({ ...prev, [scope]: plan }));
            setErrors((prev) => ({ ...prev, [scope]: null }));
          } catch (err) {
            if (seq !== latest.current[scope]) return;
            if (err instanceof UnauthorizedError) return onUnauthorized();
            setErrors((prev) => ({ ...prev, [scope]: err }));
          }
        }),
      );
    },
    [api, onUnauthorized],
  );

  useEffect(() => {
    let discarded = false;
    setReady(false);
    void refresh().then(() => {
      if (!discarded) setReady(true);
    });
    return () => {
      discarded = true;
      // Drop responses still in flight.
      for (const scope of SCOPES) latest.current[scope] += 1;
    };
  }, [refresh]);

  return { plans, errors, ready, refresh };
}

/**
 * API calls that can change the signed-in member's payment plans: balances (linked payments too), debts, sharing,
 * income, targets, the plan itself. Their paychecks in the household plan count as income only while they are a
 * member of it, so joining and leaving are here; approving somebody else is not.
 */
const PLAN_CHANGES = [
  'setConnectionSharing', 'setAccountSharing', 'saveDebtTerms', 'setDebtResponsibility', 'addManualDebt', 'updateManualDebt', 'deleteManualDebt', 'syncConnection',
  'removeConnection', 'exchangePublicToken', 'completeReauth', 'updateProfile', 'saveProfile', 'createCategoryTarget', 'updateCategoryTarget',
  'archiveCategoryTarget', 'unarchiveCategoryTarget', 'setCategoryTargetSharing', 'activatePayoffStrategy', 'setExtraOverride',
  'linkTransactionToDebt', 'deleteManualTransaction', 'createPlanIncome', 'updatePlanIncome', 'deletePlanIncome', 'joinHouseholdPlan', 'removePlanMember',
] as const satisfies ReadonlyArray<keyof Api>;

/**
 * `api`, except that each call in PLAN_CHANGES re-reads the plans before it resolves. Whatever a
 * page shows after a change has finished, Debt Payoff already has the plan that follows from it.
 */
export function refreshingPlansAfterChanges(api: Api, refresh: () => Promise<void>): Api {
  const wrapped: Record<string, unknown> = { ...api };
  for (const name of PLAN_CHANGES) {
    const call = api[name] as (...args: unknown[]) => Promise<unknown>;
    wrapped[name] = async (...args: unknown[]) => {
      const out = await call(...args);
      await refresh();
      return out;
    };
  }
  return wrapped as Api;
}
