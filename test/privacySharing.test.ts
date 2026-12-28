import { createDb } from '../src/db.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';
import type { Providers } from '../src/providers/registry.js';

const db = createDb();
const apiKey = 'k'.repeat(32);
const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: apiKey,
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});
const silent = { info() {}, warn() {}, error() {} };
const keyAuth = { authorization: `Bearer ${apiKey}` };

/** Any call to Plaid fails the test: nothing here needs the bank. */
const plaidCalls = vi.fn(() => {
  throw new Error('unexpected Plaid call');
});
const providers = {
  plaid: { revoke: plaidCalls, createLinkToken: plaidCalls, exchangePublicToken: plaidCalls },
  get: () => ({ fetchAccounts: plaidCalls, syncTransactions: plaidCalls, fetchDebtProfiles: plaidCalls, revoke: plaidCalls }),
} as unknown as Providers;

let app: FastifyInstance;
let services: ReturnType<typeof createServices>;
let alex: { id: string; cookie: string };
let blair: { id: string; cookie: string };
let alexBank: string;
let alexChecking: string;
let alexCard: string;
let alexVisa: string;
let blairLoan: string;
let alexTxns: string[];

/** Everything of Alex's that Blair must not see unless Alex shares it. */
const ALEX_SECRETS = ['Alex Bank', 'Alex Checking', 'Alex Card', 'Alex Private Visa', 'ALEX SECRET PURCHASE', 'ALEX PAYCHECK'];

type Who = { cookie: string } | 'apiKey';
const headers = (who: Who) => (who === 'apiKey' ? keyAuth : { cookie: who.cookie });
const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: headers(who), ...(payload === undefined ? {} : { payload: payload as object }) });

async function member(username: string, displayName: string) {
  const user = await services.auth.createMember({ username, password: `${username}-Pass-123!`, displayName });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: `${username}-Pass-123!` } });
  expect(res.statusCode).toBe(200);
  return { id: user.id, cookie: String(res.headers['set-cookie']).split(';')[0]! };
}

function expectNoSecrets(body: string, except: string[] = []) {
  for (const s of ALEX_SECRETS.filter((x) => !except.includes(x))) expect(body, `leaked "${s}"`).not.toContain(s);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-07T12:00:00Z'));
  plaidCalls.mockClear();
  await db.user.deleteMany();
  await db.simulationRun.deleteMany();
  await db.simulationForm.deleteMany();

  services = createServices(env, silent, { db, providers });
  app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web') });
  alex = await member('alex', 'Alex');
  blair = await member('blair', 'Blair');

  // Alex's linked bank. Accounts are written without userId, as rows from before ownership existed.
  alexBank = (
    await db.connection.create({
      data: { userId: alex.id, provider: 'plaid', externalId: `item_${Math.random()}`, institutionName: 'Alex Bank', accessTokenCiphertext: 'x' },
    })
  ).id;
  alexChecking = (
    await db.account.create({
      data: { connectionId: alexBank, externalId: 'chk', name: 'Alex Checking', type: 'depository', subtype: 'checking', currentBalanceCents: 250_000 },
    })
  ).id;
  alexCard = (
    await db.account.create({
      data: { connectionId: alexBank, externalId: 'card', name: 'Alex Card', type: 'credit', subtype: 'credit card', currentBalanceCents: 50_000, creditLimitCents: 500_000 },
    })
  ).id;
  await db.transaction.createMany({
    data: [
      { accountId: alexChecking, externalId: 't1', amountCents: -400_000, date: '2026-11-01', description: 'ALEX PAYCHECK', category: 'INCOME' },
      { accountId: alexCard, externalId: 't2', amountCents: 4_200, date: '2026-11-02', description: 'ALEX SECRET PURCHASE' },
    ],
  });
  alexTxns = (await db.transaction.findMany({ where: { account: { connectionId: alexBank } }, orderBy: { externalId: 'asc' } })).map((t) => t.id);

  const visa = await call(alex, 'POST', `/api/users/${alex.id}/manual-debts`, {
    name: 'Alex Private Visa', type: 'credit', subtype: 'credit card', balanceCents: 123_456, minimumPaymentCents: 4_000, aprBps: 2_400,
  });
  expect(visa.statusCode).toBe(201);
  alexVisa = visa.json().accountId;
  const loan = await call(blair, 'POST', `/api/users/${blair.id}/manual-debts`, {
    name: 'Blair Car Loan', type: 'loan', subtype: 'auto', balanceCents: 10_000, minimumPaymentCents: 2_500, aprBps: 600,
  });
  expect(loan.statusCode).toBe(201);
  blairLoan = loan.json().accountId;
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});
afterAll(async () => {
  await db.user.deleteMany();
  await db.simulationRun.deleteMany();
  await db.simulationForm.deleteMany();
  await db.$disconnect();
});

describe('ownership', () => {
  it('backfills owners on rows from before ownership existed, private by default, and is safe to run again', async () => {
    expect(await db.account.count({ where: { userId: null } })).toBe(2);
    expect(await services.records.backfillOwnership()).toEqual({ accounts: 2, transactions: 2 });
    expect(await services.records.backfillOwnership()).toEqual({ accounts: 0, transactions: 0 });

    const accounts = await db.account.findMany({ include: { connection: true } });
    expect(accounts).toHaveLength(4);
    for (const a of accounts) {
      expect(a.userId).toBe(a.connection.userId);
      expect(a.isShared).toBe(false);
      expect(a.connection.isShared).toBe(false);
    }
    const txns = await db.transaction.findMany({ include: { account: { include: { connection: true } } } });
    expect(txns).toHaveLength(2);
    for (const t of txns) {
      expect(t.userId).toBe(t.account!.connection.userId);
      expect(t.isShared).toBe(false);
    }
  });

  it('shows owners all of their own records, even before the backfill has run', async () => {
    const debts = (await call(alex, 'GET', '/api/debts?scope=personal')).json();
    expect(debts.debts.map((d: { name: string }) => d.name).sort()).toEqual(['Alex Card', 'Alex Private Visa']);
    expect(debts.totalOwedCents).toBe(173_456);
    expect(debts.debts.every((d: { userId: string; isShared: boolean }) => d.userId === alex.id && !d.isShared)).toBe(true);

    const own = (await call(alex, 'GET', `/api/users/${alex.id}/connections`)).json();
    expect(own.map((c: { institutionName: string }) => c.institutionName).sort()).toEqual(['Added by hand', 'Alex Bank']);
    expect(own.find((c: { id: string }) => c.id === alexBank).accounts).toHaveLength(2);

    expect((await call(alex, 'GET', `/api/accounts/${alexCard}/transactions`)).json()).toHaveLength(1);
    expect((await call(alex, 'GET', '/api/transactions?scope=personal')).json()).toHaveLength(2);
  });
});

describe('private by default', () => {
  it("keeps a member's records out of other members' API responses and household totals", async () => {
    const debts = await call(blair, 'GET', '/api/debts?scope=household');
    expect(debts.json().debts.map((d: { name: string }) => d.name)).toEqual(['Blair Car Loan']);
    expect(debts.json().totalOwedCents).toBe(10_000);

    const responses = await Promise.all([
      debts,
      call(blair, 'GET', `/api/users/${alex.id}/debts`),
      call(blair, 'GET', `/api/users/${alex.id}/connections`),
      call(blair, 'GET', '/api/connections?scope=household'),
      call(blair, 'GET', '/api/transactions?scope=household'),
      call(blair, 'GET', '/api/simulation'),
    ]);
    for (const r of responses) {
      expect(r.statusCode).toBe(200);
      expectNoSecrets(r.body);
    }
    expect(responses[1]!.json()).toEqual({ totalOwedCents: 0, cosignedCents: 0, debts: [] });
    expect(responses[2]!.json()).toEqual([]);
    expect(responses[4]!.json()).toEqual([]);
    const derived = responses[5]!.json().derived;
    expect(derived.debts.map((d: { name: string }) => d.name)).toEqual(['Blair Car Loan']);
    expect(derived.users.map((u: { id: string }) => u.id)).toEqual([blair.id]);
  });

  it("refuses to show another member's unshared records, as if they did not exist", async () => {
    for (const url of [
      `/api/accounts/${alexCard}/transactions`,
      `/api/accounts/${alexChecking}/balance-history`,
      `/api/transactions/${alexTxns[0]}`,
    ]) {
      const res = await call(blair, 'GET', url);
      expect(res.statusCode, url).toBe(404);
      expectNoSecrets(res.body);
    }
  });
});

describe("other members' records can't be changed", () => {
  const writes = () =>
    [
      ['PATCH', `/api/accounts/${alexVisa}/manual-debt`, { balanceCents: 1 }],
      ['DELETE', `/api/accounts/${alexVisa}`, undefined],
      ['PUT', `/api/accounts/${alexVisa}/debt-terms`, { aprBps: 1, minimumPaymentCents: null, paymentDueDay: null }],
      ['PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: true }],
      ['PATCH', `/api/connections/${alexBank}/sharing`, { isShared: true }],
      ['PATCH', `/api/transactions/${alexTxns[0]}/sharing`, { isShared: true }],
      ['POST', `/api/connections/${alexBank}/sync`, {}],
      ['POST', `/api/connections/${alexBank}/reauth-complete`, {}],
      ['DELETE', `/api/connections/${alexBank}`, undefined],
    ] as const;

  it('answers 404 for unshared records, leaving them untouched', async () => {
    for (const [method, url, body] of writes()) {
      const res = await call(blair, method, url, body);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    const visa = await db.account.findUniqueOrThrow({ where: { id: alexVisa }, include: { manualDebtTerms: true } });
    expect(visa.currentBalanceCents).toBe(123_456);
    expect(visa.isShared).toBe(false);
    expect(visa.manualDebtTerms?.aprBps).toBe(2_400);
    expect(await db.connection.findUnique({ where: { id: alexBank } })).toMatchObject({ isShared: false });
    expect(await db.transaction.findUniqueOrThrow({ where: { id: alexTxns[0] } })).toMatchObject({ isShared: false });
    expect(plaidCalls).not.toHaveBeenCalled();
  });

  it('answers 403 for shared records: sharing lets others see an item, not change it', async () => {
    expect((await call(alex, 'PATCH', `/api/connections/${alexBank}/sharing`, { isShared: true })).statusCode).toBe(200);
    expect((await call(alex, 'PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: true })).statusCode).toBe(200);
    for (const [method, url, body] of writes()) {
      const res = await call(blair, method, url, body);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
    expect(await db.account.findUniqueOrThrow({ where: { id: alexVisa } })).toMatchObject({ currentBalanceCents: 123_456, isShared: true });
    expect(plaidCalls).not.toHaveBeenCalled();
  });

  it("won't let a member create records for, or act as, someone else", async () => {
    const debt = await call(blair, 'POST', `/api/users/${alex.id}/manual-debts`, { name: 'Sneaky', type: 'loan', balanceCents: 1 });
    expect(debt.statusCode).toBe(403);
    expect((await call(blair, 'POST', '/api/link/plaid/token', { userId: alex.id })).statusCode).toBe(403);
    expect((await call(blair, 'POST', '/api/link/plaid/exchange', { userId: alex.id, publicToken: 'p' })).statusCode).toBe(403);
    expect((await call(blair, 'PATCH', `/api/accounts/${blairLoan}/manual-debt`, { userId: alex.id, balanceCents: 1 })).statusCode).toBe(403);
    expect(await db.account.count({ where: { name: 'Sneaky' } })).toBe(0);
    expect(plaidCalls).not.toHaveBeenCalled();
  });
});

describe('per-item household sharing', () => {
  it('shows a shared debt to the household, in totals too, and hides it again once unshared', async () => {
    const shared = await call(alex, 'PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: true });
    expect(shared.json()).toEqual({ id: alexVisa, kind: 'account', userId: alex.id, isShared: true });

    const household = (await call(blair, 'GET', '/api/debts?scope=household')).json();
    expect(household.debts.map((d: { name: string }) => d.name).sort()).toEqual(['Alex Private Visa', 'Blair Car Loan']);
    expect(household.totalOwedCents).toBe(133_456);
    const visa = household.debts.find((d: { name: string }) => d.name === 'Alex Private Visa');
    expect(visa).toMatchObject({ userId: alex.id, ownerDisplayName: 'Alex', isShared: true });

    // Sharing one debt reveals nothing else of Alex's.
    const body = (await call(blair, 'GET', '/api/debts?scope=household')).body + (await call(blair, 'GET', '/api/connections')).body + (await call(blair, 'GET', '/api/transactions')).body;
    expectNoSecrets(body, ['Alex Private Visa']);
    expect((await call(blair, 'GET', `/api/users/${alex.id}/debts`)).json().debts.map((d: { name: string }) => d.name)).toEqual(['Alex Private Visa']);

    // The personal view stays personal.
    expect((await call(blair, 'GET', '/api/debts?scope=personal')).json().totalOwedCents).toBe(10_000);

    await call(alex, 'PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: false });
    const after = await call(blair, 'GET', '/api/debts?scope=household');
    expect(after.json().totalOwedCents).toBe(10_000);
    expectNoSecrets(after.body);
  });

  it('shares a whole bank with its accounts and transactions, or one account on its own', async () => {
    await db.connection.update({ where: { id: alexBank }, data: { lastSyncError: 'ALEX SYNC ERROR', status: 'error' } });
    await call(alex, 'PATCH', `/api/connections/${alexBank}/sharing`, { isShared: true });

    const conns = (await call(blair, 'GET', '/api/connections?scope=household')).json();
    const bank = conns.find((c: { id: string }) => c.id === alexBank);
    expect(bank).toMatchObject({ institutionName: 'Alex Bank', userId: alex.id, ownerDisplayName: 'Alex', isShared: true });
    expect(bank.accounts.map((a: { name: string }) => a.name).sort()).toEqual(['Alex Card', 'Alex Checking']);
    // Alex's debts added by hand are under another connection, still private.
    expect(conns.filter((c: { userId: string }) => c.userId === alex.id).map((c: { id: string }) => c.id)).toEqual([alexBank]);
    expect((await call(blair, 'GET', `/api/accounts/${alexCard}/transactions`)).json().map((t: { description: string }) => t.description)).toEqual([
      'ALEX SECRET PURCHASE',
    ]);
    expect((await call(blair, 'GET', `/api/accounts/${alexChecking}/balance-history`)).statusCode).toBe(200);
    expect((await call(blair, 'GET', '/api/transactions')).json()).toHaveLength(2);
    expect((await call(blair, 'GET', '/api/debts')).json().debts.map((d: { name: string }) => d.name)).toContain('Alex Card');

    expect(JSON.stringify(conns)).toContain('ALEX SYNC ERROR'); // the whole bank is shared

    // Sharing one account shows that account under its bank, without the bank's sync errors.
    await call(alex, 'PATCH', `/api/connections/${alexBank}/sharing`, { isShared: false });
    await call(alex, 'PATCH', `/api/accounts/${alexChecking}/sharing`, { isShared: true });
    const one = (await call(blair, 'GET', '/api/connections')).json().find((c: { id: string }) => c.id === alexBank);
    expect(one.accounts.map((a: { name: string }) => a.name)).toEqual(['Alex Checking']);
    expect(one).toMatchObject({ isShared: false, lastSyncError: null, statusReason: null });
    expect((await call(blair, 'GET', `/api/accounts/${alexCard}/transactions`)).statusCode).toBe(404);

    await call(alex, 'PATCH', `/api/accounts/${alexChecking}/sharing`, { isShared: false });
    const gone = await call(blair, 'GET', '/api/connections');
    expectNoSecrets(gone.body);
  });

  it('shares a single transaction without its account', async () => {
    const [, purchase] = alexTxns;
    await call(alex, 'PATCH', `/api/transactions/${purchase}/sharing`, { isShared: true });

    const list = (await call(blair, 'GET', '/api/transactions?scope=household')).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: purchase, description: 'ALEX SECRET PURCHASE', userId: alex.id, isShared: true, accountId: null, accountName: null });
    expect((await call(blair, 'GET', `/api/transactions/${purchase}`)).json()).toMatchObject({ id: purchase, accountName: null });
    expect((await call(blair, 'GET', `/api/transactions/${alexTxns[0]}`)).statusCode).toBe(404);
    expect((await call(blair, 'GET', `/api/accounts/${alexCard}/transactions`)).statusCode).toBe(404);
    expect((await call(blair, 'GET', '/api/transactions?scope=personal')).json()).toEqual([]);

    // The owner still sees the account it came from.
    expect((await call(alex, 'GET', `/api/transactions/${purchase}`)).json()).toMatchObject({ accountName: 'Alex Card' });
  });

  it('lets a member share a debt when adding it', async () => {
    const res = await call(alex, 'POST', `/api/users/${alex.id}/manual-debts`, { name: 'Joint Loan', type: 'loan', balanceCents: 5_000, isShared: true });
    expect(res.json()).toMatchObject({ name: 'Joint Loan', isShared: true, userId: alex.id });
    expect((await call(blair, 'GET', '/api/debts')).json().debts.map((d: { name: string }) => d.name)).toContain('Joint Loan');
  });

  it('shares debts added by hand one at a time, never through their "Added by hand" connection', async () => {
    const manual = await db.connection.findFirstOrThrow({ where: { userId: alex.id, provider: 'manual' } });
    const refused = await call(alex, 'PATCH', `/api/connections/${manual.id}/sharing`, { isShared: true });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatch(/one at a time/i);
    expect(await db.connection.findUniqueOrThrow({ where: { id: manual.id } })).toMatchObject({ isShared: false });
    expectNoSecrets((await call(blair, 'GET', '/api/debts')).body);

    // Sharing one debt leaves the next one added private, and each keeps its own switch.
    await call(alex, 'PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: true });
    await call(alex, 'POST', `/api/users/${alex.id}/manual-debts`, { name: 'Alex Later Loan', type: 'loan', balanceCents: 5_000 });
    const names = (await call(blair, 'GET', '/api/debts')).json().debts.map((d: { name: string }) => d.name);
    expect(names).toContain('Alex Private Visa');
    expect(names).not.toContain('Alex Later Loan');
    const own = (await call(alex, 'GET', '/api/debts?scope=personal')).json().debts;
    expect(own.every((d: { connectionShared: boolean }) => !d.connectionShared)).toBe(true);
  });

  it('turns an "Added by hand" connection shared before that rule into its debts shared one by one', async () => {
    const manual = await db.connection.findFirstOrThrow({ where: { userId: alex.id, provider: 'manual' } });
    await db.connection.update({ where: { id: manual.id }, data: { isShared: true } });
    await services.records.backfillOwnership();

    expect(await db.connection.findUniqueOrThrow({ where: { id: manual.id } })).toMatchObject({ isShared: false });
    expect(await db.account.findUniqueOrThrow({ where: { id: alexVisa } })).toMatchObject({ isShared: true });
    expect((await call(blair, 'GET', '/api/debts')).json().debts.map((d: { name: string }) => d.name)).toContain('Alex Private Visa');

    // Now the owner can make it private again from the debt's own switch.
    await call(alex, 'PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: false });
    expectNoSecrets((await call(blair, 'GET', '/api/debts')).body);
  });
});

describe('simulation', () => {
  it("simulates each member over their own records plus shared ones, and keeps runs to their owner", async () => {
    expect((await call(alex, 'GET', '/api/simulation')).json().derived.debts.map((d: { name: string }) => d.name).sort()).toEqual([
      'Alex Card',
      'Alex Private Visa',
    ]);

    await call(alex, 'PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: true });
    const blairView = (await call(blair, 'GET', '/api/simulation')).json();
    expect(blairView.derived.debts.map((d: { name: string }) => d.name).sort()).toEqual(['Alex Private Visa', 'Blair Car Loan']);
    expect(blairView.derived.users.map((u: { id: string }) => u.id).sort()).toEqual([alex.id, blair.id].sort());
    expect(JSON.stringify(blairView)).not.toContain('Alex Checking');

    // Each member's form is their own.
    const alexForm = (await call(alex, 'GET', '/api/simulation')).json().form;
    expect((await call(alex, 'PUT', '/api/simulation/form', alexForm)).statusCode).toBe(200);
    expect((await call(blair, 'GET', '/api/simulation')).json().saved).toBe(false);
    expect((await call(alex, 'GET', '/api/simulation')).json().saved).toBe(true);

    // APP_API_KEY's form covers everyone's records: a member without a form of their own starts blank, not from it.
    await call('apiKey', 'PUT', '/api/simulation/form', (await call('apiKey', 'GET', '/api/simulation')).json().form);
    expect(await db.simulationForm.count({ where: { id: 'household' } })).toBe(1);
    expect((await call(blair, 'GET', '/api/simulation')).json().saved).toBe(false);

    const run = await db.simulationRun.create({ data: { userId: alex.id, status: 'done', formJson: '{}', inputsJson: '{}', resultsJson: '{}' } });
    expect((await call(alex, 'GET', `/api/simulation/runs/${run.id}`)).statusCode).toBe(200);
    expect((await call(blair, 'GET', `/api/simulation/runs/${run.id}`)).statusCode).toBe(404);
    expect((await call(blair, 'GET', '/api/simulation/runs/latest')).statusCode).toBe(404);
    expect((await call(blair, 'GET', `/api/simulation/runs/${run.id}/paths/avalanche`)).statusCode).toBe(404);
    expect((await call(alex, 'GET', '/api/simulation/runs/latest')).json().runId).toBe(run.id);
    expect((await call('apiKey', 'GET', `/api/simulation/runs/${run.id}`)).statusCode).toBe(200);
  });

  /** Simulates as `who` over everything they may see now, and waits for the results. */
  async function simulate(who: { cookie: string }): Promise<string> {
    vi.setSystemTime(Date.now() + 60_000); // the clock is stopped, and the latest run is found by its time
    const { form } = (await call(who, 'GET', '/api/simulation')).json();
    for (const e of form.earners) Object.assign(e, { grossSalaryCents: 9_000_000, age: 60, retirementAge: 65 });
    Object.assign(form.taxes, { filingStatus: 'married_joint', state: 'OH' });
    Object.assign(form.spending, { essentialMonthlyCents: 200_000, discretionaryMonthlyCents: 50_000 });
    form.simulation.runs = 2;
    const res = await call(who, 'POST', '/api/simulation/runs', form);
    expect(res.statusCode, res.body).toBe(202);
    const { runId } = res.json();
    await vi.waitFor(async () => expect((await db.simulationRun.findUniqueOrThrow({ where: { id: runId } })).status).toBe('done'), { timeout: 10_000, interval: 25 });
    return runId;
  }

  /** Every way to read a saved run: by id, as the latest, and replayed (what the CSV download is made from). */
  const readRun = async (who: Who, runId: string) => ({
    byId: await call(who, 'GET', `/api/simulation/runs/${runId}`),
    latest: await call(who, 'GET', '/api/simulation/runs/latest'),
    expectedPath: await call(who, 'GET', `/api/simulation/runs/${runId}/paths/avalanche`),
    monteCarloPath: await call(who, 'GET', `/api/simulation/runs/${runId}/paths/avalanche?run=1`),
  });

  async function expectReadable(who: Who, runId: string, debt: string) {
    const { byId, latest, expectedPath, monteCarloPath } = await readRun(who, runId);
    for (const res of [byId, latest]) {
      expect(res.json()).toMatchObject({ runId, status: 'done', error: null, results: { sensitivity: { runs: 2 } } });
    }
    for (const res of [expectedPath, monteCarloPath]) {
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(debt);
    }
  }

  async function expectHidden(who: Who, runId: string) {
    const { byId, latest, expectedPath, monteCarloPath } = await readRun(who, runId);
    const error = expect.stringMatching(/no longer shared with you.*simulate again/i);
    for (const res of [byId, latest]) {
      expect(res.statusCode).toBe(200);
      // Exactly these fields: no scorecard, bands over time or sensitivity runs.
      expect(res.json()).toEqual({ runId, status: 'hidden', createdAt: expect.any(String), results: null, error });
    }
    for (const res of [expectedPath, monteCarloPath]) {
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error });
    }
    for (const res of [byId, latest, expectedPath, monteCarloPath]) expectNoSecrets(res.body);
  }

  it("hides another member's saved run once a debt in it is unshared, until it is simulated again", async () => {
    await call(alex, 'PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: true });
    const blairRun = await simulate(blair);
    await expectReadable(blair, blairRun, 'Alex Private Visa');
    const alexRun = await simulate(alex);

    await call(alex, 'PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: false });
    await expectHidden(blair, blairRun);
    // The owner's own runs, and APP_API_KEY, still see everything.
    await expectReadable(alex, alexRun, 'Alex Private Visa');
    expect((await call('apiKey', 'GET', `/api/simulation/runs/${blairRun}`)).json()).toMatchObject({ status: 'done' });
    expect((await call('apiKey', 'GET', `/api/simulation/runs/${blairRun}/paths/avalanche`)).body).toContain('Alex Private Visa');

    // A new run covers only what Blair may see now.
    const again = await simulate(blair);
    await expectReadable(blair, again, 'Blair Car Loan');
    expectNoSecrets(JSON.stringify(Object.values(await readRun(blair, again)).map((res) => res.body)));
    expect((await call(blair, 'GET', `/api/simulation/runs/${blairRun}`)).json()).toMatchObject({ status: 'hidden' });

    // Shared again, the old run is readable again.
    await call(alex, 'PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: true });
    expect((await call(blair, 'GET', `/api/simulation/runs/${blairRun}`)).json()).toMatchObject({ status: 'done' });
  });

  it('hides a saved run too when its debt was shared through its bank, or is deleted by its owner', async () => {
    const terms = { userId: alex.id, aprBps: 2_000, minimumPaymentCents: 2_500, paymentDueDay: null };
    expect((await call(alex, 'PUT', `/api/accounts/${alexCard}/debt-terms`, terms)).statusCode).toBe(200);
    await call(alex, 'PATCH', `/api/connections/${alexBank}/sharing`, { isShared: true });
    const throughBank = await simulate(blair);
    await expectReadable(blair, throughBank, 'Alex Card');
    await call(alex, 'PATCH', `/api/connections/${alexBank}/sharing`, { isShared: false });
    await expectHidden(blair, throughBank);

    await call(alex, 'PATCH', `/api/accounts/${alexVisa}/sharing`, { isShared: true });
    const deleted = await simulate(blair);
    expect((await call(alex, 'DELETE', `/api/accounts/${alexVisa}`)).statusCode).toBeLessThan(300);
    await expectHidden(blair, deleted);
  });

  it("keeps a member's saved run after they delete a debt of their own", async () => {
    const run = await simulate(blair);
    expect((await call(blair, 'DELETE', `/api/accounts/${blairLoan}`)).statusCode).toBeLessThan(300);
    await expectReadable(blair, run, 'Blair Car Loan');
  });
});

describe('APP_API_KEY (CLI, sync scripts, console.html)', () => {
  it('still reads and changes any user’s records when it names the owner', async () => {
    const debts = (await call('apiKey', 'GET', `/api/users/${alex.id}/debts`)).json();
    expect(debts.debts.map((d: { name: string }) => d.name).sort()).toEqual(['Alex Card', 'Alex Private Visa']);
    expect((await call('apiKey', 'GET', `/api/users/${alex.id}/connections`)).json()).toHaveLength(2);
    expect((await call('apiKey', 'GET', '/api/debts')).json().totalOwedCents).toBe(183_456);

    const update = await call('apiKey', 'PATCH', `/api/accounts/${alexVisa}/manual-debt`, { userId: alex.id, balanceCents: 100_000 });
    expect(update.statusCode).toBe(200);
    expect(update.json().balanceOwedCents).toBe(100_000);
    expect((await call('apiKey', 'GET', `/api/accounts/${alexCard}/transactions?userId=${alex.id}`)).json()).toHaveLength(1);
  });

  it('answers 404 when the named user does not own the record', async () => {
    expect((await call('apiKey', 'PATCH', `/api/accounts/${alexVisa}/manual-debt`, { userId: blair.id, balanceCents: 1 })).statusCode).toBe(404);
    expect((await call('apiKey', 'DELETE', `/api/accounts/${alexVisa}?userId=${blair.id}`)).statusCode).toBe(404);
    expect((await call('apiKey', 'GET', `/api/accounts/${alexCard}/transactions?userId=${blair.id}`)).statusCode).toBe(404);
    expect((await call('apiKey', 'POST', `/api/connections/${alexBank}/sync`, { userId: blair.id })).statusCode).toBe(404);
  });

  it('must name the user it creates records for', async () => {
    expect((await call('apiKey', 'POST', '/api/link/plaid/exchange', { publicToken: 'p' })).statusCode).toBe(400);
  });
});
