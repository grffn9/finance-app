import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';
import type { Providers } from '../src/providers/registry.js';

const db = new PrismaClient();
const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});
const silent = { info() {}, warn() {}, error() {} };
const auth = { authorization: `Bearer ${'k'.repeat(32)}` };

/** Any call to Plaid fails the test: debts added by hand have no bank behind them. */
const plaidCalls = vi.fn();
const providers = {
  plaid: { revoke: plaidCalls, createLinkToken: plaidCalls, exchangePublicToken: plaidCalls },
  get: () => ({ fetchAccounts: plaidCalls, syncTransactions: plaidCalls, fetchDebtProfiles: plaidCalls, revoke: plaidCalls }),
} as unknown as Providers;

let app: FastifyInstance;
let services: ReturnType<typeof createServices>;
let alex: string;
let sam: string;
let linkedCard: string;
let checking: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-07T12:00:00Z'));
  plaidCalls.mockReset();
  await db.user.deleteMany();
  await db.simulationRun.deleteMany();
  await db.simulationForm.deleteMany();

  alex = (await db.user.create({ data: { displayName: 'Alex' } })).id;
  sam = (await db.user.create({ data: { displayName: 'Sam' } })).id;
  const bank = await db.connection.create({
    data: { userId: alex, provider: 'plaid', externalId: `item_${Math.random()}`, institutionName: 'Capital One', accessTokenCiphertext: 'x' },
  });
  linkedCard = (
    await db.account.create({
      data: { connectionId: bank.id, externalId: 'card', name: 'Venture', type: 'credit', subtype: 'credit card', currentBalanceCents: 120_000, creditLimitCents: 500_000 },
    })
  ).id;
  checking = (
    await db.account.create({
      data: { connectionId: bank.id, externalId: 'chk', name: 'Checking', type: 'depository', subtype: 'checking', currentBalanceCents: 800_000 },
    })
  ).id;

  services = createServices(env, silent, { db, providers });
  app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web') });
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});
afterAll(async () => {
  await db.user.deleteMany();
  await db.$disconnect();
});

const irsPlan = {
  name: 'IRS installment agreement',
  type: 'loan',
  subtype: 'other',
  balanceCents: 1_500_000,
  aprBps: 1000,
  minimumPaymentCents: 110_000,
  paymentDueDay: 28,
  paymentMatch: 'IRS USATAXPYMT',
  notes: 'Agreement letter, March 2026',
};

const addDebt = (userId: string, body: object) => app.inject({ method: 'POST', url: `/api/users/${userId}/manual-debts`, headers: auth, payload: body });
const getDebts = async (userId: string) => (await app.inject({ method: 'GET', url: `/api/users/${userId}/debts`, headers: auth })).json();

describe('adding a debt by hand', () => {
  it('creates it under an "Added by hand" login, and the dashboard lists it with its terms', async () => {
    const res = await addDebt(alex, irsPlan);
    expect(res.statusCode).toBe(201);
    const created = res.json();
    expect(created).toMatchObject({
      name: 'IRS installment agreement',
      institutionName: 'Added by hand',
      isManual: true,
      type: 'loan',
      balanceOwedCents: 1_500_000,
      aprBps: 1000,
      aprSource: 'manual',
      minimumPaymentCents: 110_000,
      minimumPaymentSource: 'manual',
      nextPaymentDueDate: '2026-11-28',
      paymentMatch: 'IRS USATAXPYMT',
      missing: [],
    });

    const { debts, totalOwedCents } = await getDebts(alex);
    expect(debts.map((d: { name: string; isManual: boolean }) => [d.name, d.isManual])).toEqual([
      ['IRS installment agreement', true],
      ['Venture', false],
    ]);
    expect(totalOwedCents).toBe(1_500_000 + 120_000);

    const conns = (await app.inject({ method: 'GET', url: `/api/users/${alex}/connections`, headers: auth })).json();
    const manual = conns.find((c: { provider: string }) => c.provider === 'manual');
    expect(manual).toMatchObject({ institutionName: 'Added by hand', status: 'active' });
    expect(manual.accounts.map((a: { name: string }) => a.name)).toEqual(['IRS installment agreement']);
    expect(await db.balanceSnapshot.count({ where: { accountId: created.accountId } })).toBe(1);
    expect(plaidCalls).not.toHaveBeenCalled();
  });

  it('flags terms left blank, the same way as for a bank debt', async () => {
    const res = await addDebt(sam, { name: 'Roof repair', type: 'loan', subtype: 'personal', balanceCents: 480_000 });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ aprSource: null, minimumPaymentSource: null, missing: ['apr', 'minimumPayment', 'dueDate'] });
  });

  it("puts each person's later debts under the same login", async () => {
    await addDebt(alex, irsPlan);
    await addDebt(alex, { name: 'SBA loan', type: 'loan', subtype: 'business', balanceCents: 15_000_000 });
    await addDebt(sam, { name: 'Roof repair', type: 'loan', balanceCents: 480_000 });

    const manual = await db.connection.findMany({ where: { provider: 'manual' }, include: { accounts: true }, orderBy: { userId: 'asc' } });
    expect(manual).toHaveLength(2);
    expect(Object.fromEntries(manual.map((c) => [c.userId, c.accounts.length]))).toEqual({ [alex]: 2, [sam]: 1 });
  });

  it('rejects amounts the database cannot store, instead of failing while saving', async () => {
    // Int columns stop at 2,147,483,647 cents (about $21.4M).
    expect((await addDebt(alex, { ...irsPlan, balanceCents: 3_000_000_000 })).statusCode).toBe(400);
    expect((await addDebt(alex, { ...irsPlan, minimumPaymentCents: 3_000_000_000 })).statusCode).toBe(400);
    expect((await addDebt(alex, { ...irsPlan, type: 'credit', creditLimitCents: 3_000_000_000 })).statusCode).toBe(400);
    expect((await addDebt(alex, { ...irsPlan, balanceCents: 2_147_483_647 })).statusCode).toBe(201);

    const { accountId } = (await addDebt(alex, irsPlan)).json();
    const patch = await app.inject({ method: 'PATCH', url: `/api/accounts/${accountId}/manual-debt`, headers: auth, payload: { userId: alex, balanceCents: 3_000_000_000 } });
    expect(patch.statusCode).toBe(400);
    const terms = await app.inject({ method: 'PUT', url: `/api/accounts/${linkedCard}/debt-terms`, headers: auth, payload: { userId: alex, minimumPaymentCents: 3_000_000_000 } });
    expect(terms.statusCode).toBe(400);
  });

  it('rejects bad input and unknown people', async () => {
    expect((await addDebt(alex, { ...irsPlan, balanceCents: -5 })).statusCode).toBe(400);
    expect((await addDebt(alex, { ...irsPlan, type: 'depository' })).statusCode).toBe(400);
    expect((await addDebt(alex, { ...irsPlan, name: '  ' })).statusCode).toBe(400);
    expect((await addDebt('nobody', irsPlan)).statusCode).toBe(404);
  });
});

describe('changing and removing a debt added by hand', () => {
  const patch = (accountId: string, body: object) =>
    app.inject({ method: 'PATCH', url: `/api/accounts/${accountId}/manual-debt`, headers: auth, payload: body });

  it('updates the balance and records it in the balance history', async () => {
    const { accountId } = (await addDebt(alex, irsPlan)).json();
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));

    const res = await patch(accountId, { userId: alex, balanceCents: 1_400_000, name: 'IRS plan (2024 taxes)' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ balanceOwedCents: 1_400_000, name: 'IRS plan (2024 taxes)' });

    const history = (await app.inject({ method: 'GET', url: `/api/accounts/${accountId}/balance-history?userId=${alex}`, headers: auth })).json();
    expect(history.map((h: { currentCents: number }) => h.currentCents)).toEqual([1_500_000, 1_400_000]);
  });

  it('records the balance as it stands after a credit-limit change, even when another update lands at the same time', async () => {
    const { accountId } = (await addDebt(alex, { name: 'Store card', type: 'credit', balanceCents: 100_000, creditLimitCents: 500_000 })).json();

    const [byBalance, byLimit] = await Promise.all([
      patch(accountId, { userId: alex, balanceCents: 90_000 }),
      patch(accountId, { userId: alex, creditLimitCents: 600_000 }),
    ]);
    expect([byBalance.statusCode, byLimit.statusCode]).toEqual([200, 200]);

    // Every snapshot shows a balance the account really had, and the newest one shows where it ended up.
    const account = await db.account.findUniqueOrThrow({ where: { id: accountId } });
    expect(account).toMatchObject({ currentBalanceCents: 90_000, creditLimitCents: 600_000 });
    const history = await db.balanceSnapshot.findMany({ where: { accountId }, orderBy: [{ capturedAt: 'asc' }, { id: 'asc' }] });
    expect(history.map((h) => h.currentCents).every((c) => c === 100_000 || c === 90_000)).toBe(true);
    expect(history.some((h) => h.currentCents === 90_000 && h.limitCents === 600_000)).toBe(true);
  });

  it('deletes a debt once when two deletes arrive together, and reports the second as not found', async () => {
    const { accountId } = (await addDebt(alex, irsPlan)).json();
    const del = () => app.inject({ method: 'DELETE', url: `/api/accounts/${accountId}?userId=${alex}`, headers: auth });
    const codes = (await Promise.all([del(), del()])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([204, 404]);
    expect(await db.connection.count({ where: { provider: 'manual' } })).toBe(0);
  });

  it("won't change a debt that comes from a bank, or someone else's", async () => {
    const { accountId } = (await addDebt(alex, irsPlan)).json();
    expect((await patch(linkedCard, { userId: alex, balanceCents: 1 })).statusCode).toBe(404);
    expect((await patch(accountId, { userId: sam, balanceCents: 1 })).statusCode).toBe(404);
    expect((await db.account.findUniqueOrThrow({ where: { id: linkedCard } })).currentBalanceCents).toBe(120_000);
  });

  it('deletes it, and drops the "Added by hand" login once it holds nothing', async () => {
    const first = (await addDebt(alex, irsPlan)).json();
    const second = (await addDebt(alex, { name: 'SBA loan', type: 'loan', balanceCents: 15_000_000 })).json();
    const del = (accountId: string, userId = alex) => app.inject({ method: 'DELETE', url: `/api/accounts/${accountId}?userId=${userId}`, headers: auth });

    expect((await del(linkedCard)).statusCode).toBe(404);
    expect((await del(first.accountId, sam)).statusCode).toBe(404);

    expect((await del(first.accountId)).statusCode).toBe(204);
    expect((await getDebts(alex)).debts.map((d: { name: string }) => d.name)).toEqual(['SBA loan', 'Venture']);
    expect(await db.connection.count({ where: { provider: 'manual' } })).toBe(1);

    expect((await del(second.accountId)).statusCode).toBe(204);
    expect(await db.connection.count({ where: { provider: 'manual' } })).toBe(0);
    expect(plaidCalls).not.toHaveBeenCalled();
  });

  it('removes the whole "Added by hand" login without contacting Plaid', async () => {
    const { connectionId } = (await addDebt(alex, irsPlan)).json();
    const res = await app.inject({ method: 'DELETE', url: `/api/connections/${connectionId}?userId=${alex}`, headers: auth });
    expect(res.statusCode).toBe(204);
    expect(await db.connection.count({ where: { provider: 'manual' } })).toBe(0);
    expect(plaidCalls).not.toHaveBeenCalled();
  });

  it('is never synced with a bank', async () => {
    const { connectionId } = (await addDebt(alex, irsPlan)).json();
    // Only the debt added by hand is left to consider (the fake bank login has no real token).
    await db.connection.updateMany({ where: { provider: 'plaid' }, data: { status: 'disconnected' } });
    const results = await services.sync.syncAll();
    expect(results.map((r) => r.connectionId)).not.toContain(connectionId);
    plaidCalls.mockReset();

    // "Sync now" on it does nothing, rather than fail or reach Plaid.
    const res = await app.inject({ method: 'POST', url: `/api/connections/${connectionId}/sync`, headers: auth, payload: { userId: alex } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, status: 'active' });
    expect(plaidCalls).not.toHaveBeenCalled();
    expect(await db.account.count({ where: { connectionId } })).toBe(1);
  });
});

describe('payments made on a debt added by hand', () => {
  async function irsPaymentsFromChecking() {
    for (const month of ['08', '09', '10']) {
      await db.transaction.createMany({
        data: [
          { accountId: checking, externalId: `rent-${month}`, amountCents: 300_000, date: `2026-${month}-01`, description: 'RENT', category: 'RENT_AND_UTILITIES' },
          // Real Plaid data files these as tax payments, so they'd count as essential spending.
          {
            accountId: checking, externalId: `irs-${month}`, amountCents: 110_000, date: `2026-${month}-28`, description: 'IRS USATAXPYMT 270612345',
            category: 'GOVERNMENT_AND_NON_PROFIT', categoryDetailed: 'GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT',
          },
        ],
      });
    }
  }
  const essential = async () => (await app.inject({ method: 'GET', url: '/api/simulation', headers: auth })).json().derived.spending.essentialMonthlyCents;

  it("stay out of spending once the debt says how they show in the bank, so they aren't counted twice", async () => {
    await irsPaymentsFromChecking();
    const { paymentMatch: _, ...noMatch } = irsPlan;
    const { accountId } = (await addDebt(alex, noMatch)).json();
    expect(await essential()).toBe(410_000);

    const res = await app.inject({
      method: 'PUT', url: `/api/accounts/${accountId}/debt-terms`, headers: auth, payload: { userId: alex, paymentMatch: 'irs usataxpymt' },
    });
    expect(res.statusCode).toBe(200);
    expect(await essential()).toBe(300_000);
    expect((await getDebts(alex)).debts[0]).toMatchObject({ name: 'IRS installment agreement', paymentMatch: 'irs usataxpymt' });
  });

  it('show up in the simulation as a debt with its terms', async () => {
    await irsPaymentsFromChecking();
    const { accountId } = (await addDebt(alex, irsPlan)).json();
    const view = (await app.inject({ method: 'GET', url: '/api/simulation', headers: auth })).json();

    expect(view.derived.spending.essentialMonthlyCents).toBe(300_000);
    expect(view.derived.debts.find((d: { accountId: string }) => d.accountId === accountId)).toMatchObject({
      name: 'IRS installment agreement', institutionName: 'Added by hand', balanceCents: 1_500_000, aprBps: 1000, minimumPaymentCents: 110_000, dueDay: 28,
      dueDateSource: 'manual',
    });
    expect(view.form.debts.map((d: { accountId: string }) => d.accountId)).toContain(accountId);
  });
});
