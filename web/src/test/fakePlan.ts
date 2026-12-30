import type {
  BonusAllocation, CardWatch, HouseholdPlanResponse, HouseholdPlanView, PaydayItem, PlanBonusView, PlanFundView, PlanIncomeView, WhatIfResult,
} from '../types';
import { type FakeAccount, type FakeRequest, reply, type Routes } from './fakeServer';

// The fake household plan keeps what people save (members, ticks, funds, bonuses, incomes, settings). It doesn't redo
// the server's math: a test sets the figures it cares about on `server.plan.view`.

export const planIncome = (over: Partial<PlanIncomeView> = {}): PlanIncomeView => ({
  id: 'inc_1', userId: 'u_alex', ownerDisplayName: 'Alex', label: 'Hospital job', netCents: 420000, payFrequency: 'BIWEEKLY',
  anchorPayday: '2026-10-30', endsOn: null, nextPayday: '2026-11-13', monthlyCents: 910000, ...over,
});
export const planFund = (over: Partial<PlanFundView> = {}): PlanFundView => ({
  id: 'fund_tax', name: 'Taxes', kind: 'tax', targetCents: 600000, dueDate: '2027-04-15', monthlyCents: 100000, savedCents: 150000,
  neededMonthlyCents: 90000, onTrack: true, ...over,
});
export const paydayItem = (over: Partial<PaydayItem> = {}): PaydayItem => ({
  key: 'debt:acc_venture', kind: 'debt', label: 'Venture minimum', amountCents: 4000, dueDate: '2026-11-10', done: false, paidByBank: false, doneBy: null, ...over,
});
export const cardWatch = (over: Partial<CardWatch> = {}): CardWatch => ({
  accountId: 'acc_venture', name: 'Venture', ownerDisplayName: 'Alex', balanceCents: 120000, startBalanceCents: 150000, changeCents: -30000, newPurchasesCents: 0, ...over,
});
export const planBonus = (over: Partial<PlanBonusView> = {}): PlanBonusView => ({
  id: 'bonus_1', label: 'Spring bonus', expectedNetCents: 5000000, expectedOn: '2027-03-01',
  allocations: [{ kind: 'tax', label: 'April taxes', amountCents: 2000000 }], unallocatedCents: 3000000, ...over,
});

/** A plan with a paycheck and shared checking, as of Nov 5 2026. */
export const planView = (over: Partial<HouseholdPlanView> = {}): HouseholdPlanView => ({
  asOf: '2026-11-05', startDate: '2026-10-01', cushionCents: 50000, extraDebtMonthlyCents: 20000, strategyId: 'avalanche',
  members: [{ userId: 'u_alex', displayName: 'Alex', status: 'active' }],
  incomes: [planIncome()],
  safeToSpend: {
    amountCents: 64000, checkingShared: true, shortCents: 0, through: '2026-11-12', checkingCents: 250000, cushionCents: 50000,
    fundsHeldInCheckingCents: 0, newCardPurchasesCents: 6000, tightestDay: '2026-11-12',
  },
  period: { start: '2026-10-30', end: '2026-11-12', nextPayday: '2026-11-13' },
  payday: [paydayItem(), paydayItem({ key: 'fund:fund_tax', kind: 'fund', label: 'Taxes', amountCents: 46000, dueDate: null })],
  monthly: {
    incomeCents: 910000, debtMinimumsCents: 300000, billsCents: 200000, everydayTargetsCents: 250000, fundsCents: 100000, extraDebtCents: 20000, leftCents: 40000,
    actual: { months: 3, moneyInCents: 905000, spendingCents: 655000, debtPaymentsCents: 350000, newCardPurchasesCents: 180000 },
  },
  debt: { totalOwedCents: 80000000, cosignedCents: 35000000, debtFreeMonth: '2041-06', totalInterestCents: 21000000, target: { accountId: 'acc_venture', name: 'Venture' } },
  cards: [cardWatch()],
  funds: [planFund()],
  bonuses: [],
  warnings: [],
  yourUnsharedAccounts: 0,
  ...over,
});

/** The figures of a plan nobody has added anything to yet. */
export const emptyPlanView = (over: Partial<HouseholdPlanView> = {}): HouseholdPlanView =>
  planView({
    cushionCents: 0, extraDebtMonthlyCents: 0, incomes: [], period: null, payday: [], cards: [], funds: [],
    safeToSpend: { amountCents: null, checkingShared: false, shortCents: 0, through: null, checkingCents: 0, cushionCents: 0, fundsHeldInCheckingCents: 0, newCardPurchasesCents: 0, tightestDay: null },
    monthly: { incomeCents: 0, debtMinimumsCents: 0, billsCents: 0, everydayTargetsCents: 0, fundsCents: 0, extraDebtCents: 0, leftCents: 0, actual: null },
    debt: { totalOwedCents: 0, cosignedCents: 0, debtFreeMonth: null, totalInterestCents: null, target: null },
    ...over,
  });

export interface FakePlan {
  /** Null: nobody has started a plan. */
  view: HouseholdPlanView | null;
  whatIf: WhatIfResult;
}

export const fakePlan = (): FakePlan => ({
  view: null,
  whatIf: {
    before: { monthlyLeftCents: 40000, totalOwedCents: 80000000, debtFreeMonth: '2041-06', totalInterestCents: 21000000 },
    after: { monthlyLeftCents: 130000, totalOwedCents: 73500000, debtFreeMonth: '2040-02', totalInterestCents: 18000000 },
    cashNeededCents: 500000,
  },
});

export function planRoutes(session: { user: FakeAccount | null }, plan: FakePlan): Routes {
  let seq = 1;
  const me = () => session.user!;
  const idOf = (req: FakeRequest) => decodeURIComponent(req.path.split('/')[4]!);
  const respond = (): HouseholdPlanResponse => {
    const membership = plan.view?.members.find((m) => m.userId === me().id)?.status ?? 'none';
    if (membership === 'active') return { membership, planExists: true, plan: structuredClone(plan.view!) };
    return { membership, planExists: plan.view !== null, plan: null };
  };
  const active = (then: (view: HouseholdPlanView, req: FakeRequest) => unknown) => (req: FakeRequest) =>
    plan.view?.members.some((m) => m.userId === me().id && m.status === 'active')
      ? (then(plan.view, req) ?? respond())
      : reply(403, { error: 'Only people in the plan can do that' });
  const undecided = (net: number, allocations: BonusAllocation[]) => net - allocations.reduce((s, a) => s + a.amountCents, 0);

  return {
    'GET /api/household-plan': respond,
    'POST /api/household-plan/join': () => {
      const { id: userId, displayName } = me();
      if (!plan.view) plan.view = emptyPlanView({ members: [{ userId, displayName, status: 'active' }] });
      else if (!plan.view.members.some((m) => m.userId === userId)) plan.view.members.push({ userId, displayName, status: 'pending' });
      return respond();
    },
    'POST /api/household-plan/members/:id/approve': active((view, req) => {
      const member = view.members.find((m) => m.userId === idOf(req));
      if (!member) return reply(404, { error: 'Nobody with that id asked to join' });
      member.status = 'active';
    }),
    'DELETE /api/household-plan/members/:id': (req: FakeRequest) => {
      if (plan.view) plan.view.members = plan.view.members.filter((m) => m.userId !== idOf(req));
      return reply(204);
    },
    'PATCH /api/household-plan': active((view, req) => void Object.assign(view, req.body)),
    'POST /api/household-plan/incomes': active((view, req) => {
      const income = planIncome({ ...req.body, id: `inc_new_${seq++}`, userId: me().id, ownerDisplayName: me().displayName });
      view.incomes.push(income);
      view.period ??= { start: '2026-10-30', end: '2026-11-12', nextPayday: '2026-11-13' };
    }),
    'PATCH /api/household-plan/incomes/:id': active((view, req) => void Object.assign(view.incomes.find((i) => i.id === idOf(req))!, req.body)),
    'DELETE /api/household-plan/incomes/:id': active((view, req) => {
      view.incomes = view.incomes.filter((i) => i.id !== idOf(req));
      return reply(204);
    }),
    'POST /api/household-plan/funds': active((view, req) =>
      void view.funds.push(planFund({ ...req.body, id: `fund_new_${seq++}`, savedCents: 0, neededMonthlyCents: null }))),
    'PATCH /api/household-plan/funds/:id': active((view, req) => {
      if (req.body?.isArchived) view.funds = view.funds.filter((f) => f.id !== idOf(req));
      else Object.assign(view.funds.find((f) => f.id === idOf(req))!, req.body);
    }),
    'POST /api/household-plan/funds/:id/entries': active((view, req) => {
      view.funds.find((f) => f.id === idOf(req))!.savedCents += Number(req.body!.amountCents);
    }),
    'POST /api/household-plan/bonuses': active((view, req) => {
      const bonus = planBonus({ ...req.body, id: `bonus_new_${seq++}` });
      view.bonuses.push({ ...bonus, unallocatedCents: undecided(bonus.expectedNetCents, bonus.allocations) });
    }),
    'PATCH /api/household-plan/bonuses/:id': active((view, req) => {
      const bonus = Object.assign(view.bonuses.find((b) => b.id === idOf(req))!, req.body);
      bonus.unallocatedCents = undecided(bonus.expectedNetCents, bonus.allocations);
    }),
    'DELETE /api/household-plan/bonuses/:id': active((view, req) => {
      view.bonuses = view.bonuses.filter((b) => b.id !== idOf(req));
      return reply(204);
    }),
    'PUT /api/household-plan/payday-checks': active((view, req) => {
      const item = view.payday.find((i) => i.key === req.body!.itemKey);
      if (!item) return reply(404, { error: 'That item is not on this payday list' });
      item.done = req.body!.done === true;
      item.doneBy = item.done ? me().displayName : null;
    }),
    'POST /api/household-plan/what-if': active(() => plan.whatIf),
  };
}
