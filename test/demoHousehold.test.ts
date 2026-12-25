import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { DEMO_PASSWORD, seedDemo } from '../src/demo/seed.js';
import { buildApp } from '../src/http/app.js';

const db = new PrismaClient();
const TODAY = new Date('2026-11-07T12:00:00Z');
const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});
const silent = { info() {}, warn() {}, error() {} };
const auth = { authorization: `Bearer ${'k'.repeat(32)}` };
let app: FastifyInstance;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(TODAY);
  await db.user.deleteMany();
  await db.simulationRun.deleteMany();
  await db.simulationForm.deleteMany();
  app = await buildApp(env, createServices(env, silent, { db }), { webRoot: join(tmpdir(), 'finance-app-no-web') });
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});
afterAll(async () => {
  await db.user.deleteMany();
  await db.$disconnect();
});

const getSimulation = async () => {
  const res = await app.inject({ method: 'GET', url: '/api/simulation', headers: auth });
  expect(res.statusCode).toBe(200);
  return res.json();
};
const dollars = (n: number) => n * 100;

describe('seeding safety', () => {
  it('refuses a database that holds anyone outside the demo household, and changes nothing', async () => {
    await db.user.create({ data: { displayName: 'Jordan' } });

    await expect(seedDemo(db, { today: TODAY })).rejects.toThrow(/not a demo database/i);
    expect(await db.user.count()).toBe(1);
    expect(await db.account.count()).toBe(0);
    expect(await db.simulationForm.count()).toBe(0);
  });

  it('checks for outsiders inside the same transaction as the deletes, so a user added mid-seed is never wiped', async () => {
    // Another process adds a real user and saves their form after seeding starts but before it writes.
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
        return async (...args: Parameters<PrismaClient['$transaction']>) => {
          await target.user.create({ data: { displayName: 'Jordan' } });
          await target.simulationForm.create({ data: { id: 'household', formJson: '{"owner":"Jordan"}' } });
          return (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      },
    });

    await expect(seedDemo(racing, { today: TODAY })).rejects.toThrow(/not a demo database/i);
    expect((await db.simulationForm.findUniqueOrThrow({ where: { id: 'household' } })).formJson).toBe('{"owner":"Jordan"}');
    expect(await db.user.count()).toBe(1);
  });

  it('refuses to reseed when a real bank was linked to a demo user, so its token is never deleted unrevoked', async () => {
    await seedDemo(db, { today: TODAY });
    // Linked through `npm run dev:demo`, which has the real Plaid keys from .env.
    await db.connection.create({
      data: { userId: 'demo_alex', provider: 'plaid', externalId: 'item-real', institutionName: 'Chase', accessTokenCiphertext: 'real-ciphertext' },
    });
    const before = await db.transaction.count();

    await expect(seedDemo(db, { today: TODAY })).rejects.toThrow(/real bank connection.*Chase/i);
    expect(await db.connection.findFirst({ where: { externalId: 'item-real' } })).not.toBeNull();
    expect(await db.transaction.count()).toBe(before);
  });

  it('reseeds over debts added by hand through dev:demo, which have no bank to revoke', async () => {
    await seedDemo(db, { today: TODAY });
    const add = (userId: string) =>
      app.inject({ method: 'POST', url: `/api/users/${userId}/manual-debts`, headers: auth, payload: { name: 'Dentist payment plan', type: 'loan', balanceCents: 250_000 } });
    // Into Sam's existing "Added by hand" login…
    expect((await add('demo_sam')).statusCode).toBe(201);
    // …and into a fresh one for Alex, after the first was removed.
    const alexManual = await db.connection.findFirstOrThrow({ where: { userId: 'demo_alex', provider: 'manual' } });
    await app.inject({ method: 'DELETE', url: `/api/connections/${alexManual.id}?userId=demo_alex`, headers: auth });
    expect((await add('demo_alex')).statusCode).toBe(201);

    await seedDemo(db, { today: TODAY });
    expect(await db.account.count({ where: { name: 'Dentist payment plan' } })).toBe(0);
    expect(await db.connection.count({ where: { provider: 'manual' } })).toBe(2);
  });

  it('replaces the demo household when run again instead of duplicating it', async () => {
    await seedDemo(db, { today: TODAY });
    const counts = async () => ({
      users: await db.user.count(),
      connections: await db.connection.count(),
      accounts: await db.account.count(),
      transactions: await db.transaction.count(),
      snapshots: await db.balanceSnapshot.count(),
      forms: await db.simulationForm.count(),
    });
    const first = await counts();

    await seedDemo(db, { today: TODAY });

    expect(await counts()).toEqual(first);
    expect((await db.user.findMany({ orderBy: { createdAt: 'asc' } })).map((u) => u.displayName)).toEqual(['Alex', 'Sam']);
  });
});

describe('the seeded household, as the simulation sees it', () => {
  it('finds both paychecks: Alex every two weeks with a March bonus, Sam weekly into the joint account', async () => {
    await seedDemo(db, { today: TODAY });
    const { derived } = await getSimulation();

    const alex = derived.incomeStreams.find((s: any) => s.payer === 'LAKESIDE PAYROLL DIRECT DEP');
    const sam = derived.incomeStreams.find((s: any) => s.payer === 'ACME STAFFING PAYROLL');
    expect(derived.incomeStreams).toHaveLength(2);

    expect(alex).toMatchObject({ frequency: 'BIWEEKLY', accountName: 'Joint Checking', institutionName: 'Harbor Point Bank' });
    expect(alex.netPayCents).toBeGreaterThan(dollars(4_000));
    expect(alex.netPayCents).toBeLessThan(dollars(5_000));
    expect(alex.bonuses).toHaveLength(1);
    expect(alex.bonuses[0].date).toMatch(/^2026-03-/);
    expect(alex.bonuses[0].amountCents).toBeGreaterThan(dollars(18_000));

    // Lands in Alex's login, so until the form reassigns it the stream looks like Alex's.
    expect(sam).toMatchObject({ frequency: 'WEEKLY', accountName: 'Joint Checking', ownerUserId: 'demo_alex', bonuses: [] });
    expect(sam.netPayCents).toBeGreaterThan(dollars(1_500));
    expect(sam.netPayCents).toBeLessThan(dollars(1_800));
  });

  it('derives all 14 debts, $477k owed, with heavily used cards and one overdue', async () => {
    await seedDemo(db, { today: TODAY });
    const { derived } = await getSimulation();
    const debts = derived.debts as any[];
    const total = (list: any[]) => list.reduce((s, d) => s + d.balanceCents, 0);
    const byName = (name: string) => debts.find((d) => d.name === name);

    expect(debts).toHaveLength(14);
    expect(total(debts)).toBe(dollars(477_000));
    expect(debts.filter((d) => d.type === 'credit')).toHaveLength(6);
    expect(total(debts.filter((d) => d.type === 'credit'))).toBe(dollars(42_000));
    expect(derived.credit).toEqual({ utilizationBps: 7925, anyOverdue: true });

    expect(byName('Home Mortgage')).toMatchObject({ balanceCents: dollars(240_000), aprBps: 325, loanDetails: { kind: 'mortgage', hasPmi: false } });
    expect(byName('Evergreen Simplicity').aprs).toContainEqual({ type: 'balance_transfer_apr', bps: 0, balanceSubjectCents: dollars(8_000) });
    expect(byName('Beacon Rewards').aprs.map((a: any) => a.type)).toEqual(['purchase_apr', 'cash_apr']);
    expect(byName('Meadow Store Card')).toMatchObject({ aprBps: 2999, aprSource: 'manual' });
    expect(byName('Hometown Appliance Card')).toMatchObject({ aprBps: null, minimumPaymentCents: null });
    expect(byName('Graduate School Loan')).toMatchObject({
      ownerUserId: 'demo_alex', minimumPaymentCents: 0, loanDetails: { loanStatusType: 'deferment', loanStatusEndDate: '2028-02-01' },
    });
    expect(byName('IRS installment agreement')).toMatchObject({ institutionName: 'Added by hand', aprBps: 1000, aprSource: 'manual' });
    expect(byName('SBA loan (side business)')).toMatchObject({ ownerUserId: 'demo_sam', balanceCents: dollars(50_000) });
    expect(byName('Redwood Travel Card').isOverdue).toBe(true);
    expect(byName('Beacon Rewards')).toMatchObject({ statementDay: 27, dueDay: 22, paidInFull: false });
  });

  it('summarizes 12 full months of spending, with March (car insurance, heating) and December (holidays) as seasonal', async () => {
    await seedDemo(db, { today: TODAY });
    const { spending } = (await getSimulation()).derived;

    expect(spending.monthsOfData).toBe(12);
    expect(spending.months[0].month).toBe('2025-11');
    expect(spending.months.at(-1).month).toBe('2026-10');
    expect(spending.essentialMonthlyCents).toBeGreaterThan(dollars(3_700));
    expect(spending.essentialMonthlyCents).toBeLessThan(dollars(4_700));
    expect(spending.discretionaryMonthlyCents).toBeGreaterThan(dollars(4_200));
    expect(spending.discretionaryMonthlyCents).toBeLessThan(dollars(5_200));
    expect(spending.seasonalBills.map((b: any) => b.month)).toEqual([3, 12]);
    expect(spending.seasonalBills[0].extraCents).toBeGreaterThan(dollars(4_000));
  });

  it('adds the IRS plan, roof loan and SBA loan by hand, one "Added by hand" login per person', async () => {
    await seedDemo(db, { today: TODAY });
    const manual = await db.connection.findMany({ where: { provider: 'manual' }, include: { accounts: { orderBy: { name: 'asc' } } }, orderBy: { userId: 'asc' } });
    expect(manual.map((c) => [c.userId, c.institutionName, c.accessTokenCiphertext, c.accounts.map((a) => a.name)])).toEqual([
      ['demo_alex', 'Added by hand', null, ['IRS installment agreement', 'Roof repair financing']],
      ['demo_sam', 'Added by hand', null, ['SBA loan (side business)']],
    ]);
    const { debts } = (await app.inject({ method: 'GET', url: '/api/users/demo_alex/debts', headers: auth })).json();
    expect(debts.find((d: any) => d.name === 'IRS installment agreement')).toMatchObject({ isManual: true, paymentMatch: 'IRS USATAXPYMT' });
    expect(debts.find((d: any) => d.name === 'Home Mortgage').isManual).toBe(false);
  });

  it('files IRS payments as tax payments, the way real bank data does, without counting them as spending too', async () => {
    await seedDemo(db, { today: TODAY });
    const irs = await db.transaction.findMany({ where: { description: { startsWith: 'IRS USATAXPYMT' } } });
    expect(irs.length).toBeGreaterThanOrEqual(12);
    expect(irs.every((t) => t.categoryDetailed === 'GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT' && t.amountCents === dollars(400))).toBe(true);
    const essential = async () => (await getSimulation()).derived.spending.essentialMonthlyCents;
    const seeded = await essential();

    // The link to the debt and the debt's payment text each keep them out on their own.
    const irsPlan = await db.account.findFirstOrThrow({ where: { name: 'IRS installment agreement' } });
    const setMatch = (paymentMatch: string | null) => db.manualDebtTerms.update({ where: { accountId: irsPlan.id }, data: { paymentMatch } });
    await setMatch(null);
    expect(await essential()).toBe(seeded);
    await db.transaction.updateMany({ where: { linkedDebtAccountId: irsPlan.id }, data: { linkedDebtAccountId: null } });
    await setMatch('IRS USATAXPYMT');
    expect(await essential()).toBe(seeded);

    // With neither, the same payments would also count as essential spending.
    await setMatch(null);
    expect((await essential()) - seeded).toBeGreaterThan(dollars(350));
  });

  it('finds the cash and retirement balances', async () => {
    await seedDemo(db, { today: TODAY });
    const { assets } = (await getSimulation()).derived;

    expect(assets.cashCents).toBe(dollars(22_500));
    expect(assets.cashAccounts).toHaveLength(4);
    expect(assets.savingsApyBps).toBe(350);
    expect(assets.buckets).toEqual({ traditional: dollars(150_000), roth: 0, taxable: 0, hsa: 0 });
  });

  it('dates the bank data back from the seed day, so a later seed still covers a full year', async () => {
    const later = new Date('2027-06-15T12:00:00Z');
    vi.setSystemTime(later);
    await seedDemo(db, { today: later });
    const { derived } = await getSimulation();

    expect(derived.spending.monthsOfData).toBe(12);
    expect(derived.spending.months.at(-1).month).toBe('2027-05');
    expect(derived.incomeStreams.map((s: any) => s.lastDate)).toEqual(['2027-06-11', '2027-06-11']);
    const latest = await db.transaction.findFirst({ orderBy: { date: 'desc' } });
    expect(latest!.date <= '2027-06-15').toBe(true);
    const rewards = derived.debts.find((d: any) => d.name === 'Beacon Rewards');
    expect(rewards.nextPaymentDueDate).toBe('2027-06-22');
  });
});


describe('the seeded simulation form', () => {
  it('is complete: it submits with nothing missing, and the resolved inputs carry the household’s answers', async () => {
    const summary = await seedDemo(db, { today: TODAY });
    expect(summary.formSaved).toBe(true);
    const view = await getSimulation();
    expect(view.saved).toBe(true);
    expect(view.missing).toEqual([]);

    const samStream = view.derived.incomeStreams.find((s: any) => s.payer === 'ACME STAFFING PAYROLL');
    expect(view.form.incomeAssignments).toEqual({ [samStream.key]: 'demo_sam' });

    // Only the stored inputs matter here; keep the background run short.
    const res = await app.inject({ method: 'POST', url: '/api/simulation/runs', headers: auth, payload: { ...view.form, simulation: { ...view.form.simulation, runs: 2 } } });
    expect(res.statusCode).toBe(202);
    const run = await db.simulationRun.findUniqueOrThrow({ where: { id: res.json().runId } });
    const inputs = JSON.parse(run.inputsJson);

    const [alex, sam] = inputs.earners;
    expect(alex).toMatchObject({
      name: 'Alex', age: 44, retirementAge: 67, grossSalaryCents: dollars(180_000), annualRaiseBps: 300, bonusTargetCents: dollars(30_000),
      bonusMonths: [3], matchBps: 10_000, matchCapBps: 400, payFrequency: 'BIWEEKLY',
    });
    expect(alex.bonusHistory).toHaveLength(1);
    // The 457(b) has its own limit, on top of the 403(b). Nothing goes in yet.
    expect(alex.additionalPlans).toEqual([
      { label: 'Lakeside 457(b) Deferred Comp', kind: '457b', contributionBps: 0, traditionalShareBps: 10_000, matchBps: 0, matchCapBps: 0 },
    ]);
    expect(alex.jobEnd).toBeNull();
    expect(sam).toMatchObject({
      name: 'Sam', age: 46, grossSalaryCents: dollars(124_800), annualRaiseBps: 0, bonusTargetCents: 0, contributionBps: 0, payFrequency: 'WEEKLY',
    });
    expect(sam.netMonthlyPayCents).toBeGreaterThan(dollars(6_500));
    // The contract has an end date, so the yearly job-loss chance no longer stands in for it.
    expect(sam.jobEnd).toEqual({ month: '2028-05', extensionChanceBps: 3000 });
    expect(sam.jobLossProbabilityBps).toBeLessThan(1000);

    // Monthly spending is what the bank shows; payments that aren't household debts are recurring expenses on top.
    expect(inputs.spending.essentialMonthlyCents).toBe(view.derived.spending.essentialMonthlyCents);
    const recurring = Object.fromEntries(inputs.spending.recurringExpenses.map((r: any) => [r.label, r]));
    expect(recurring['Orthodontics payment plan']).toMatchObject({ monthlyCents: dollars(250), startMonth: '2026-11', kind: 'essential' });
    expect(recurring['College tuition']).toMatchObject({ monthlyCents: dollars(900), startMonth: '2027-09', kind: 'essential' });
    expect(inputs.spending.plannedExpenses.map((e: any) => e.month)).toContain('2028-08');

    const debt = (name: string) => inputs.debts.find((d: any) => d.name === name);
    expect(debt('Evergreen Simplicity')).toMatchObject({ promoAprBps: 0, promoEndDate: '2027-03-31', deferredInterest: false });
    expect(debt('Hometown Appliance Card')).toMatchObject({ aprBps: 2999, promoAprBps: 0, deferredInterest: true, minimumPaymentCents: dollars(100) });
    expect(debt('Home Equity Line')).toMatchObject({ rateType: 'variable', variableIndex: 'prime', variableMarginBps: 50, taxDeductible: false });
    expect(debt('Home Mortgage').mortgage).toMatchObject({ homeValueCents: dollars(400_000), escrowMonthlyCents: dollars(400), hasPmi: false });
    expect(debt('Graduate School Loan').student).toMatchObject({ federal: true, loanStatus: 'deferment' });
    expect(debt('Graduate School Loan').taxDeductible).toBe(false);
    expect(debt('Auto Loan (SUV)')).toMatchObject({ secured: true, collateralValueCents: dollars(20_000), remainingTermMonths: 56 });

    expect(inputs.taxes).toMatchObject({ filingStatus: 'married_joint', dependents: 2, state: 'CO' });
    expect(inputs.credit.plannedBorrowing).toHaveLength(1);
    expect(inputs.credit.latePayments).toHaveLength(1);
    expect(inputs.strategySettings.bonusRule).toBe('split');
    for (const st of inputs.strategies) expect(st.bonus, st.id).toEqual({ rule: 'split', split: { debtBps: 7000, emergencyBps: 2000, spendBps: 1000 } });
  });

  it('can be left blank, so the input page asks for exactly what the household would have to type in', async () => {
    const summary = await seedDemo(db, { today: TODAY, blankForm: true });
    expect(summary.formSaved).toBe(false);
    const view = await getSimulation();

    expect(view.saved).toBe(false);
    expect(view.missing.map((m: any) => m.path)).toEqual([
      'earners.demo_alex.grossSalaryCents',
      'earners.demo_alex.age',
      'earners.demo_alex.retirementAge',
      'earners.demo_sam.grossSalaryCents',
      'earners.demo_sam.age',
      'earners.demo_sam.retirementAge',
      'debts.demo_acc_appliance_card.aprBps',
      'debts.demo_acc_appliance_card.minimumPaymentCents',
      'taxes.filingStatus',
      'taxes.state',
    ]);
  });
});

describe('simulating the demo household', () => {
  it('runs every strategy end to end, with every reported number finite', async () => {
    await seedDemo(db, { today: TODAY });
    const { form } = await getSimulation();
    form.simulation.runs = 3;
    const res = await app.inject({ method: 'POST', url: '/api/simulation/runs', headers: auth, payload: form });
    expect(res.statusCode).toBe(202);

    let run: any;
    for (let i = 0; i < 400 && run?.status !== 'done'; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, 25));
      run = (await app.inject({ method: 'GET', url: `/api/simulation/runs/${res.json().runId}`, headers: auth })).json();
      expect(run.status).not.toBe('failed');
    }
    expect(run.status).toBe('done');
    const { results } = run;
    expect(results.strategies).toHaveLength(7);
    const numbers: unknown[] = [];
    for (const s of results.strategies) {
      expect(Number.isFinite(s.overallScore), s.id).toBe(true);
      for (const stat of Object.values(s.metrics) as any[]) if (stat) numbers.push(stat.p10, stat.p50, stat.p90);
      for (const band of Object.values(s.series) as any[]) numbers.push(...band.p10, ...band.p50, ...band.p90);
    }
    expect(numbers.filter((n) => n !== null && !Number.isFinite(n))).toEqual([]);
    // The household owes $477k, so avalanche should pay less interest than minimums only.
    const median = (id: string) => results.strategies.find((s: any) => s.id === id).metrics.interest.p50;
    expect(median('avalanche')).toBeLessThan(median('minimums-only'));
  });
});

describe('the demo members, signed in', () => {
  it('each see the whole shared household and the filled-in form, as APP_API_KEY does', async () => {
    await seedDemo(db, { today: TODAY });
    const asKey = await getSimulation();
    for (const username of ['alex', 'sam']) {
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: DEMO_PASSWORD } });
      expect(login.statusCode).toBe(200);
      const cookie = String(login.headers['set-cookie']).split(';')[0]!;

      const view = (await app.inject({ method: 'GET', url: '/api/simulation', headers: { cookie } })).json();
      expect(view.saved).toBe(true);
      expect(view.missing).toEqual([]);
      expect(view.derived.debts.map((d: { accountId: string }) => d.accountId)).toEqual(asKey.derived.debts.map((d: { accountId: string }) => d.accountId));
      expect(view.form).toEqual(asKey.form);

      const household = (await app.inject({ method: 'GET', url: '/api/debts?scope=household', headers: { cookie } })).json();
      expect(household.debts).toHaveLength(asKey.derived.debts.length);
    }
  });

  it('share debts added by hand one by one, so a new one starts private and each can be made private', async () => {
    await seedDemo(db, { today: TODAY });
    const signIn = async (username: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: DEMO_PASSWORD } });
      return { cookie: String(res.headers['set-cookie']).split(';')[0]! };
    };
    const [alex, sam] = [await signIn('alex'), await signIn('sam')];
    const call = (who: { cookie: string }, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
      app.inject({ method, url, headers: who, ...(payload ? { payload } : {}) });
    const samSees = async () => (await call(sam, 'GET', '/api/debts?scope=household')).json().debts.map((d: { name: string }) => d.name);

    expect(await db.connection.count({ where: { provider: 'manual', isShared: true } })).toBe(0);
    const alexsHandAdded = (await call(alex, 'GET', '/api/debts?scope=personal')).json().debts.filter((d: { isManual: boolean }) => d.isManual);
    expect(alexsHandAdded.length).toBeGreaterThan(0);
    for (const d of alexsHandAdded) expect(d).toMatchObject({ isShared: true, connectionShared: false });

    const added = await call(alex, 'POST', '/api/users/demo_alex/manual-debts', { name: 'Alex New Private Loan', type: 'loan', balanceCents: 5_000 });
    expect(added.json()).toMatchObject({ isShared: false, connectionShared: false });
    expect(await samSees()).not.toContain('Alex New Private Loan');
    await call(alex, 'PATCH', `/api/accounts/${added.json().accountId}/sharing`, { isShared: true });
    expect(await samSees()).toContain('Alex New Private Loan');

    const seeded = alexsHandAdded[0];
    expect(await samSees()).toContain(seeded.name);
    expect((await call(alex, 'PATCH', `/api/accounts/${seeded.accountId}/sharing`, { isShared: false })).statusCode).toBe(200);
    expect(await samSees()).not.toContain(seeded.name);
  });
});
