import { describe, expect, it, vi } from 'vitest';
import type { Api } from './api';
import { refreshingPlansAfterChanges } from './payoffPlans';

describe('refreshingPlansAfterChanges', () => {
  // Balances and minimums come from debts and linked payments; take-home comes from an active plan member's paychecks.
  it.each([
    'linkTransactionToDebt', 'deleteManualTransaction', 'createPlanIncome', 'updatePlanIncome', 'deletePlanIncome', 'joinHouseholdPlan', 'removePlanMember',
  ] as const)('re-reads the plans after %s, before it resolves', async (name) => {
    const order: string[] = [];
    const call = vi.fn(async () => {
      order.push('saved');
      return 'result';
    });
    const api = refreshingPlansAfterChanges({ [name]: call } as unknown as Api, async () => void order.push('refreshed'));

    const out = await (api[name] as unknown as (...args: unknown[]) => Promise<unknown>)('id', 'value');

    expect(out).toBe('result');
    expect(call).toHaveBeenCalledWith('id', 'value');
    expect(order).toEqual(['saved', 'refreshed']);
  });
});
