import { createDb } from '../src/db.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { parseAprs, splitByApr } from '../src/domain/aprs.js';
import { afterInterest, afterPayment, allocatePayments, buildPayoffPlan, type PayoffPlanView, type PlanDebtInput, reservedMinimumCents, simulatePlan, strategyOrder, toPlanDebt } from '../src/domain/payoff.js';
import type { NormalizedAccount, NormalizedApr, NormalizedDebtProfile, TransactionSyncResult } from '../src/domain/types.js';
import { buildApp } from '../src/http/app.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import type { DataProvider } from '../src/providers/types.js';
import { estimateMonthlyAfterTaxCents } from '../src/simulation/tax.js';

const db = createDb();
const apiKey = 'k'.repeat(32);
const encryptionKey = Buffer.alloc(32, 1).toString('base64');
const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL, APP_API_KEY: apiKey, TOKEN_ENCRYPTION_KEY: encryptionKey });
const silent = { info() {}, warn() {}, error() {} };
const TODAY = new Date(2026, 11, 17, 12, 0, 0); // Thu 2026-12-17 local

/** A bank that reports one credit card whose balance the test sets before each sync. */
class FakeBank implements DataProvider {
  readonly name = 'plaid' as const;
  balanceCents = 80_000;
  aprs: NormalizedApr[] = [];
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
      accountExternalId: 'acc_visa', aprBps: 2999, aprs: this.aprs, minimumPaymentCents: 4_000, nextPaymentDueDate: null, lastStatementBalanceCents: null,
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
const takeHome = (incomeCents: number) => estimateMonthlyAfterTaxCents(incomeCents, 0, '2026-12-17').monthlyNetCents;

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

  it("doesn't hold back the minimum of a $0 debt that was never marked paid off", async () => {
    await setIncome(alex, 600_000);
    const income = takeHome(600_000);
    // $1,000 a month is left after targets.
    expect((await call(alex, 'POST', '/api/category-targets', { name: 'Everything', cadence: 'monthly', amountCents: income - 100_000 })).statusCode).toBe(201);
    const a = await addDebt(alex, { name: 'Debt A', balanceCents: 0, aprBps: 0, minimumPaymentCents: 30_000 });
    await addDebt(alex, { name: 'Debt B', balanceCents: 1_000_000, aprBps: 1200, minimumPaymentCents: 20_000 });

    let p = await plan(alex);
    expect(p.extra).toMatchObject({ minimumDebtPaymentsCents: 20_000, derivedCents: 80_000 });
    expect(p).toMatchObject({ rolledOverMinimumsCents: 0, monthlyBudgetCents: 100_000, totalRecommendedCents: 100_000 });
    expect(p.strategies.find((s) => s.isActive)).toMatchObject({ monthsToDebtFree: 11, totalInterestCents: 47_940 });
    // The Spending page shows the same figures.
    const { capacity } = (await call(alex, 'GET', '/api/spending/summary?scope=personal')).json();
    expect(capacity).toMatchObject({ minimumDebtPaymentsCents: 20_000, remainingDebtPaydownCapacityCents: 80_000 });

    // Marked paid off, its minimum rolls on to Debt B: the same budget, not $300 more.
    await db.account.update({ where: { id: a.accountId }, data: { paidOffAt: TODAY } });
    p = await plan(alex);
    expect(p.extra).toMatchObject({ minimumDebtPaymentsCents: 50_000, derivedCents: 50_000 });
    expect(p).toMatchObject({ rolledOverMinimumsCents: 30_000, monthlyBudgetCents: 100_000 });
    expect(p.debts.find((d) => d.name === 'Debt A')?.minimumRollsTo?.name).toBe('Debt B');

    // Owing again, it needs its minimum again.
    expect((await call(alex, 'PATCH', `/api/accounts/${a.accountId}/manual-debt`, { balanceCents: 100_000 })).statusCode).toBe(200);
    p = await plan(alex);
    expect(p.extra.minimumDebtPaymentsCents).toBe(50_000);
    expect(p).toMatchObject({ rolledOverMinimumsCents: 0, monthlyBudgetCents: 100_000 });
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

  it('sets aside a minimum only for what is owed, may be owed, or was paid off', () => {
    const reserved = (balanceOwedCents: number | null, paidOff = false, minimumPaymentCents: number | null = 30_000) => reservedMinimumCents({ balanceOwedCents, minimumPaymentCents, paidOff });
    expect(reserved(1)).toBe(30_000);
    expect(reserved(0)).toBe(0);
    expect(reserved(-500)).toBe(0); // the card owes them
    expect(reserved(0, true)).toBe(30_000);
    expect(reserved(-500, true)).toBe(30_000);
    expect(reserved(null)).toBe(30_000);
    expect(reserved(100_000, false, null)).toBe(0);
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

describe('Monthly total', () => {
  const owed = (accountId: string, balanceOwedCents: number, minimumPaymentCents: number, paidOff = false): PlanDebtInput => ({
    accountId, userId: 'u', ownerDisplayName: 'U', name: accountId, balanceOwedCents, aprBps: 1200, minimumPaymentCents, isShared: false, connectionShared: false, missing: [], paidOff,
  });
  const view = (debts: PlanDebtInput[], strategyId: string) =>
    buildPayoffPlan({
      userId: 'u', scope: 'personal', asOf: '2026-12-17', debts, strategyId, overrideCents: 50_000,
      sources: { monthlyGrossIncomeCents: null, estimatedMonthlyTakeHomeCents: null, activeTargetsMonthlyCents: 0, minimumDebtPaymentsCents: 0, remainingDebtPaydownCapacityCents: null, overCommittedCents: 0 },
    });

  it('leaves out the extra under minimums-only, which never pays it', () => {
    const debts = [owed('a', 1_000_000, 20_000)];
    expect(view(debts, 'minimums-only')).toMatchObject({ monthlyBudgetCents: 20_000, totalRecommendedCents: 20_000, extra: { effectiveCents: 50_000 } });
    for (const id of ['avalanche', 'snowball']) expect(view(debts, id)).toMatchObject({ monthlyBudgetCents: 70_000, totalRecommendedCents: 70_000 });
  });

  it('matches the recommended payments under minimums-only with a paid-off debt, and one owing less than its minimum', () => {
    const debts = [owed('a', 1_000_000, 20_000), owed('b', 3_000, 5_000), owed('c', 0, 10_000, true)];
    expect(view(debts, 'minimums-only')).toMatchObject({ rolledOverMinimumsCents: 10_000, monthlyBudgetCents: 23_000, totalRecommendedCents: 23_000 });
    expect(view(debts, 'avalanche').monthlyBudgetCents).toBe(85_000);
  });
});

describe('Per-balance APRs', () => {
  const apr = (type: string, bps: number, balanceSubjectCents: number | null): NormalizedApr => ({ type, bps, balanceSubjectCents });
  /** $9,000 owed: $8,000 of it a 0% balance transfer and $1,000 of purchases at 19.99%. */
  const transferAprs = [apr('balance_transfer_apr', 0, 800_000), apr('purchase_apr', 1999, 100_000)];
  const card = (over: Partial<PlanDebtInput> = {}): PlanDebtInput => ({
    accountId: 'card', userId: 'u', ownerDisplayName: 'U', name: 'Transfer Card', balanceOwedCents: 900_000, aprBps: 1999, aprSource: 'provider', aprs: transferAprs,
    minimumPaymentCents: 10_000, isShared: false, connectionShared: false, missing: [], ...over,
  });
  const loan = (over: Partial<PlanDebtInput> = {}) => card({ accountId: 'loan', name: 'Loan', balanceOwedCents: 500_000, aprBps: 1200, aprs: [], ...over });
  const view = (debts: PlanDebtInput[], overrideCents: number, strategyId = 'avalanche') =>
    buildPayoffPlan({
      userId: 'u', scope: 'personal', asOf: '2026-12-17', debts, strategyId, overrideCents,
      sources: { monthlyGrossIncomeCents: null, estimatedMonthlyTakeHomeCents: null, activeTargetsMonthlyCents: 0, minimumDebtPaymentsCents: 0, remainingDebtPaydownCapacityCents: null, overCommittedCents: 0 },
    });
  const interest = (d: PlanDebtInput) => afterInterest(toPlanDebt(d)).balanceCents - d.balanceOwedCents!;
  const totalInterest = (p: PayoffPlanView) => p.strategies.find((s) => s.isActive)!.totalInterestCents;

  it('charges each balance its own APR: $16.66 a month, not $149.93', () => {
    expect(interest(card())).toBe(1_666);
    expect(interest(card({ aprs: [] }))).toBe(14_993);
    // The plan: the $6,000 minimum comes off the transfer, so month 1 leaves $1,000 at 19.99%, and month 2 clears the card.
    expect(totalInterest(view([card({ minimumPaymentCents: 600_000 })], 0))).toBe(1_666);
  });

  it("charges the card's APR on what the reported balances don't cover", () => {
    expect(splitByApr(900_000, 1999, [apr('balance_transfer_apr', 0, 800_000)])).toEqual([{ aprBps: 0, balanceCents: 800_000 }, { aprBps: 1999, balanceCents: 100_000 }]);
    expect(interest(card({ aprs: [apr('balance_transfer_apr', 0, 800_000)] }))).toBe(1_666);
    // Rates with no balance, or a balance of 0 or less, say nothing about what is owed.
    expect(interest(card({ aprs: [apr('cash_apr', 2999, null), apr('special', 0, 0), apr('special', 0, -500)] }))).toBe(14_993);
  });

  it('scales reported balances down to a smaller balance without losing or adding a cent', () => {
    expect(splitByApr(450_000, 1999, transferAprs)).toEqual([{ aprBps: 0, balanceCents: 400_000 }, { aprBps: 1999, balanceCents: 50_000 }]);
    const thirds = [apr('a', 1, 1_000), apr('b', 2, 1_000), apr('c', 3, 1_000)];
    for (const owed of [1, 2, 100, 1_001, 2_999]) {
      const parts = splitByApr(owed, 1999, thirds);
      expect(parts.reduce((s, p) => s + p.balanceCents, 0)).toBe(owed);
      expect(parts.every((p) => Number.isInteger(p.balanceCents) && p.balanceCents > 0)).toBe(true);
    }
    expect(splitByApr(0, 1999, transferAprs)).toEqual([]);
    // A balance the bank never sent isn't a paid-off one.
    expect(view([card({ balanceOwedCents: null })], 0)).toMatchObject({ totalOwedCents: 0, debts: [{ balanceOwedCents: null, paidOff: false }] });
    expect(view([card({ balanceOwedCents: 0 })], 0)).toMatchObject({ totalOwedCents: 0, monthlyBudgetCents: 0 });
  });

  it('reads stored APRs, leaving out what is malformed', () => {
    expect(parseAprs(JSON.stringify(transferAprs))).toEqual(transferAprs);
    for (const bad of [null, undefined, '', '{', 'null', '7', '"x"', '{"type":"purchase_apr"}']) expect(parseAprs(bad)).toEqual([]);
    const mixed = [null, 'x', apr('a', -1, 100), apr('b', 1.5, 100), { type: 'c', bps: 100 }, { ...apr('d', 100, 0), balanceSubjectCents: '100' }, transferAprs[0]];
    expect(parseAprs(JSON.stringify(mixed))).toEqual([transferAprs[0]]);
  });

  it('takes the minimum off the lowest APR and anything above it off the highest', () => {
    const paid = afterPayment(toPlanDebt(card()), 40_000);
    expect(paid.balanceCents).toBe(860_000);
    expect(paid.parts).toEqual([{ aprBps: 0, balanceCents: 790_000 }, { aprBps: 1999, balanceCents: 70_000 }]);
    // More than the 19.99% part: the rest goes to the next highest rate.
    expect(afterPayment(toPlanDebt(card()), 150_000).parts).toEqual([{ aprBps: 0, balanceCents: 750_000 }]);
    expect(afterPayment(toPlanDebt(card()), 900_000)).toMatchObject({ balanceCents: 0, parts: [] });
  });

  it('avalanche pays the 19.99% part, then a 12% loan, and the 0% transfer last', () => {
    const recommendedFor = (extra: number, strategyId?: string) => Object.fromEntries(view([card(), loan()], extra, strategyId).debts.map((d) => [d.accountId, d.recommendedPaymentCents]));
    expect(recommendedFor(60_000)).toEqual({ card: 70_000, loan: 10_000 });
    expect(recommendedFor(150_000)).toEqual({ card: 110_000, loan: 60_000 });
    expect(recommendedFor(650_000)).toEqual({ card: 170_000, loan: 500_000 });
    // Snowball still goes by the whole balance.
    expect(recommendedFor(150_000, 'snowball')).toEqual({ card: 10_000, loan: 160_000 });

    const order = (...debts: PlanDebtInput[]) => strategyOrder(debts.map(toPlanDebt), 'avalanche')!.map((d) => d.accountId);
    expect(order(loan(), card())).toEqual(['card', 'loan']);
    // Only the transfer is left on the card, so its 19.99% purchase APR no longer puts it first.
    expect(order(card({ balanceOwedCents: 800_000, aprs: [transferAprs[0]!] }), loan())).toEqual(['loan', 'card']);
  });

  it('uses a typed APR for the whole balance, in place of every rate the bank reports', () => {
    const typed = card({ aprBps: 999, aprSource: 'manual' });
    expect(interest(typed)).toBe(7_493);
    expect(view([typed, loan()], 50_000)).toEqual(view([{ ...typed, aprs: [] }, loan()], 50_000));
  });

  it('gives the same plan as one rate when the balances all charge it', () => {
    const oneRate = [apr('purchase_apr', 1999, 700_000), apr('cash_apr', 1999, 200_000)];
    for (const strategyId of ['avalanche', 'snowball', 'minimums-only']) {
      expect(view([card({ aprs: oneRate, minimumPaymentCents: 20_000 }), loan()], 12_345, strategyId)).toEqual(view([card({ aprs: [], minimumPaymentCents: 20_000 }), loan()], 12_345, strategyId));
    }
  });

  it('keeps the figures it always had for debts with no per-balance APRs', () => {
    const outcome = simulatePlan([
      { accountId: 'a', balanceCents: 100_000, aprBps: 2500, minimumPaymentCents: 5_000 },
      { accountId: 'b', balanceCents: 50_000, aprBps: 1000, minimumPaymentCents: 2_500 },
    ], 30_000, 'avalanche');
    expect(outcome).toEqual({ firstMonth: new Map([['a', 35_000], ['b', 2_500]]), months: 5, totalInterestCents: 3_143, paidOffMonth: new Map([['a', 3], ['b', 5]]) });
  });

  it('uses the synced APRs, until an APR is typed in', async () => {
    const externalId = 'item_visa';
    const conn = await db.connection.create({
      data: {
        userId: alex.id, provider: 'plaid', externalId, institutionName: 'Test Bank',
        accessTokenCiphertext: new TokenCipher(encryptionKey).encrypt('tok', connectionAad('plaid', externalId)),
      },
    });
    bank.balanceCents = 900_000;
    bank.aprs = transferAprs;
    expect((await services.sync.syncConnection(conn.id)).ok).toBe(true);
    // $4,040 a month: the $40 minimum off the transfer, $1,000 off the purchases, so nothing is left to charge interest.
    await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: 400_000 });
    expect(totalInterest(await plan(alex))).toBe(0);
    const debts = (await call(alex, 'GET', '/api/debts?scope=personal')).json().debts;
    expect(debts[0].aprs).toEqual(transferAprs);

    const accountId = debts[0].accountId;
    expect((await call(alex, 'PUT', `/api/accounts/${accountId}/debt-terms`, { userId: alex.id, aprBps: 999 })).statusCode).toBe(200);
    // $4,960 then $961.29 at 9.99%.
    expect(totalInterest(await plan(alex))).toBe(4_129 + 800);

    // A stored value that can't be read falls back to the card's own APR.
    await db.manualDebtTerms.delete({ where: { accountId } });
    await db.debtProfile.update({ where: { accountId }, data: { aprsJson: '{broken' } });
    expect(totalInterest(await plan(alex))).toBeGreaterThan(4_929);
  });
});
