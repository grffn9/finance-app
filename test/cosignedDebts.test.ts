import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';
import type { Providers } from '../src/providers/registry.js';
import { estimateMonthlyAfterTaxCents } from '../src/simulation/tax.js';

const db = new PrismaClient();
const apiKey = 'k'.repeat(32);
const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL, APP_API_KEY: apiKey, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') });
const silent = { info() {}, warn() {}, error() {} };

type Member = { id: string; cookie: string };
let app: FastifyInstance;
let services: ReturnType<typeof createServices>;
let alex: Member;
let blair: Member;
let card: string;
let student: string;

const call = (who: Member | 'apiKey', method: 'GET' | 'PUT' | 'PATCH' | 'POST', url: string, payload?: object) =>
  app.inject({ method, url, headers: who === 'apiKey' ? { authorization: `Bearer ${apiKey}` } : { cookie: who.cookie }, ...(payload ? { payload } : {}) });
const get = async (who: Member, url: string) => {
  const res = await call(who, 'GET', url);
  expect(res.statusCode).toBe(200);
  return res.json();
};

async function member(username: string): Promise<Member> {
  const password = `${username}-Pass-123!`;
  const { id } = await services.auth.createMember({ username, password, displayName: username });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
  return { id, cookie: String(res.headers['set-cookie']).split(';')[0]! };
}
async function addDebt(who: Member, body: object): Promise<string> {
  const res = await call(who, 'POST', `/api/users/${who.id}/manual-debts`, body);
  expect(res.statusCode).toBe(201);
  expect(res.json().responsibility).toBeNull();
  return res.json().accountId;
}
const setPaidBy = (who: Member | 'apiKey', accountId: string, body: object) => call(who, 'PUT', `/api/accounts/${accountId}/responsibility`, body);
const capacityOf = async (who: Member) => (await get(who, '/api/spending/summary?scope=personal')).capacity;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12));
  await db.user.deleteMany();
  await db.simulationForm.deleteMany();
  services = createServices(env, silent, { db, providers: {} as unknown as Providers });
  app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web') });
  alex = await member('alex');
  blair = await member('blair');
  card = await addDebt(alex, { name: 'Card', type: 'credit', balanceCents: 100_000, creditLimitCents: 400_000, aprBps: 2000, minimumPaymentCents: 5_000, isShared: true });
  student = await addDebt(alex, { name: 'Student loan', type: 'loan', balanceCents: 4_000_000, aprBps: 600, minimumPaymentCents: 40_000, isShared: true });
  expect((await call(alex, 'PATCH', '/api/profile', { incomeCents: 600_000, payFrequency: 'MONTHLY', taxState: 'TX' })).statusCode).toBe(200);
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});
afterAll(async () => {
  await db.user.deleteMany();
  await db.$disconnect();
});

/** Every figure a cosigned debt must stay out of. */
async function totals() {
  const [own, household, blairs, capacity, plan, blairPlan, simulation] = await Promise.all([
    get(alex, `/api/users/${alex.id}/debts`),
    get(alex, '/api/debts'),
    get(blair, '/api/debts'),
    capacityOf(alex),
    get(alex, '/api/payoff-plan?scope=personal'),
    get(blair, '/api/payoff-plan'),
    get(alex, '/api/simulation'),
  ]);
  return {
    listed: [own, household, blairs].map((r) => r.debts.length),
    owed: [own, household, blairs].map((r) => [r.totalOwedCents, r.cosignedCents]),
    minimums: capacity.minimumDebtPaymentsCents,
    capacity: capacity.remainingDebtPaydownCapacityCents,
    plan,
    blairPlan,
    simulationDebts: simulation.derived.debts.map((d: { accountId: string }) => d.accountId),
    simulationForm: simulation.form.debts.map((d: { accountId: string }) => d.accountId),
  };
}

describe('cosigned debts somebody else pays', () => {
  it('stay listed but leave every total, and come back when cleared', async () => {
    const before = await totals();
    expect(before.owed).toEqual([[4_100_000, 0], [4_100_000, 0], [4_100_000, 0]]);
    expect(before.minimums).toBe(45_000);
    expect(before.simulationDebts).toHaveLength(2);

    const res = await setPaidBy(alex, student, { paidBy: '  Sam ' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accountId: student, responsibility: { paidBy: 'Sam' }, balanceOwedCents: 4_000_000 });

    const during = await totals();
    expect(during.listed).toEqual([2, 2, 2]);
    expect(during.owed).toEqual([[100_000, 4_000_000], [100_000, 4_000_000], [100_000, 4_000_000]]);
    expect(during.minimums).toBe(5_000);
    expect(during.capacity).toBe(before.capacity + 40_000);
    for (const plan of [during.plan, during.blairPlan]) {
      expect(plan.debts.map((d: { accountId: string }) => d.accountId)).toEqual([card]);
      expect(plan.totalOwedCents).toBe(100_000);
    }
    expect(during.simulationDebts).toEqual([card]);
    expect(during.simulationForm).toEqual([card]);

    expect((await setPaidBy(alex, student, { paidBy: null })).json().responsibility).toBeNull();
    expect(await totals()).toEqual(before);
  });

  it('can be changed only by the owner, or APP_API_KEY acting for them', async () => {
    expect((await setPaidBy(blair, student, { paidBy: 'Sam' })).statusCode).toBe(403);
    expect((await setPaidBy(blair, student, { userId: alex.id, paidBy: 'Sam' })).statusCode).toBe(403);
    const hidden = await addDebt(alex, { name: 'Private', type: 'loan', balanceCents: 1_000 });
    expect((await setPaidBy(blair, hidden, { paidBy: 'Sam' })).statusCode).toBe(404);
    expect(await services.debts.setResponsibility(blair.id, student, 'Sam')).toBeNull();
    expect(await db.debtResponsibility.count()).toBe(0);

    expect((await setPaidBy('apiKey', student, { userId: blair.id, paidBy: 'Sam' })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await setPaidBy('apiKey', student, { userId: alex.id, paidBy: 'Sam' })).statusCode).toBe(200);
    expect((await setPaidBy(blair, student, { paidBy: null })).statusCode).toBe(403);
    expect(await db.debtResponsibility.count()).toBe(1);
  });

  it('checks the name and that the account is a debt', async () => {
    for (const paidBy of ['', '   ', 'x'.repeat(81), 5, undefined]) expect((await setPaidBy(alex, student, { paidBy })).statusCode).toBe(400);
    const bank = await db.connection.create({ data: { userId: alex.id, provider: 'plaid', externalId: 'item', institutionName: 'Bank' } });
    const checking = await db.account.create({ data: { connectionId: bank.id, userId: alex.id, externalId: 'chk', name: 'Checking', type: 'depository' } });
    expect((await setPaidBy(alex, checking.id, { paidBy: 'Sam' })).statusCode).toBe(404);
    expect((await setPaidBy(alex, 'nope', { paidBy: null })).statusCode).toBe(404);
  });
});

describe('take-home from household-plan paychecks', () => {
  const estimated = () => estimateMonthlyAfterTaxCents(600_000, 0, new Date(Date.UTC(2026, 11, 17, 12))).monthlyNetCents;
  const paycheck = (payFrequency: string, netCents: number, endsOn: string | null = null, userId = alex.id, anchorPayday = '2026-12-04') =>
    db.planIncome.create({ data: { userId, label: payFrequency, netCents, payFrequency, anchorPayday, endsOn } });
  const joinPlan = (who: Member, status: string) => db.planMember.create({ data: { userId: who.id, status } });

  it('sums monthly equivalents, skipping paychecks that ended before the day', async () => {
    await joinPlan(alex, 'active');
    await paycheck('WEEKLY', 10_000);
    await paycheck('BIWEEKLY', 200_000);
    await paycheck('SEMI_MONTHLY', 30_000);
    await paycheck('MONTHLY', 7_000, '2026-12-17');
    await paycheck('MONTHLY', 999_999, '2026-12-16');
    const takeHome = 43_333 + 433_333 + 60_000 + 7_000;
    expect(await capacityOf(alex)).toMatchObject({
      monthlyGrossIncomeCents: 600_000, estimatedMonthlyTakeHomeCents: takeHome, remainingDebtPaydownCapacityCents: takeHome - 45_000,
    });
    expect((await get(alex, '/api/payoff-plan?scope=personal')).extra.derivedCents).toBe(takeHome - 45_000);
  });

  it('leaves out a job that has not started, by the household plan\'s rule', async () => {
    expect((await call(alex, 'POST', '/api/household-plan/join')).statusCode).toBeLessThan(300);
    await paycheck('MONTHLY', 200_000);
    await paycheck('MONTHLY', 500_000, null, alex.id, '2027-09-01');
    // One pay cycle ahead is the next payday of a job already paying; a day more is a job to come.
    await paycheck('BIWEEKLY', 60_000, null, alex.id, '2026-12-31');
    await paycheck('BIWEEKLY', 600_000, null, alex.id, '2027-01-01');
    const takeHome = 200_000 + 130_000;
    expect((await capacityOf(alex)).estimatedMonthlyTakeHomeCents).toBe(takeHome);
    expect((await get(alex, '/api/payoff-plan?scope=personal')).extra.derivedCents).toBe(takeHome - 45_000);
    expect((await get(alex, '/api/household-plan')).plan.monthly.incomeCents).toBe(takeHome);
  });

  it('is 0, not the gross estimate, while the only paycheck is still to come', async () => {
    await joinPlan(alex, 'active');
    await paycheck('MONTHLY', 500_000, null, alex.id, '2027-09-01');
    expect(await capacityOf(alex)).toMatchObject({ monthlyGrossIncomeCents: 600_000, estimatedMonthlyTakeHomeCents: 0, remainingDebtPaydownCapacityCents: 0 });
    expect((await get(alex, '/api/payoff-plan?scope=personal')).extra.derivedCents).toBe(0);
  });

  it('counts a future job from its start, and keeps today\'s jobs when looking back', async () => {
    await joinPlan(alex, 'active');
    await paycheck('MONTHLY', 200_000);
    await paycheck('MONTHLY', 500_000, null, alex.id, '2027-09-01');
    const takeHomeOn = async (asOf: string) => (await get(alex, `/api/spending/summary?scope=personal&asOf=${asOf}`)).capacity.estimatedMonthlyTakeHomeCents;
    expect(await takeHomeOn('2027-09-01')).toBe(700_000);
    // The anchor is any payday, not a start date, so it can't say the job was missing back then.
    expect(await takeHomeOn('2026-06-15')).toBe(200_000);
  });

  it('uses the local day just before and after midnight', async () => {
    await joinPlan(alex, 'active');
    await paycheck('MONTHLY', 7_000, '2026-12-17');
    for (const [time, takeHome] of [[new Date(2026, 11, 17, 0, 5), 7_000], [new Date(2026, 11, 17, 23, 55), 7_000], [new Date(2026, 11, 18, 0, 5), 0]] as const) {
      expect((await services.spending.debtCapacity(alex.id, time)).estimatedMonthlyTakeHomeCents).toBe(takeHome);
    }
  });

  it('still estimates from gross without paychecks, for a pending member, and beside another member\'s paychecks', async () => {
    expect((await capacityOf(alex)).estimatedMonthlyTakeHomeCents).toBe(estimated());
    await joinPlan(blair, 'active');
    await paycheck('MONTHLY', 111_111, null, blair.id);
    await joinPlan(alex, 'active');
    expect((await capacityOf(alex)).estimatedMonthlyTakeHomeCents).toBe(estimated());
    await paycheck('MONTHLY', 222_222);
    await db.planMember.update({ where: { userId: alex.id }, data: { status: 'pending' } });
    expect((await capacityOf(alex)).estimatedMonthlyTakeHomeCents).toBe(estimated());
  });
});
