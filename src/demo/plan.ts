import type { Prisma } from '@prisma/client';
import { addDays, addMonths, defaultToleranceCents, payeeKey } from '../domain/recurring.js';
import { localIsoDay, targetNameKey } from '../domain/spending.js';
import { type DemoRows, userId } from './build.js';
import { EVENTS, INCOME, type Owner } from './profile.js';

/** Days the demo's household plan has been running. */
const PLAN_AGE_DAYS = 45;

/** Everyday bills in the demo's bank data that its plan tracks. */
const BILLS = ['Valley Power and Light', 'Clearline Internet', 'Clearline Mobile', 'BRIGHT DAYS CHILD CARE', 'CITY WATER DEPARTMENT'];

export interface DemoPlanRows {
  plan: Prisma.HouseholdPlanCreateManyInput;
  members: Prisma.PlanMemberCreateManyInput[];
  incomes: Prisma.PlanIncomeCreateManyInput[];
  funds: Prisma.PlanFundCreateManyInput[];
  entries: Prisma.PlanFundEntryCreateManyInput[];
  bonuses: Prisma.PlanBonusCreateManyInput[];
  bills: Prisma.RecurringSeriesCreateManyInput[];
  targets: Prisma.CategoryTargetCreateManyInput[];
}

/** The demo's household plan, with paychecks and bills read from the demo's own bank data. */
export function buildDemoPlan(rows: DemoRows, now: Date): DemoPlanRows {
  const today = localIsoDay(now);
  const startDate = addDays(today, -PLAN_AGE_DAYS);
  const latest = (find: (t: DemoRows['transactions'][number]) => boolean) =>
    rows.transactions.filter((t) => t.date <= today && find(t)).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
  // The bonus is paid apart from the salary, in its own month, and is far larger than a paycheck.
  const paycheck = (owner: Owner, label: string, payer: string, payFrequency: string, maxCents: number, endsOn: string | null): Prisma.PlanIncomeCreateManyInput[] => {
    const deposit = latest((t) => t.description === payer && -t.amountCents < maxCents);
    return deposit ? [{ userId: userId(owner), label, netCents: -deposit.amountCents, payFrequency, anchorPayday: deposit.date, endsOn }] : [];
  };
  const fund = (key: string, name: string, kind: string, targetCents: number, monthlyCents: number, savedCents: number, dueDate: string | null) => ({
    fund: { id: `demo_fund_${key}`, name, kind, targetCents, monthlyCents, dueDate },
    entry: { fundId: `demo_fund_${key}`, amountCents: savedCents, date: startDate, note: 'Moved from savings to start', createdAt: new Date(now.getTime() - PLAN_AGE_DAYS * 86_400_000) },
  });
  const year = Number(today.slice(0, 4)) + (today.slice(5) > '04-15' ? 1 : 0);
  const funds = [
    fund('tax', 'April taxes', 'tax', 400_000, 40_000, 220_000, `${year}-04-15`),
    fund('home', 'House and appliances', 'home', 300_000, 10_000, 80_000, null),
    fund('trip', 'Summer trip', 'travel', 200_000, 15_000, 30_000, `${year}-07-10`),
  ];
  const target = (owner: Owner, name: string, cadence: string, amountCents: number) => ({
    userId: userId(owner), name, cadence, amountCents, activeNameKey: targetNameKey(name), isShared: true,
  });

  return {
    plan: { startDate, cushionCents: 50_000, extraDebtMonthlyCents: 20_000, strategyId: 'avalanche' },
    members: [{ userId: userId('alex'), status: 'active' }, { userId: userId('sam'), status: 'active' }],
    incomes: [
      ...paycheck('alex', 'Lakeside paycheck', INCOME.alex.employer, 'BIWEEKLY', 700_000, null),
      ...paycheck('sam', 'Acme contract', INCOME.sam.payer, 'WEEKLY', 700_000, addDays(addMonths(`${EVENTS.contractEnds}-01`, 1), -1)),
    ],
    funds: funds.map((f) => f.fund),
    entries: funds.map((f) => f.entry),
    bonuses: [
      {
        label: 'Spring bonus', expectedNetCents: 1_900_000, expectedOn: `${year}-03-15`,
        allocationsJson: JSON.stringify([
          { kind: 'tax', label: 'April taxes', amountCents: 180_000 },
          { kind: 'debt', label: 'Beacon Rewards', amountCents: 1_200_000 },
          { kind: 'fun', label: 'Long weekend away', amountCents: 150_000 },
        ]),
      },
    ],
    bills: BILLS.flatMap((payee) => {
      const key = payeeKey(payee);
      const paid = latest((t) => payeeKey(`${t.merchantName ?? ''} ${t.description}`).includes(key));
      if (!paid) return [];
      return [{
        userId: userId('alex'), payee, payeeKey: key, cadence: 'monthly', expectedAmountCents: paid.amountCents, amountToleranceCents: Math.max(2_000, defaultToleranceCents(paid.amountCents)),
        source: 'user', lastPaidDate: paid.date, lastPaidCents: paid.amountCents, nextDueDate: addMonths(paid.date, 1), isShared: true,
      }];
    }),
    targets: [
      target('alex', 'Groceries', 'weekly', 35_000),
      target('alex', 'Eating out', 'weekly', 15_000),
      target('alex', "Alex's own money", 'monthly', 30_000),
      target('sam', 'Gas', 'monthly', 50_000),
      target('sam', "Sam's own money", 'monthly', 30_000),
    ],
  };
}
