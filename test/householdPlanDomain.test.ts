import { describe, expect, it } from 'vitest';
import {
  type BankTransaction,
  type BillInput,
  billsWithoutDebtPayments,
  buildHouseholdPlan,
  type CheckInput,
  currentPeriod,
  type FundInput,
  fundView,
  type HouseholdDebt,
  type IncomeInput,
  nextPayday,
  paydaysBetween,
  type PlanInput,
  prorateCents,
  whatIf,
} from '../src/domain/householdPlan.js';
import { paymentCycle } from '../src/domain/debtPayments.js';

const TODAY = '2026-12-21';

const income = (over: Partial<IncomeInput> = {}): IncomeInput => ({
  id: 'pay', userId: 'alex', ownerDisplayName: 'Alex', label: 'Alex pay', netCents: 200_000, payFrequency: 'BIWEEKLY', anchorPayday: '2026-12-18', endsOn: null, ...over,
});
const fund = (over: Partial<FundInput> = {}): FundInput => {
  const savedCents = over.savedCents ?? 0;
  return { id: 'f', name: 'Taxes', kind: 'tax', targetCents: 1_000_000, dueDate: null, monthlyCents: 0, savedCents, settledSavedCents: savedCents, ...over };
};
const bill = (over: Partial<BillInput> = {}): BillInput => ({
  id: 'b', payee: 'Water', cadence: 'monthly', expectedAmountCents: 10_000, amountToleranceCents: 500, lastPaidDate: null, lastPaidCents: null, nextDueDate: '2026-12-28', payments: [], ...over,
});
/** A debt as DebtService would report it on `today`, from the payments linked to it. */
const debt = (over: Partial<HouseholdDebt> = {}, today = TODAY): HouseholdDebt => {
  const base = {
    accountId: 'd', name: 'Car loan', balanceOwedCents: 1_000_000, aprBps: 600, minimumPaymentCents: 30_000, nextPaymentDueDate: '2026-12-28' as string | null,
    dueDateSource: 'provider' as const, manualPaymentDueDay: null, paymentMatch: null, responsibility: null, payments: [] as HouseholdDebt['payments'], ...over,
  };
  const cycle = paymentCycle(base.nextPaymentDueDate, today, base.manualPaymentDueDay);
  const paid = base.payments.filter((p) => p.date >= cycle.start && p.date <= cycle.end).reduce((s, p) => s + p.cents, 0);
  return { ...base, cycleStart: cycle.start, cycleEnd: cycle.end, paidThisCycleCents: paid, paidThisCycle: paid > 0 && paid >= (base.minimumPaymentCents ?? 0) };
};
const check = (itemKey: string, over: Partial<CheckInput> = {}): CheckInput => ({ periodStart: '2026-12-18', itemKey, amountCents: 1_000, doneBy: 'Blair', day: '2026-12-20', settled: true, ...over });
const tx = (over: Partial<BankTransaction> = {}): BankTransaction => ({
  accountId: 'card', onCard: true, amountCents: 5_000, date: '2026-12-20', description: 'SHOP', merchantName: null, category: null, linkedDebtAccountId: null, pending: false, ...over,
});
const input = (over: Partial<PlanInput> = {}): PlanInput => ({
  today: TODAY, startDate: '2026-12-01', cushionCents: 0, extraDebtMonthlyCents: 0, strategyId: 'avalanche', incomes: [income()], checkingCents: 100_000, checkingShared: true, savingsCents: 0,
  funds: [], bills: [], debts: [], targets: [], checks: [], cards: [], transactions: [], dataSince: null, staleBanks: [], missingBalances: [], oldBalances: [], ...over,
});
const build = (over: Partial<PlanInput> = {}) => buildHouseholdPlan(input(over), { members: [], bonuses: [], yourUnsharedAccounts: 0 });
const safe = (over: Partial<PlanInput> = {}) => {
  const s = build(over).safeToSpend;
  return s.amountCents === null ? null : s.amountCents - s.shortCents;
};

describe('paydays', () => {
  it('steps weekly and biweekly both ways from the anchor', () => {
    expect(paydaysBetween(income({ payFrequency: 'WEEKLY' }), '2026-12-05', '2026-12-31')).toEqual(['2026-12-11', '2026-12-18', '2026-12-25']);
    expect(paydaysBetween(income(), '2026-11-25', '2027-01-15')).toEqual(['2026-12-04', '2026-12-18', '2027-01-01', '2027-01-15']);
  });
  it('clamps monthly paydays to short months without drifting', () => {
    expect(paydaysBetween(income({ payFrequency: 'MONTHLY', anchorPayday: '2026-12-31' }), '2027-01-01', '2027-04-30')).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  });
  it('pays semi-monthly on the 15th and last day, or on the 1st and 16th', () => {
    const last = ['2027-01-15', '2027-01-31', '2027-02-15', '2027-02-28'];
    for (const anchorPayday of ['2026-12-15', '2026-11-30', '2026-12-31', '2026-02-28']) {
      expect(paydaysBetween(income({ payFrequency: 'SEMI_MONTHLY', anchorPayday }), '2027-01-01', '2027-02-28')).toEqual(last);
    }
    for (const anchorPayday of ['2026-12-01', '2026-12-16']) {
      expect(paydaysBetween(income({ payFrequency: 'SEMI_MONTHLY', anchorPayday }), '2027-02-01', '2027-02-28')).toEqual(['2027-02-01', '2027-02-16']);
    }
  });
  it('stops after the end date, and a job that has not begun pays nothing before its first payday', () => {
    expect(nextPayday(income({ endsOn: '2026-12-31' }), TODAY)).toBeNull();
    expect(nextPayday(income({ endsOn: '2027-01-01' }), TODAY)).toBe('2027-01-01');
    expect(nextPayday(income({ anchorPayday: '2027-02-05' }), TODAY)).toBe('2027-02-05');
  });
});

describe('the pay period', () => {
  it('runs from the latest payday of anyone to the day before the next', () => {
    const other = income({ id: 'x', anchorPayday: '2026-12-15', payFrequency: 'SEMI_MONTHLY' });
    expect(currentPeriod([income(), other], TODAY)).toEqual({ start: '2026-12-18', end: '2026-12-30', nextPayday: '2026-12-31', previousStart: '2026-12-15' });
    expect(currentPeriod([income()], '2026-12-18')).toMatchObject({ start: '2026-12-18', nextPayday: '2027-01-01' });
  });
  it('ignores the made-up past paydays of a job that starts later, but accepts the next payday as an anchor', () => {
    expect(currentPeriod([income(), income({ id: 'new', payFrequency: 'WEEKLY', anchorPayday: '2027-02-01' })], TODAY)!.start).toBe('2026-12-18');
    expect(currentPeriod([income({ anchorPayday: '2027-01-01' })], TODAY)!.start).toBe('2026-12-18');
  });
  it('is null when no payday is ahead', () => {
    expect(currentPeriod([], TODAY)).toBeNull();
    expect(build({ incomes: [income({ endsOn: '2026-12-20' })] })).toMatchObject({ period: null, payday: [], safeToSpend: { amountCents: null, shortCents: 0 }, monthly: { incomeCents: 0 } });
  });
  it('prorates a year of periods to twelve months', () => {
    expect(prorateCents(100_000, 365)).toBe(1_200_000);
    expect(prorateCents(100_000, 14)).toBe(46_027);
  });
});

describe('safe to spend', () => {
  it('is null without an income or a shared checking account', () => {
    expect(safe({ incomes: [] })).toBeNull();
    expect(safe({ checkingCents: null })).toBeNull();
  });
  it('takes the lowest day, not the balance on payday', () => {
    // Due after the next payday, and more than that paycheck brings.
    const s = build({ bills: [bill({ expectedAmountCents: 250_000, nextDueDate: '2027-01-05' })] }).safeToSpend;
    expect(s).toMatchObject({ amountCents: 50_000, tightestDay: '2027-01-05', through: '2026-12-31' });
  });
  it('subtracts bills and minimums, late ones today, and shows how short it is', () => {
    expect(safe({ bills: [bill()], debts: [debt()] })).toBe(60_000);
    expect(build({ bills: [bill({ nextDueDate: '2026-12-19', expectedAmountCents: 130_000 })] }).safeToSpend).toMatchObject({ amountCents: 0, shortCents: 30_000, tightestDay: TODAY });
  });
  it("never adds today's paycheck, which may already be in the balance", () => {
    expect(safe({ today: '2026-12-18' })).toBe(100_000);
  });
  it('looks as far as the next payday when that is more than 35 days off', () => {
    expect(safe({ incomes: [income({ anchorPayday: '2027-03-01', payFrequency: 'MONTHLY' })], bills: [bill()] })).toBe(70_000);
  });
  it('keeps the cushion, funds savings do not cover, and this period\'s card purchases', () => {
    const s = build({
      cushionCents: 10_000, savingsCents: 20_000, funds: [fund({ savedCents: 50_000 })],
      transactions: [tx(), tx({ pending: true, amountCents: 1_000 }), tx({ date: '2026-12-17', amountCents: 700 }), tx({ amountCents: -9_000 }), tx({ category: 'TRANSFER_OUT' })],
    }).safeToSpend;
    expect(s).toMatchObject({ fundsHeldInCheckingCents: 30_000, newCardPurchasesCents: 6_000 });
    // The previous period's $7.00 is still to be paid back too.
    expect(s.amountCents).toBe(100_000 - 10_000 - 30_000 - 6_000 - 700);
  });
  it('starts everyday targets on the next payday', () => {
    // $8,000 a month over January 1 to 24, against two $2,000 paychecks.
    const s = build({ targets: [{ id: 't', monthlyCents: 800_000 }] }).safeToSpend;
    expect(s.amountCents! - s.shortCents).toBe(100_000 + 2 * 200_000 - Math.ceil((800_000 * 12 * 24) / 365));
    expect(s.tightestDay).toBe('2027-01-24');
  });
  it('does not rise when an item is ticked until the balance has been read again', () => {
    const bills = [bill()];
    const before = safe({ bills });
    const tick = check('bill:b:2026-12-28', { amountCents: 10_000 });
    expect(safe({ bills, checks: [{ ...tick, settled: false }] })).toBe(before);
    expect(safe({ bills, checks: [tick], checkingCents: 90_000 })).toBe(before);

    const monthlyCents = 50_000;
    const amountCents = prorateCents(monthlyCents, 14);
    const unticked = safe({ funds: [fund({ monthlyCents })], savingsCents: 500_000 });
    const ticked = fund({ monthlyCents, savedCents: amountCents, settledSavedCents: 0 });
    expect(safe({ funds: [ticked], savingsCents: 500_000, checks: [check('fund:f', { amountCents, settled: false })] })).toBe(unticked);
  });
});

describe('the payday list', () => {
  it('lists late items first, then cards, funds with tax first, and extra', () => {
    const { payday } = build({
      bills: [bill(), bill({ id: 'late', payee: 'Oil', nextDueDate: '2026-12-10' }), bill({ id: 'next', nextDueDate: '2027-01-01' })],
      debts: [debt({ nextPaymentDueDate: '2026-12-22' })],
      funds: [fund({ id: 'trip', kind: 'travel', monthlyCents: 10_000 }), fund({ monthlyCents: 20_000 }), fund({ id: 'full', monthlyCents: 500, targetCents: 100, savedCents: 100 })],
      transactions: [tx({ date: '2026-12-10' })], extraDebtMonthlyCents: 30_000,
    });
    expect(payday.map((i) => i.key)).toEqual(['bill:late:2026-12-10', 'debt:d', 'bill:b:2026-12-28', 'cards', 'fund:f', 'fund:trip', 'extra']);
    expect(payday.at(-1)).toMatchObject({ label: 'Extra to Car loan', amountCents: prorateCents(30_000, 14), done: false });
  });
  it('never asks for card purchases from before the plan started', () => {
    // One the period before, one this period, both before the plan's first day.
    const transactions = [tx({ date: '2026-12-10' }), tx({ date: '2026-12-19' })];
    const fresh = build({ transactions, startDate: TODAY });
    expect(fresh.payday).toEqual([]);
    expect(fresh.safeToSpend).toMatchObject({ newCardPurchasesCents: 0, amountCents: 100_000 });
    expect(build({ transactions, startDate: '2026-12-19' }).safeToSpend.newCardPurchasesCents).toBe(5_000);
  });
  it('shows what the bank saw paid as done', () => {
    const { payday } = build({
      bills: [bill({ lastPaidDate: '2026-12-19', lastPaidCents: 9_900, nextDueDate: '2027-01-19' })],
      debts: [debt({ payments: [{ date: '2026-12-19', cents: 30_000 }] })],
    });
    expect(payday).toEqual([
      expect.objectContaining({ key: 'bill:b:2026-12-19', amountCents: 9_900, done: true, paidByBank: true, doneBy: null }),
      expect.objectContaining({ key: 'debt:d', done: true, paidByBank: true }),
    ]);
  });
  it('remembers a tick from an earlier period for that due date only', () => {
    const bills = [bill({ nextDueDate: '2026-12-16' })];
    expect(build({ bills }).payday).toHaveLength(1);
    expect(build({ bills, checks: [check('bill:b:2026-12-16', { periodStart: '2026-12-04' })] }).payday).toEqual([]);
    // Next month's is still counted.
    expect(safe({ bills, checks: [check('bill:b:2026-12-16', { periodStart: '2026-12-04' })], incomes: [income({ netCents: 1 })] })).toBeLessThan(100_000);
  });
  it('counts every due date missed since the plan started, and one from before it', () => {
    const bills = [bill({ cadence: 'weekly', nextDueDate: '2026-10-06' })];
    expect(build({ bills, startDate: '2026-12-10' }).payday.map((i) => i.dueDate)).toEqual(['2026-12-08', '2026-12-15', '2026-12-22', '2026-12-29']);
  });
});

describe('debt minimums', () => {
  const amount = (d: HouseholdDebt, over: Partial<PlanInput> = {}) => build({ debts: [d], ...over }).payday.find((i) => i.key === 'debt:d');
  it('asks for one with no due date now', () => {
    expect(amount(debt({ nextPaymentDueDate: null }))).toMatchObject({ dueDate: null, amountCents: 30_000, done: false });
    // December's now, and January's on the 1st.
    expect(safe({ debts: [debt({ nextPaymentDueDate: null })], incomes: [income({ netCents: 1 })] })).toBe(40_001);
  });
  it('asks only for the rest after a part payment', () => {
    expect(amount(debt({ payments: [{ date: '2026-12-19', cents: 10_000 }] }))!.amountCents).toBe(20_000);
  });
  it('shows the whole minimum once the bank saw it paid', () => {
    const paidInFull = { amountCents: 30_000, done: true, paidByBank: true };
    expect(amount(debt({ payments: [{ date: '2026-12-19', cents: 30_000 }] }))).toMatchObject(paidInFull);
    // The same for a "due on the Nth" date that has just moved on.
    expect(amount(debt({ nextPaymentDueDate: '2027-01-20', dueDateSource: 'manual', payments: [{ date: '2026-12-18', cents: 30_000 }] }))).toMatchObject(paidInFull);
  });
  it('keeps a missed "due on the Nth" payment after the date has moved on', () => {
    const missed = debt({ nextPaymentDueDate: '2027-01-20', dueDateSource: 'manual' });
    expect(amount(missed)).toMatchObject({ dueDate: '2026-12-20', done: false });
    expect(amount(debt({ nextPaymentDueDate: '2027-01-20' }))).toBeUndefined();
    // A payment posted just after the date pays that one, not January's as well.
    const paidLate = debt({ nextPaymentDueDate: '2027-01-20', dueDateSource: 'manual', payments: [{ date: '2026-12-21', cents: 30_000 }] });
    expect(paidLate.paidThisCycle).toBe(true);
    expect(amount(paidLate)).toMatchObject({ dueDate: '2026-12-20', paidByBank: true });
    expect(safe({ debts: [paidLate], incomes: [income({ netCents: 1 })] })).toBe(70_002);
  });
  it('a tick does not cover the next due date', () => {
    const ticked = [check('debt:d', { amountCents: 30_000 })];
    expect(safe({ debts: [debt({ nextPaymentDueDate: '2027-01-20' })], checks: ticked, incomes: [income({ netCents: 1 })] })).toBe(70_002);
    expect(amount(debt({ nextPaymentDueDate: '2027-01-20' }), { checks: ticked })).toMatchObject({ done: true, doneBy: 'Blair', amountCents: 30_000 });
  });
  describe('which month a tick was for', () => {
    // $50 a month, paydays every two weeks from January 15, 2027 (or from `anchorPayday`), 1 cent each so that they show.
    const monthly = (today: string, over: Partial<HouseholdDebt>) => debt({ minimumPaymentCents: 5_000, ...over }, today);
    const plan = (today: string, over: Partial<HouseholdDebt>, checks: CheckInput[] = [], anchorPayday = '2027-01-15', more: Partial<PlanInput> = {}) => {
      const all = { today, startDate: '2027-01-01', incomes: [income({ anchorPayday, netCents: 1 })], debts: [monthly(today, over)], checks, ...more };
      return { item: build(all).payday.find((i) => i.key === 'debt:d'), safe: safe(all) };
    };
    const tick = (periodStart: string, day: string, amountCents = 5_000) => check('debt:d', { periodStart, day, amountCents });
    const onThe10th = (nextPaymentDueDate: string) => ({ nextPaymentDueDate, dueDateSource: 'manual' as const, manualPaymentDueDay: 10 });

    it('a late tick is not for the next due date', () => {
      const late = [tick('2027-01-15', '2027-01-20')];
      // January's is done, in that pay period and the next one.
      expect(plan('2027-01-20', onThe10th('2027-02-10'), late).item).toMatchObject({ done: true, amountCents: 5_000 });
      expect(plan('2027-01-29', onThe10th('2027-02-10'), late).item).toMatchObject({ dueDate: '2027-02-10', amountCents: 5_000, done: false });
      // February's and March's both come off.
      const february = plan('2027-02-12', onThe10th('2027-03-10'), late);
      expect(february.item).toMatchObject({ dueDate: '2027-02-10', amountCents: 5_000, done: false });
      expect(february.safe).toBe(90_001);
    });
    it("a late tick is not for a bank's next due date that has just passed", () => {
      const february = plan('2027-02-12', { nextPaymentDueDate: '2027-02-10' }, [tick('2027-01-15', '2027-01-20')]);
      expect(february.item).toMatchObject({ dueDate: '2027-02-10', amountCents: 5_000, done: false });
      expect(february.safe).toBe(90_001);
    });
    it('a tick made before the due date still counts once it has passed', () => {
      // On the payday before, and on that period's last day.
      for (const early of [tick('2027-01-29', '2027-01-29'), tick('2027-01-29', '2027-02-11')]) {
        for (const over of [onThe10th('2027-03-10'), { nextPaymentDueDate: '2027-02-10' }]) {
          expect(plan('2027-02-12', over, [early])).toEqual({ item: undefined, safe: 95_001 });
        }
      }
    });
    it('unticking asks for it again', () => {
      const ticked = plan('2027-01-29', onThe10th('2027-02-10'), [tick('2027-01-15', '2027-01-20'), tick('2027-01-29', '2027-01-29')]);
      expect(ticked.item).toMatchObject({ done: true });
      const unticked = plan('2027-01-29', onThe10th('2027-02-10'), [tick('2027-01-15', '2027-01-20')]);
      expect(unticked.item).toMatchObject({ done: false, amountCents: 5_000 });
      expect(ticked.safe! - unticked.safe!).toBe(5_000);
    });
    it('one tick clears both months of a debt with no due date', () => {
      const noDate = { nextPaymentDueDate: null };
      const from = '2027-01-25';
      expect(plan(from, noDate, [], from)).toMatchObject({ item: { amountCents: 10_000, done: false }, safe: 90_000 });
      const both = [tick(from, from, 10_000)];
      expect(plan(from, noDate, both, from)).toMatchObject({ item: { amountCents: 10_000, done: true }, safe: 100_000 });
      expect(plan('2027-02-03', noDate, both, from)).toMatchObject({ item: { done: true }, safe: 95_002 });
      // February isn't asked for again; March still is.
      expect(plan('2027-02-08', noDate, both, from)).toEqual({ item: undefined, safe: 95_001 });
      expect(plan('2027-03-08', noDate, both, from).item).toMatchObject({ amountCents: 5_000, done: false });
    });
    it('a tick in a pay period that ends within the month is for that month only', () => {
      // January 11 to 24, with no due date.
      const january = [tick('2027-01-11', '2027-01-12')];
      expect(plan('2027-01-25', { nextPaymentDueDate: null }, january, '2027-01-25').item).toMatchObject({ dueDate: '2027-02-01', amountCents: 5_000, done: false });
    });
    it('one tick clears a late month and the next when the list asked for both, over the new year too', () => {
      // Paid on the 15th of each month: December 15 to January 14 asks for December 10 and January 10.
      const more = { startDate: '2026-12-01', incomes: [income({ payFrequency: 'MONTHLY', anchorPayday: '2026-12-15', netCents: 1 })] };
      expect(plan('2026-12-20', onThe10th('2027-01-10'), [], undefined, more).item).toMatchObject({ dueDate: '2026-12-10', amountCents: 10_000 });
      const both = [tick('2026-12-15', '2026-12-20', 10_000)];
      expect(plan('2027-01-16', onThe10th('2027-02-10'), both, undefined, more).item).toMatchObject({ dueDate: '2027-02-10', amountCents: 5_000, done: false });
    });
    it('a new job that has not begun, or an ended one, does not change what an earlier tick covered', () => {
      const early = [tick('2027-01-29', '2027-01-29')];
      const job = income({ anchorPayday: '2027-01-15', netCents: 1 });
      const later = income({ id: 'new', payFrequency: 'WEEKLY', anchorPayday: '2027-03-05', netCents: 1 });
      const ended = income({ id: 'old', payFrequency: 'WEEKLY', anchorPayday: '2027-01-08', endsOn: '2027-01-22', netCents: 1 });
      expect(plan('2027-02-12', onThe10th('2027-03-10'), early, undefined, { incomes: [ended, job, later] }).item).toBeUndefined();
    });
  });
  describe('due on the 31st', () => {
    const on = (today: string, anchorPayday: string, nextPaymentDueDate: string, over: Partial<HouseholdDebt> = {}, checks: CheckInput[] = []) =>
      amount(debt({ nextPaymentDueDate, dueDateSource: 'manual', manualPaymentDueDay: 31, ...over }, today), {
        today, startDate: '2027-01-01', incomes: [income({ payFrequency: 'MONTHLY', anchorPayday })], checks,
      });
    it("does not take a second payment in January for February's", () => {
      const payments = [{ date: '2027-01-05', cents: 30_000 }, { date: '2027-01-30', cents: 30_000 }];
      expect(on('2027-02-10', '2027-02-05', '2027-02-28', { payments }))
        .toMatchObject({ dueDate: '2027-02-28', amountCents: 30_000, done: false });
    });
    it("does not take January's tick for February's", () => {
      expect(on('2027-03-10', '2027-03-05', '2027-03-31', {}, [check('debt:d', { periodStart: '2027-01-05', day: '2027-01-30' })]))
        .toMatchObject({ dueDate: '2027-02-28', amountCents: 60_000, done: false });
    });
    it('is due on the 31st again after a short month', () => {
      // February's only: the next one, on March 31, is after this pay period, which ends on March 28.
      expect(on('2027-02-28', '2027-01-29', '2027-02-28', { payments: [{ date: '2027-01-31', cents: 30_000 }] })).toMatchObject({ dueDate: '2027-02-28', amountCents: 30_000 });
    });
  });
  it('leaves out cosigned debts and never asks for more than is owed', () => {
    const plan = build({ debts: [debt({ responsibility: { paidBy: 'Sam' } }), debt({ accountId: 'small', balanceOwedCents: 5_000 })] });
    expect(plan.payday.map((i) => [i.key, i.amountCents])).toEqual([['debt:small', 5_000]]);
    expect(plan.debt).toMatchObject({ totalOwedCents: 5_000, cosignedCents: 1_000_000, target: { accountId: 'small' } });
    expect(plan.monthly.debtMinimumsCents).toBe(5_000);
  });
});

describe('counting a payment once', () => {
  const payment = { date: '2026-11-28', description: 'ACME AUTO', merchantName: null, category: null, linkedDebtAccountId: null, categoryTargetId: null };
  const kept = (b: Partial<BillInput>, d: Partial<HouseholdDebt> = {}) => billsWithoutDebtPayments([bill(b)], [debt(d)]).length;
  it('leaves out a bill that pays a counted debt', () => {
    expect(kept({ payments: [{ ...payment, linkedDebtAccountId: 'd' }] })).toBe(0);
    expect(kept({ payments: [payment] }, { paymentMatch: 'Acme Auto' })).toBe(0);
    expect(kept({ expectedAmountCents: 30_500, payments: [{ ...payment, category: 'LOAN_PAYMENTS' }] })).toBe(0);
  });
  it('keeps a loan payment no counted debt accounts for, so it is never lost', () => {
    const linked = { payments: [{ ...payment, linkedDebtAccountId: 'd' }] };
    expect(kept({ expectedAmountCents: 45_000, payments: [{ ...payment, category: 'LOAN_PAYMENTS' }] })).toBe(1);
    expect(kept(linked, { minimumPaymentCents: null })).toBe(1);
    expect(kept(linked, { responsibility: { paidBy: 'Sam' } })).toBe(1);
    const loan = { expectedAmountCents: 30_000, payments: [{ ...payment, category: 'LOAN_PAYMENTS' }] };
    expect(billsWithoutDebtPayments([bill({ id: '1', ...loan }), bill({ id: '2', ...loan })], [debt()])).toHaveLength(1);
  });
  it('leaves a bill filed under a counted target out of the monthly picture', () => {
    const targets = [{ id: 't', monthlyCents: 40_000 }];
    const filed = (categoryTargetId: string) => build({ targets, bills: [bill({ payments: [{ ...payment, categoryTargetId }] })] }).monthly;
    expect(filed('t')).toMatchObject({ billsCents: 0, everydayTargetsCents: 40_000 });
    expect(filed('private')).toMatchObject({ billsCents: 10_000 });
  });
});

describe('monthly picture, funds, cards and warnings', () => {
  it('adds up an average month', () => {
    const { monthly } = build({
      debts: [debt()], bills: [bill(), bill({ id: 'yearly', cadence: 'annual', expectedAmountCents: 1_201 })], funds: [fund({ monthlyCents: 5_000 })],
      targets: [{ id: 't', monthlyCents: 7_000 }], extraDebtMonthlyCents: 9_000,
    });
    expect(monthly).toMatchObject({ incomeCents: 433_333, debtMinimumsCents: 30_000, billsCents: 10_101, fundsCents: 5_000, everydayTargetsCents: 7_000, extraDebtCents: 9_000 });
    expect(monthly.leftCents).toBe(433_333 - 61_101);
  });
  it('averages only months the bank data covers from their first day', () => {
    const transactions = [
      tx({ date: '2026-11-03', amountCents: 6_000 }), tx({ date: '2026-11-04', accountId: 'chk', onCard: false, amountCents: 20_000, category: 'LOAN_PAYMENTS' }),
      tx({ date: '2026-10-03', accountId: 'chk', onCard: false, amountCents: 2_000 }),
      tx({ date: '2026-10-05', accountId: 'chk', onCard: false, amountCents: -90_000 }), tx({ date: '2026-09-15', amountCents: 99_000 }), tx({ date: '2026-12-02', amountCents: 99_000 }),
    ];
    expect(build({ transactions, dataSince: '2026-09-15' }).monthly.actual).toEqual({ months: 2, moneyInCents: 45_000, spendingCents: 4_000, debtPaymentsCents: 10_000, newCardPurchasesCents: 3_000 });
    expect(build({ transactions, dataSince: '2026-11-03' }).monthly.actual).toBeNull();
  });
  it('works out what a fund needs each month', () => {
    const due = (over: Partial<FundInput>) => fundView(fund({ targetCents: 120_000, dueDate: '2027-12-21', ...over }), TODAY);
    expect(due({ monthlyCents: 10_000 })).toMatchObject({ neededMonthlyCents: 10_000, onTrack: true });
    expect(due({ monthlyCents: 9_999 }).onTrack).toBe(false);
    expect(due({ dueDate: '2026-12-25' }).neededMonthlyCents).toBe(120_000);
    expect(due({ dueDate: null })).toMatchObject({ neededMonthlyCents: null, onTrack: true });
  });
  it('warns about what needs attention', () => {
    const card = { accountId: 'card', name: 'Visa', ownerDisplayName: 'Alex', balanceCents: 12_501, startBalanceCents: 10_000 };
    const kinds = (over: Partial<PlanInput>) => build(over).warnings.map((w) => w.kind);
    expect(kinds({ cards: [card], funds: [fund()] })).toEqual(['card-rising']);
    expect(kinds({ cards: [{ ...card, balanceCents: 12_500 }], funds: [fund()] })).toEqual([]);
    expect(kinds({ incomes: [income({ endsOn: '2027-06-30' })], debts: [debt({ aprBps: null })], staleBanks: ['Bank'], checkingCents: 0 }))
      .toEqual(['short', 'tax-fund-missing', 'income-ending', 'missing-terms', 'stale-bank']);
    const balances = build({ funds: [fund()], missingBalances: ['Joint Checking'], oldBalances: ['Visa', 'Savings'] }).warnings;
    expect(balances.map((w) => w.kind)).toEqual(['missing-balance', 'old-balance']);
    expect(balances[0]!.message).toContain('Joint Checking');
    expect(balances[1]!.message).toContain('Visa, Savings');
  });
});

describe('what if', () => {
  it('changes nothing when nothing changes', () => {
    const { before, after, cashNeededCents } = whatIf(input({ debts: [debt()] }), {});
    expect(after).toEqual(before);
    expect(cashNeededCents).toBe(0);
  });
  it('removes a debt at a cost, ends an income, cuts spending and adds extra', () => {
    const payment = { date: '2026-11-28', description: 'ACME', merchantName: null, category: null, linkedDebtAccountId: 'd', categoryTargetId: null };
    const i = input({ debts: [debt()], bills: [bill({ payments: [payment] })], targets: [{ id: 't', monthlyCents: 20_000 }] });
    const sold = whatIf(i, { removeDebts: [{ accountId: 'd', cashCostCents: 500_000 }] });
    expect(sold).toMatchObject({ cashNeededCents: 500_000, after: { totalOwedCents: 0, debtFreeMonth: null, totalInterestCents: 0 } });
    expect(sold.after.monthlyLeftCents - sold.before.monthlyLeftCents).toBe(30_000);
    const left = (change: Parameters<typeof whatIf>[1]) => whatIf(i, change).after.monthlyLeftCents - sold.before.monthlyLeftCents;
    expect(left({ endIncomeIds: ['pay'] })).toBe(-433_333);
    expect(left({ cutSpendingMonthlyCents: 5_000 })).toBe(5_000);
    expect(left({ cutSpendingMonthlyCents: 900_000 })).toBe(20_000);
    expect(left({ extraDebtMonthlyCents: 5_000 })).toBe(-5_000);
  });
  it("charges a card's separate balances their own APRs, and puts a lump sum on the highest first", () => {
    const aprs = [{ type: 'balance_transfer_apr', bps: 0, balanceSubjectCents: 800_000 }, { type: 'purchase_apr', bps: 1999, balanceSubjectCents: 100_000 }];
    const card = debt({ accountId: 'card', name: 'Card', balanceOwedCents: 900_000, aprBps: 1999, aprSource: 'provider', aprs, minimumPaymentCents: 600_000 });
    const { before, after } = whatIf(input({ debts: [card] }), { lumpSumCents: 100_000 });
    expect(before.totalInterestCents).toBe(1_666);
    expect(after.totalInterestCents).toBe(0);
  });
  it('puts a lump sum on the target debt and rolls the rest on, using no more than is owed', () => {
    const i = input({ debts: [debt({ accountId: 'a', aprBps: 2_000, balanceOwedCents: 50_000 }), debt({ accountId: 'b', balanceOwedCents: 100_000 })] });
    const part = whatIf(i, { lumpSumCents: 80_000 });
    expect(part.after.totalOwedCents).toBe(70_000);
    expect(part.after.monthlyLeftCents - part.before.monthlyLeftCents).toBe(30_000);
    expect(whatIf(i, { lumpSumCents: 999_999 }).cashNeededCents).toBe(150_000);
  });
});
