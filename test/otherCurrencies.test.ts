import { createDb } from '../src/db.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { isUsd } from '../src/domain/currency.js';
import { buildApp } from '../src/http/app.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import type { NormalizedAccount, NormalizedTransaction } from '../src/domain/types.js';

const db = createDb();
const encryptionKey = Buffer.alloc(32, 1).toString('base64');
const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL, APP_API_KEY: 'k'.repeat(32), TOKEN_ENCRYPTION_KEY: encryptionKey });
const silent = { info() {}, warn() {}, error() {} };
const read = new Date('2026-12-16T12:00:00Z');

let app: FastifyInstance;
let services: ReturnType<typeof createServices>;
let alex: { id: string; cookie: string };
/** What the fake bank returns on the next sync. */
let synced: NormalizedTransaction[];

const call = (method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: { cookie: alex.cookie }, ...(payload ? { payload } : {}) });
const get = async (url: string) => {
  const res = await call('GET', url);
  expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
  return res.json();
};

const usdChecking: NormalizedAccount = {
  externalId: 'chk', name: 'Checking', officialName: null, mask: null, type: 'depository', subtype: 'checking', currency: 'USD', isClosed: false,
  currentBalanceCents: 100_000, availableBalanceCents: 100_000, creditLimitCents: null, apyBps: null, supportsTransactions: true,
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12));
  await db.user.deleteMany();
  await db.householdPlan.deleteMany();
  synced = [];
  const bank = {
    name: 'plaid', fetchAccounts: async () => [usdChecking], fetchDebtProfiles: async () => [], revoke: async () => {},
    syncTransactions: async () => ({ upserted: synced, removedExternalIds: [], nextCursor: 'next' }),
  };
  services = createServices(env, silent, { db, providers: { plaid: bank, get: () => bank } as unknown as Providers });
  app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web') });
  const login = { username: 'alex', password: 'alex-Pass-123!' };
  const { id } = await services.auth.createMember({ ...login, displayName: 'Alex' });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: login });
  alex = { id, cookie: String(res.headers['set-cookie']).split(';')[0]! };
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});
afterAll(async () => {
  await db.user.deleteMany();
  await db.householdPlan.deleteMany();
  await db.$disconnect();
});

async function linkBank() {
  const accessTokenCiphertext = new TokenCipher(encryptionKey).encrypt('tok', connectionAad('plaid', 'item'));
  return (await db.connection.create({ data: { userId: alex.id, provider: 'plaid', externalId: 'item', institutionName: 'Bank', accessTokenCiphertext, isShared: true } })).id;
}

/** A checking account, a savings account, an investment account and a card in `currency`, with a paycheck history and a purchase. */
async function addAccounts(connectionId: string, currency: string, categoryTargetId: string) {
  const account = (kind: string, data: object) =>
    db.account.create({ data: { connectionId, userId: alex.id, externalId: `${currency}-${kind}`, name: `${currency} ${kind}`, type: 'depository', currency, balanceAsOf: read, ...data } });
  const checking = await account('Checking', { subtype: 'checking', currentBalanceCents: 100_000 });
  await account('Savings', { subtype: 'savings', currentBalanceCents: 100_000, apyBps: currency === 'USD' ? 400 : 900 });
  await account('Roth', { type: 'investment', subtype: 'roth', currentBalanceCents: 70_000 });
  const card = await account('Card', {
    type: 'credit', subtype: 'credit card', currentBalanceCents: 40_000, creditLimitCents: currency === 'USD' ? 100_000 : 50_000,
    debtProfile: { create: { aprBps: 2000, minimumPaymentCents: 2_500, nextPaymentDueDate: '2026-12-28', isOverdue: currency !== 'USD' } },
  });
  const txn = (accountId: string, externalId: string, amountCents: number, date: string, data: object = {}) => ({
    accountId, userId: alex.id, externalId: `${currency}-${externalId}`, amountCents, currency, date, description: `${currency} ${externalId}`, ...data,
  });
  await db.transaction.createMany({
    data: [
      ...['2026-09-15', '2026-10-15', '2026-11-15'].map((date, i) => txn(checking.id, `PAY ${i}`, -300_000, date, { description: `${currency} PAYROLL`, category: 'INCOME', categoryDetailed: 'INCOME_WAGES' })),
      ...['2026-09-17', '2026-10-17', '2026-11-17'].map((date, i) => txn(card.id, `STREAM ${i}`, 1_500, date, { description: `${currency} STREAMING`, category: 'ENTERTAINMENT' })),
      txn(card.id, 'food', 6_000, '2026-12-10', { categoryTargetId, categorySource: 'user' }),
      txn(checking.id, 'paid', 1_000, '2026-12-11', { linkedDebtAccountId: card.id, debtLinkSource: 'user' }),
    ],
  });
  return { checking: checking.id, card: card.id };
}

/** Every dollar figure an account or transaction in another currency must stay out of. */
async function figures(targetId: string) {
  const [debts, spending, buy, payoff, simulation, plan, suggestions] = await Promise.all([
    get('/api/debts'),
    get('/api/spending/summary'),
    get(`/api/spending/can-i-buy?amountCents=1000&categoryId=${targetId}`),
    get('/api/payoff-plan'),
    get('/api/simulation'),
    get('/api/household-plan'),
    get('/api/recurring/suggestions'),
  ]);
  return { owed: [debts.totalOwedCents, debts.cosignedCents], spending, buy, payoff, derived: simulation.derived, form: simulation.form, plan: plan.plan, suggestions };
}

describe('money in another currency', () => {
  it('reads a missing currency as US dollars', () => {
    expect([{ currency: 'USD' }, { currency: null }, {}, { currency: 'CAD' }].map(isUsd)).toEqual([true, true, true, false]);
  });

  it('is listed with its currency but changes no dollar figure', async () => {
    const bank = await linkBank();
    const target = await db.categoryTarget.create({ data: { userId: alex.id, name: 'Food', cadence: 'monthly', amountCents: 50_000, isShared: true } });
    const usd = await addAccounts(bank, 'USD', target.id);
    expect((await call('PATCH', '/api/profile', { incomeCents: 600_000, payFrequency: 'MONTHLY', taxState: 'TX' })).statusCode).toBe(200);
    expect((await call('POST', '/api/household-plan/join')).statusCode).toBeLessThan(300);
    expect((await call('POST', '/api/household-plan/incomes', { label: 'Job', netCents: 300_000, payFrequency: 'MONTHLY', anchorPayday: '2026-12-15' })).statusCode).toBeLessThan(300);

    const before = await figures(target.id);
    // Real figures, so the comparison below means something.
    expect(before.derived.assets).toMatchObject({ cashCents: 200_000, savingsApyBps: 400, buckets: { roth: 70_000 } });
    expect(before.derived.credit).toEqual({ utilizationBps: 4000, anyOverdue: false });
    expect(before.derived.incomeStreams).toHaveLength(1);
    expect(before.owed).toEqual([40_000, 0]);
    expect(before.buy.cashBalanceCents).toBe(200_000);
    expect(before.spending.totals.totalSpentCents).toBe(6_000);
    expect(before.spending.capacity.minimumDebtPaymentsCents).toBe(2_500);
    expect(before.payoff.totalOwedCents).toBe(40_000);
    expect(before.plan.safeToSpend.checkingCents).toBe(100_000);
    expect(before.plan.debt.totalOwedCents).toBe(40_000);
    expect(before.suggestions).toHaveLength(1);

    const cad = await addAccounts(bank, 'CAD', target.id);
    // A purchase abroad on a dollar card, reported in the other currency.
    await db.transaction.create({
      data: { accountId: usd.card, userId: alex.id, externalId: 'abroad', amountCents: 9_900, currency: 'CAD', date: '2026-12-12', description: 'CAFE', categoryTargetId: target.id, categorySource: 'user' },
    });
    expect(await figures(target.id)).toEqual(before);
    expect((await call('PUT', `/api/accounts/${cad.card}/responsibility`, { paidBy: 'Sam' })).statusCode).toBe(200);
    expect(await figures(target.id)).toEqual(before);

    const { debts } = await get('/api/debts');
    expect(debts.map((d: { accountId: string; currency: string; paidThisCycleCents: number }) => [d.accountId, d.currency, d.paidThisCycleCents]).sort()).toEqual(
      [[usd.card, 'USD', 1_000], [cad.card, 'CAD', 1_000]].sort(),
    );
    const accounts = (await get('/api/connections')).flatMap((c: { accounts: Array<{ currency: string }> }) => c.accounts);
    expect(accounts.filter((a: { currency: string }) => a.currency === 'CAD')).toHaveLength(4);
  });

  it('still leaves a dollar payment on a debt in another currency out of spending', async () => {
    const bank = await linkBank();
    const target = await db.categoryTarget.create({ data: { userId: alex.id, name: 'Food', cadence: 'monthly', amountCents: 50_000, isShared: true } });
    const usd = await addAccounts(bank, 'USD', target.id);
    const cad = await addAccounts(bank, 'CAD', target.id);
    await db.transaction.create({
      data: {
        accountId: usd.checking, userId: alex.id, externalId: 'x', amountCents: 5_000, date: '2026-12-12', description: 'CARD PMT',
        linkedDebtAccountId: cad.card, debtLinkSource: 'user', categoryTargetId: target.id, categorySource: 'user',
      },
    });
    expect((await get('/api/spending/summary')).totals.totalSpentCents).toBe(6_000);
    // And its dollars aren't added to what was paid in the debt's own currency.
    const { debts } = await get('/api/debts');
    expect(debts.find((d: { accountId: string }) => d.accountId === cad.card).paidThisCycleCents).toBe(1_000);
  });

  it('links a payment to a debt added by hand without changing its dollar balance', async () => {
    const created = await call('POST', `/api/users/${alex.id}/manual-debts`, { name: 'Dentist', type: 'loan', balanceCents: 80_000, minimumPaymentCents: 5_000 });
    const debtId = created.json().accountId as string;
    expect((await call('POST', '/api/debt-link-rules', { pattern: 'dental', debtAccountId: debtId })).statusCode).toBe(201);
    const connectionId = await linkBank();
    const txn = (externalId: string, currency: string, description: string): NormalizedTransaction => ({
      externalId, accountExternalId: 'chk', amountCents: 5_000, currency, date: '2026-12-17', description, merchantName: null, category: null, categoryDetailed: null, pending: false,
    });
    synced = [txn('rule', 'CAD', 'DENTAL OFFICE'), txn('hand', 'CAD', 'ACH 0042'), txn('usd', 'USD', 'DENTAL OFFICE')];
    expect((await services.sync.syncConnection(connectionId)).ok).toBe(true);
    const idOf = async (externalId: string) => (await db.transaction.findFirstOrThrow({ where: { externalId } })).id;
    const state = async () => {
      const d = (await get('/api/debts')).debts.find((x: { accountId: string }) => x.accountId === debtId);
      return [d.balanceOwedCents, d.paidThisCycleCents];
    };
    // Only the payment in dollars came off.
    expect(await state()).toEqual([75_000, 5_000]);
    for (const id of [await idOf('rule'), await idOf('hand')]) {
      const linked = await call('PUT', `/api/transactions/${id}/debt-link`, { debtAccountId: debtId });
      expect(linked.json()).toMatchObject({ linkedDebtAccountId: debtId, currency: 'CAD', spendingExclusion: 'debtPayment' });
      expect(await state()).toEqual([75_000, 5_000]);
    }
    // A new amount from the bank, or unlinking, puts nothing back either.
    synced = [{ ...txn('hand', 'CAD', 'ACH 0042'), amountCents: 7_000 }];
    await services.sync.syncConnection(connectionId);
    expect((await call('DELETE', `/api/transactions/${await idOf('rule')}/debt-link`)).statusCode).toBeLessThan(300);
    expect(await state()).toEqual([75_000, 5_000]);
  });

  it('never pays or becomes a recurring bill', async () => {
    const bill = await call('POST', '/api/recurring', { payee: 'Streaming', cadence: 'monthly', expectedAmountCents: 1_500, nextDueDate: '2026-12-17' });
    expect(bill.statusCode).toBe(201);
    const connectionId = await linkBank();
    synced = [{
      externalId: 's', accountExternalId: 'chk', amountCents: 1_500, currency: 'CAD', date: '2026-12-17', description: 'STREAMING', merchantName: null,
      category: null, categoryDetailed: null, pending: false,
    }];
    await services.sync.syncConnection(connectionId);
    expect((await get('/api/recurring'))[0]).toMatchObject({ occurrences: 0, lastPaidDate: null });
    // Editing the bill looks for payments again.
    await call('PATCH', `/api/recurring/${bill.json().id}`, { amountToleranceCents: 200 });
    expect((await get('/api/recurring'))[0]).toMatchObject({ occurrences: 0 });
    const { id } = await db.transaction.findFirstOrThrow({ where: { externalId: 's' } });
    const res = await call('POST', '/api/recurring', { transactionId: id, cadence: 'monthly' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('CAD');
  });
});
