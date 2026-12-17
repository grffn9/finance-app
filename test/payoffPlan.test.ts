import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { allocatePayments, buildPayoffPlan, type PayoffPlanView, simulatePlan } from '../src/domain/payoff.js';
import type { NormalizedAccount, NormalizedDebtProfile, TransactionSyncResult } from '../src/domain/types.js';
import { buildApp } from '../src/http/app.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import type { DataProvider } from '../src/providers/types.js';
import { estimateMonthlyAfterTaxCents } from '../src/simulation/tax.js';

const db = new PrismaClient();
const apiKey = 'k'.repeat(32);
const encryptionKey = Buffer.alloc(32, 1).toString('base64');
const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL, APP_API_KEY: apiKey, TOKEN_ENCRYPTION_KEY: encryptionKey });
const silent = { info() {}, warn() {}, error() {} };
const TODAY = new Date(2026, 11, 17, 12, 0, 0); // Thu 2026-12-17 local

/** A bank that reports one credit card whose balance the test sets before each sync. */
class FakeBank implements DataProvider {
  readonly name = 'plaid' as const;
  balanceCents = 80_000;
  async fetchAccounts(): Promise<NormalizedAccount[]> {
    return [{
      externalId: 'acc_visa', name: 'Bank Visa', officialName: null, mask: '4242', type: 'credit', subtype: 'credit card', currency: 'USD',
      isClosed: false, currentBalanceCents: this.balanceCents, availableBalanceCents: null, creditLimitCents: 500_000, apyBps: null, supportsTransactions: true,
    }];
  }
  async syncTransactions(): Promise<TransactionSyncResult> {
    return { upserted: [], removedExternalIds: [], nextCursor: 'c' };
  }
  async fetchDebtProfiles(): Promise<NormalizedDebtProfile[]> {
    return [{
      accountExternalId: 'acc_visa', aprBps: 2999, aprs: [], minimumPaymentCents: 4_000, nextPaymentDueDate: null, lastStatementBalanceCents: null,
      lastStatementDate: null, lastPaymentCents: null, lastPaymentDate: null, isOverdue: false, loanDetails: null,
    }];
  }
  async revoke() {}
}

let app: FastifyInstance;
let services: ReturnType<typeof createServices>;
let bank: FakeBank;
let alex: { id: string; cookie: string };
let blair: { id: string; cookie: string };

type Who = { cookie: string } | 'apiKey';
const call = (who: Who, method: 'GET' | 'PUT' | 'PATCH' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: who === 'apiKey' ? { authorization: `Bearer ${apiKey}` } : { cookie: who.cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
const plan = async (who: Who, query = 'scope=personal'): Promise<PayoffPlanView> => {
  const res = await call(who, 'GET', `/api/payoff-plan?${query}`);
  expect(res.statusCode).toBe(200);
  return res.json();
};
const recommended = (p: PayoffPlanView, name: string) => p.debts.find((d) => d.name === name)?.recommendedPaymentCents;
const setIncome = async (who: Who, incomeCents: number) =>
  expect((await call(who, 'PATCH', '/api/profile', { incomeCents, payFrequency: 'MONTHLY', taxState: 'TX' })).statusCode).toBe(200);
const takeHome = (incomeCents: number) => estimateMonthlyAfterTaxCents(incomeCents, 0, new Date(Date.UTC(2026, 11, 17, 12))).monthlyNetCents;

async function addDebt(who: { id: string; cookie: string }, debt: { name: string; balanceCents: number; aprBps: number; minimumPaymentCents: number; isShared?: boolean }) {
  const res = await call(who, 'POST', `/api/users/${who.id}/manual-debts`, { type: 'credit', subtype: 'credit card', ...debt });
  expect(res.statusCode).toBe(201);
  return res.json() as { accountId: string };
}

async function member(username: string, displayName: string) {
  const user = await services.auth.createMember({ username, password: `${username}-Pass-123!`, displayName });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: `${username}-Pass-123!` } });
  expect(res.statusCode).toBe(200);
  return { id: user.id, cookie: String(res.headers['set-cookie']).split(';')[0]! };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(TODAY);
  await db.user.deleteMany();
  bank = new FakeBank();
  services = createServices(env, silent, { providers: { get: () => bank } as unknown as Providers, db });
  app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web') });
  alex = await member('alex', 'Alex');
  blair = await member('blair', 'Blair');
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

afterAll(async () => {
  await db.user.deleteMany();
  await db.$disconnect();
});

describe('Payoff plan derivation', () => {
  it('derives the extra from profile income minus monthly-equivalent targets minus minimums, floored at 0', async () => {
    // No income yet: nothing derived, and the plan pays only minimums.
    await addDebt(alex, { name: 'High Rate Card', balanceCents: 100_000, aprBps: 2500, minimumPaymentCents: 5_000 });
    await addDebt(alex, { name: 'Small Store Card', balanceCents: 50_000, aprBps: 1000, minimumPaymentCents: 2_500 });
    let p = await plan(alex);
    expect(p.extra).toMatchObject({ derivedCents: null, overrideCents: null, effectiveCents: 0 });
    expect(p.debts.map((d) => d.recommendedPaymentCents).sort()).toEqual([2_500, 5_000]);

    await setIncome(alex, 600_000);
    p = await plan(alex);
    const income = takeHome(600_000);
    expect(p.extra).toMatchObject({
      monthlyGrossIncomeCents: 600_000,
      estimatedMonthlyTakeHomeCents: income,
      minimumDebtPaymentsCents: 7_500,
      activeTargetsMonthlyCents: 0,
      derivedCents: income - 7_500,
      effectiveCents: income - 7_500,
    });

    // A monthly $200 target and a weekly $150 one (650.00 a month) come off; archived ones don't count.
    expect((await call(alex, 'POST', '/api/category-targets', { name: 'Groceries', cadence: 'monthly', amountCents: 20_000 })).statusCode).toBe(201);
    expect((await call(alex, 'POST', '/api/category-targets', { name: 'Gas', cadence: 'weekly', amountCents: 15_000 })).statusCode).toBe(201);
    const archived = (await call(alex, 'POST', '/api/category-targets', { name: 'Old', cadence: 'monthly', amountCents: 99_999 })).json();
    expect((await call(alex, 'POST', `/api/category-targets/${archived.id}/archive`, {})).statusCode).toBe(200);
    p = await plan(alex);
    expect(p.extra.activeTargetsMonthlyCents).toBe(20_000 + 65_000);
    expect(p.extra.derivedCents).toBe(income - 85_000 - 7_500);

    // The same figure the Spending page shows as money left for debt.
    const summary = (await call(alex, 'GET', '/api/spending/summary?scope=personal')).json();
    expect(summary.capacity.remainingDebtPaydownCapacityCents).toBe(p.extra.derivedCents);

    // Another member's targets never change Alex's extra, even shared ones.
    expect((await call(blair, 'POST', '/api/category-targets', { name: 'Shared', cadence: 'monthly', amountCents: 50_000, isShared: true })).statusCode).toBe(201);
    expect((await plan(alex, 'scope=household')).extra.derivedCents).toBe(income - 85_000 - 7_500);

    // Targets above what is left floor the extra at 0.
    expect((await call(alex, 'POST', '/api/category-targets', { name: 'Rent', cadence: 'monthly', amountCents: income })).statusCode).toBe(201);
    p = await plan(alex);
    expect(p.extra.derivedCents).toBe(0);
    expect(p.extra.overCommittedCents).toBeGreaterThan(0);
    expect(p.extra.effectiveCents).toBe(0);
  });

  it('compares the strategies and recommends a payment for each debt under the active one', async () => {
    await addDebt(alex, { name: 'High Rate Card', balanceCents: 100_000, aprBps: 2500, minimumPaymentCents: 5_000 });
    await addDebt(alex, { name: 'Small Store Card', balanceCents: 50_000, aprBps: 1000, minimumPaymentCents: 2_500 });
    expect((await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: 30_000 })).statusCode).toBe(200);

    let p = await plan(alex);
    // Avalanche until one is chosen.
    expect(p).toMatchObject({ activeStrategyId: 'avalanche', strategyChosen: false, monthlyBudgetCents: 37_500, totalOwedCents: 150_000 });
    expect(p.strategies.map((s) => s.id)).toEqual(['avalanche', 'snowball', 'minimums-only']);
    const by = Object.fromEntries(p.strategies.map((s) => [s.id, s]));
    expect(by.avalanche!.totalInterestCents!).toBeLessThan(by.snowball!.totalInterestCents!);
    expect(by.snowball!.totalInterestCents!).toBeLessThan(by['minimums-only']!.totalInterestCents!);
    expect(by.avalanche!.monthsToDebtFree).toBe(5); // $375 a month clears $1,500 plus interest in 5 months
    expect(by.avalanche!.debtFreeMonth).toBe('2027-04');
    expect(by['minimums-only']!.monthsToDebtFree!).toBeGreaterThan(by.avalanche!.monthsToDebtFree!);

    const activate = (strategyId: string) => call(alex, 'PUT', '/api/payoff-plan/strategy', { strategyId });
    expect((await activate('avalanche')).json()).toEqual({ userId: alex.id, activeStrategyId: 'avalanche', extraOverrideCents: 30_000 });
    p = await plan(alex);
    expect(p.strategyChosen).toBe(true);
    expect(recommended(p, 'High Rate Card')).toBe(35_000);
    expect(recommended(p, 'Small Store Card')).toBe(2_500);
    expect(p.debts.find((d) => d.name === 'High Rate Card')).toMatchObject({ aboveMinimumCents: 30_000, payoffMonth: '2027-02' });

    expect((await activate('snowball')).statusCode).toBe(200);
    p = await plan(alex);
    expect(p.activeStrategyId).toBe('snowball');
    expect(p.strategies.find((s) => s.isActive)?.id).toBe('snowball');
    expect(recommended(p, 'Small Store Card')).toBe(32_500);
    expect(recommended(p, 'High Rate Card')).toBe(5_000);

    expect((await activate('minimums-only')).statusCode).toBe(200);
    p = await plan(alex);
    expect(p.totalRecommendedCents).toBe(7_500);

    expect((await activate('yolo')).statusCode).toBe(400);
    expect((await plan(alex)).activeStrategyId).toBe('minimums-only');
  });
});

describe('Extra override', () => {
  it('sets, replaces and clears the override; the derived amount comes back once cleared', async () => {
    await setIncome(alex, 600_000);
    await addDebt(alex, { name: 'Card', balanceCents: 100_000, aprBps: 2000, minimumPaymentCents: 5_000 });
    const derived = (await plan(alex)).extra.derivedCents!;
    expect(derived).toBeGreaterThan(0);

    const set = await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: 30_000 });
    expect(set.json()).toEqual({ userId: alex.id, activeStrategyId: null, extraOverrideCents: 30_000 });
    let p = await plan(alex);
    expect(p.extra).toMatchObject({ derivedCents: derived, overrideCents: 30_000, effectiveCents: 30_000 });
    expect(recommended(p, 'Card')).toBe(35_000);

    // An override of $0 is honoured (minimums only), not treated as "no override".
    await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: 0 });
    expect((await plan(alex)).extra.effectiveCents).toBe(0);

    // Stored per user, in integer cents.
    expect(await db.payoffPlan.findUnique({ where: { userId: alex.id } })).toMatchObject({ userId: alex.id, extraOverrideCents: 0 });

    expect((await call(alex, 'DELETE', '/api/payoff-plan/extra')).json()).toMatchObject({ extraOverrideCents: null });
    p = await plan(alex);
    expect(p.extra).toMatchObject({ overrideCents: null, effectiveCents: derived });

    await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: 12_345 });
    expect((await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: null })).json()).toMatchObject({ extraOverrideCents: null });

    for (const bad of [-1, 12.5, '300', 2_147_483_648]) {
      expect((await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: bad })).statusCode).toBe(400);
    }
  });

  it("keeps each member's strategy and override to themselves", async () => {
    await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: 30_000 });
    await call(alex, 'PUT', '/api/payoff-plan/strategy', { strategyId: 'snowball' });
    const b = await plan(blair);
    expect(b).toMatchObject({ activeStrategyId: 'avalanche', strategyChosen: false, extra: { overrideCents: null } });

    // A member can't read or change someone else's plan by naming them.
    expect((await call(blair, 'GET', `/api/payoff-plan?userId=${alex.id}`)).statusCode).toBe(403);
    expect((await call(blair, 'PUT', '/api/payoff-plan/extra', { userId: alex.id, extraOverrideCents: 0 })).statusCode).toBe(403);
    expect((await call(blair, 'PUT', '/api/payoff-plan/strategy', { userId: alex.id, strategyId: 'avalanche' })).statusCode).toBe(403);
    expect((await call(blair, 'DELETE', `/api/payoff-plan/extra?userId=${alex.id}`)).statusCode).toBe(403);
    expect((await plan(alex)).extra.overrideCents).toBe(30_000);

    // APP_API_KEY (CLI, console) must name the member, and then acts for them.
    expect((await call('apiKey', 'GET', '/api/payoff-plan')).statusCode).toBe(400);
    expect(await plan('apiKey', `userId=${alex.id}`)).toMatchObject({ userId: alex.id, activeStrategyId: 'snowball', extra: { overrideCents: 30_000 } });
    expect((await call('apiKey', 'PUT', '/api/payoff-plan/strategy', { userId: blair.id, strategyId: 'snowball' })).statusCode).toBe(200);
    expect((await call('apiKey', 'GET', '/api/payoff-plan?userId=nobody')).statusCode).toBe(404);

    // Without a session or key there is nothing.
    expect((await app.inject({ method: 'GET', url: '/api/payoff-plan' })).statusCode).toBe(401);
  });
});

describe('Payoff plan privacy', () => {
  it("never includes another member's private debts; shared ones only in the household plan", async () => {
    await addDebt(alex, { name: 'Alex Card', balanceCents: 100_000, aprBps: 2000, minimumPaymentCents: 5_000 });
    const secret = await addDebt(blair, { name: 'Blair Secret Loan', balanceCents: 900_000, aprBps: 3000, minimumPaymentCents: 20_000 });
    await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: 10_000 });

    for (const query of ['scope=personal', 'scope=household', '']) {
      const res = await call(alex, 'GET', `/api/payoff-plan?${query}`);
      expect(res.body).not.toContain('Blair Secret Loan');
      expect(res.body).not.toContain(secret.accountId);
      const p: PayoffPlanView = res.json();
      expect(p.debts.map((d) => d.name)).toEqual(['Alex Card']);
      expect(p.totalOwedCents).toBe(100_000);
      expect(p.monthlyBudgetCents).toBe(15_000);
    }

    // Blair's minimum doesn't come off Alex's derived extra either.
    await setIncome(alex, 500_000);
    expect((await plan(alex)).extra.minimumDebtPaymentsCents).toBe(5_000);

    // Once shared, it joins Alex's household plan (its minimum included), never the personal one.
    expect((await call(blair, 'PATCH', `/api/accounts/${secret.accountId}/sharing`, { isShared: true })).statusCode).toBe(200);
    const household = await plan(alex, 'scope=household');
    expect(household.debts.map((d) => [d.name, d.isOwn, d.ownerDisplayName])).toEqual([
      ['Blair Secret Loan', false, 'Blair'],
      ['Alex Card', true, 'Alex'],
    ]);
    expect(household.totalOwedCents).toBe(1_000_000);
    expect((await plan(alex, 'scope=personal')).debts.map((d) => d.name)).toEqual(['Alex Card']);

    expect((await call(blair, 'PATCH', `/api/accounts/${secret.accountId}/sharing`, { isShared: false })).statusCode).toBe(200);
    expect((await call(alex, 'GET', '/api/payoff-plan?scope=household')).body).not.toContain('Blair Secret Loan');
  });
});

describe('Plan follows balances', () => {
  it('recomputes after a manual balance edit: never more than owed, the rest rolls to the next debt', async () => {
    await addDebt(alex, { name: 'High Rate Card', balanceCents: 100_000, aprBps: 2500, minimumPaymentCents: 5_000 });
    const small = await addDebt(alex, { name: 'Small Store Card', balanceCents: 50_000, aprBps: 1000, minimumPaymentCents: 2_500 });
    await call(alex, 'PUT', '/api/payoff-plan/strategy', { strategyId: 'snowball' });
    await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: 30_000 });
    expect(recommended(await plan(alex), 'Small Store Card')).toBe(32_500);

    // The CLI/console route the acceptance test uses.
    expect((await call('apiKey', 'PATCH', `/api/accounts/${small.accountId}/manual-debt`, { userId: alex.id, balanceCents: 20_000 })).statusCode).toBe(200);
    const p = await plan(alex);
    expect(recommended(p, 'Small Store Card')).toBe(20_000);
    expect(recommended(p, 'High Rate Card')).toBe(17_500);
    expect(p.totalRecommendedCents).toBe(37_500);
    expect(p.debts.find((d) => d.name === 'Small Store Card')?.payoffMonth).toBe('2026-12');

    // Paid off: nothing recommended, all of the money goes to what is left.
    await call(alex, 'PATCH', `/api/accounts/${small.accountId}/manual-debt`, { balanceCents: 0 });
    const after = await plan(alex);
    expect(recommended(after, 'Small Store Card')).toBe(0);
    expect(recommended(after, 'High Rate Card')).toBe(35_000);
  });

  it('recomputes after a bank sync writes a new BalanceSnapshot', async () => {
    const externalId = 'item_visa';
    const conn = await db.connection.create({
      data: {
        userId: alex.id, provider: 'plaid', externalId, institutionName: 'Test Bank',
        accessTokenCiphertext: new TokenCipher(encryptionKey).encrypt('tok', connectionAad('plaid', externalId)),
      },
    });
    await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: 100_000 });
    expect((await services.sync.syncConnection(conn.id)).ok).toBe(true);
    let p = await plan(alex);
    expect(p.debts.find((d) => d.name === 'Bank Visa')).toMatchObject({ balanceOwedCents: 80_000, minimumPaymentCents: 4_000, recommendedPaymentCents: 80_000 });

    bank.balanceCents = 250_000;
    expect((await services.sync.syncConnection(conn.id)).ok).toBe(true);
    expect(await db.balanceSnapshot.count({ where: { account: { connectionId: conn.id } } })).toBe(2);
    p = await plan(alex);
    expect(p.debts.find((d) => d.name === 'Bank Visa')).toMatchObject({ balanceOwedCents: 250_000, recommendedPaymentCents: 104_000 });
    expect(p.totalOwedCents).toBe(250_000);
  });
});

describe('Payment allocation (src/domain/payoff.ts)', () => {
  const debts = [
    { accountId: 'a', balanceCents: 100_000, aprBps: 2500, minimumPaymentCents: 5_000 },
    { accountId: 'b', balanceCents: 50_000, aprBps: 1000, minimumPaymentCents: 2_500 },
  ];

  it('pays minimums first, then the strategy order, never more than owed', () => {
    expect(Object.fromEntries(allocatePayments(debts, 37_500, 'avalanche'))).toEqual({ a: 35_000, b: 2_500 });
    expect(Object.fromEntries(allocatePayments(debts, 37_500, 'snowball'))).toEqual({ a: 5_000, b: 32_500 });
    expect(Object.fromEntries(allocatePayments(debts, 37_500, 'minimums-only'))).toEqual({ a: 5_000, b: 2_500 });
    expect(Object.fromEntries(allocatePayments(debts, 1_000_000, 'snowball'))).toEqual({ a: 100_000, b: 50_000 });
  });

  it('reports a plan that never finishes when payments do not cover interest', () => {
    const stuck = simulatePlan([{ accountId: 'x', balanceCents: 1_000_000, aprBps: 3000, minimumPaymentCents: 1_000 }], 0, 'avalanche');
    expect(stuck).toMatchObject({ months: null, totalInterestCents: null });
    const none = buildPayoffPlan({
      userId: 'u', scope: 'personal', asOf: '2026-12-17', debts: [], strategyId: null, overrideCents: null,
      sources: { monthlyGrossIncomeCents: null, estimatedMonthlyTakeHomeCents: null, activeTargetsMonthlyCents: 0, minimumDebtPaymentsCents: 0, remainingDebtPaydownCapacityCents: null, overCommittedCents: 0 },
    });
    expect(none).toMatchObject({ totalOwedCents: 0, monthlyBudgetCents: 0, debts: [] });
    expect(none.strategies.every((s) => s.monthsToDebtFree === 0)).toBe(true);
  });
});
