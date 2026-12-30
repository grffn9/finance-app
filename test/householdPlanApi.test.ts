import { createDb } from '../src/db.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import type { HouseholdPlanResponse, HouseholdPlanView } from '../src/domain/householdPlanTypes.js';
import { buildApp } from '../src/http/app.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import type { DataProvider } from '../src/providers/types.js';
import { SyncService } from '../src/services/syncService.js';

const db = createDb();
const apiKey = 'k'.repeat(32);
const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL, APP_API_KEY: apiKey, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') });
const silent = { info() {}, warn() {}, error() {} };
const TODAY = '2026-12-21';
const PERIOD = '2026-12-18';
const base = '/api/household-plan';

type Person = { id: string; cookie: string };
type Who = Person | 'apiKey';
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
let app: FastifyInstance;
let services: ReturnType<typeof createServices>;
let alex: Person;
let blair: Person;
let casey: Person;

const call = (who: Who, method: Method, url: string, payload?: unknown) =>
  app.inject({ method, url, headers: who === 'apiKey' ? { authorization: `Bearer ${apiKey}` } : { cookie: who.cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });

async function ok(who: Who, method: Method, path: string, payload?: unknown): Promise<HouseholdPlanView> {
  const res = await call(who, method, base + path, payload);
  expect([200, 201], `${method} ${path}: ${res.body}`).toContain(res.statusCode);
  return (res.json() as HouseholdPlanResponse).plan!;
}
const planOf = (who: Who) => ok(who, 'GET', '');
const status = async (who: Who, method: Method, path: string, payload?: unknown) => (await call(who, method, base + path, payload)).statusCode;

async function member(username: string, displayName: string): Promise<Person> {
  const user = await services.auth.createMember({ username, password: `${username}-Pass-123!`, displayName });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: `${username}-Pass-123!` } });
  expect(res.statusCode).toBe(200);
  return { id: user.id, cookie: String(res.headers['set-cookie']).split(';')[0]! };
}

async function wipe() {
  await db.user.deleteMany();
  await db.householdPlan.deleteMany();
  await db.planFund.deleteMany();
  await db.planBonus.deleteMany();
}

/** A bank for `owner` whose accounts are named after `label`, last read yesterday. */
async function bank(owner: Person, label: string, isShared: boolean, scale = 1) {
  const read = new Date('2026-12-20T12:00:00Z');
  const conn = await db.connection.create({ data: { userId: owner.id, provider: 'plaid', externalId: `item_${label}`, institutionName: `${label} Bank`, accessTokenCiphertext: 'x', isShared } });
  const account = (kind: string, data: object) =>
    db.account.create({ data: { connectionId: conn.id, userId: owner.id, externalId: kind, name: `${label} ${kind}`, type: 'depository', balanceAsOf: read, ...data } });
  const checking = await account('Checking', { subtype: 'checking', currentBalanceCents: 300_000 * scale });
  const card = await account('Card', {
    type: 'credit', subtype: 'credit card', currentBalanceCents: 90_000 * scale,
    balances: { create: [{ currentCents: 80_000 * scale, capturedAt: new Date('2026-12-01T12:00:00Z') }, { currentCents: 90_000 * scale, capturedAt: new Date('2026-12-22T12:00:00Z') }] },
  });
  const loan = await account('Loan', {
    type: 'loan', subtype: 'auto', currentBalanceCents: 500_000 * scale,
    manualDebtTerms: { create: { aprBps: 700, minimumPaymentCents: 20_000 * scale, paymentDueDay: 28, paymentMatch: `${label} auto` } },
  });
  await db.transaction.createMany({
    data: [
      { userId: owner.id, accountId: card.id, externalId: 'buy', amountCents: 4_000 * scale, date: '2026-12-19', description: `${label} purchase` },
      { userId: owner.id, accountId: checking.id, externalId: 'pay', amountCents: -100_000 * scale, date: '2026-11-19', description: `${label} paycheck` },
      { userId: owner.id, accountId: checking.id, externalId: 'old', amountCents: 1_000 * scale, date: '2026-09-01', description: `${label} old` },
    ],
  });
  await db.recurringSeries.create({
    data: { userId: owner.id, payee: `${label} Rent`, payeeKey: `${label} rent`.toLowerCase(), cadence: 'monthly', expectedAmountCents: 50_000 * scale, nextDueDate: '2026-12-29', isShared },
  });
  await db.categoryTarget.create({ data: { userId: owner.id, name: `${label} Food`, cadence: 'monthly', amountCents: 30_000 * scale, isShared } });
  return { connection: conn.id, checking: checking.id, card: card.id, loan: loan.id };
}

const income = { label: 'Salary', netCents: 200_000, payFrequency: 'BIWEEKLY', anchorPayday: PERIOD };
const taxFund = { name: 'Taxes', kind: 'tax', targetCents: 500_000, monthlyCents: 50_000 };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T15:00:00Z`));
  await wipe();
  services = createServices(env, silent, { db, providers: { plaid: null } as unknown as Providers });
  app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web') });
  alex = await member('alex', 'Alex');
  blair = await member('blair', 'Blair');
  casey = await member('casey', 'Casey');
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});
afterAll(async () => {
  await wipe();
  await db.$disconnect();
});

/** Alex starts the plan and Blair is let in. */
async function start() {
  await ok(alex, 'POST', '/join');
  await call(blair, 'POST', `${base}/join`);
  return ok(alex, 'POST', `/members/${blair.id}/approve`);
}

describe('membership', () => {
  it('starts with the first person, and others wait for an active member', async () => {
    expect((await call(alex, 'GET', base)).json()).toEqual({ membership: 'none', planExists: false, plan: null });
    expect(await ok(alex, 'POST', '/join')).toMatchObject({ startDate: TODAY, members: [{ userId: alex.id, displayName: 'Alex', status: 'active' }] });
    expect((await call(blair, 'GET', base)).json()).toEqual({ membership: 'none', planExists: true, plan: null });
    for (let i = 0; i < 2; i++) expect((await call(blair, 'POST', `${base}/join`)).json()).toEqual({ membership: 'pending', planExists: true, plan: null });
    // A pending member can't let themselves in.
    expect(await status(blair, 'POST', `/members/${blair.id}/approve`)).toBe(403);
    expect((await ok(alex, 'POST', `/members/${blair.id}/approve`)).members.map((m) => m.status)).toEqual(['active', 'active']);
    expect((await planOf(blair)).asOf).toBe(TODAY);
    expect(await status(alex, 'POST', `/members/${casey.id}/approve`)).toBe(404);
  });

  it('makes one active member when several people start it at once', async () => {
    const answers = await Promise.all([alex, blair, casey].map((p) => call(p, 'POST', `${base}/join`)));
    expect(answers.map((a) => a.json().membership).sort()).toEqual(['active', 'pending', 'pending']);
    expect(await db.householdPlan.count()).toBe(1);
  });

  it('makes one active member when two servers start it at once', async () => {
    const other = createServices(env, silent, { db, providers: { plaid: null } as unknown as Providers });
    const answers = await Promise.all([services.householdPlan.join(alex.id), other.householdPlan.join(blair.id)]);
    expect(answers.map((a) => a.membership).sort()).toEqual(['active', 'pending']);
  });

  it('lets people leave and refuse requests, but not remove each other', async () => {
    await start();
    await call(casey, 'POST', `${base}/join`);
    expect(await status(alex, 'DELETE', `/members/${blair.id}`)).toBe(403);
    expect(await status(casey, 'DELETE', `/members/${blair.id}`)).toBe(403);
    expect(await status(blair, 'DELETE', `/members/${casey.id}`)).toBe(204);
    expect(await status(blair, 'DELETE', `/members/${casey.id}`)).toBe(404);
    expect(await status(blair, 'DELETE', `/members/${blair.id}`)).toBe(204);
    expect(await status(blair, 'GET', '')).toBe(200);
    expect((await call(blair, 'GET', base)).json().plan).toBeNull();
  });

  it('starts over, without the old funds, once everybody has left', async () => {
    await ok(alex, 'POST', '/join');
    await ok(alex, 'POST', '/funds', { ...taxFund, name: 'Alex private fund' });
    await call(alex, 'DELETE', `${base}/members/${alex.id}`);
    expect((await call(blair, 'GET', base)).json().planExists).toBe(false);
    expect((await ok(blair, 'POST', '/join')).funds).toEqual([]);
  });

  it('follows the userId rule for the API key', async () => {
    await ok(alex, 'POST', '/join');
    expect(await status('apiKey', 'GET', '')).toBe(400);
    expect((await call('apiKey', 'GET', `${base}?userId=${alex.id}`)).json().membership).toBe('active');
    expect((await call('apiKey', 'GET', `${base}?userId=${blair.id}`)).json().plan).toBeNull();
    expect(await status('apiKey', 'POST', '/join', { userId: 'nobody' })).toBe(404);
    expect(await status(blair, 'GET', `?userId=${alex.id}`)).toBe(403);
  });
});

describe('privacy', () => {
  it('gives people outside the plan nothing but whether it exists', async () => {
    await bank(alex, 'AlexSecret', true);
    await ok(alex, 'POST', '/join');
    const withIncome = await ok(alex, 'POST', '/incomes', income);
    const fund = (await ok(alex, 'POST', '/funds', taxFund)).funds[0]!.id;
    const bonus = (await ok(alex, 'POST', '/bonuses', { label: 'Bonus', expectedNetCents: 100, expectedOn: '2027-02-15' })).bonuses[0]!.id;
    await call(blair, 'POST', `${base}/join`);
    const before = await planOf(alex);
    const requests: Array<[Method, string, unknown?]> = [
      ['PATCH', '', { cushionCents: 1 }],
      ['POST', `/members/${casey.id}/approve`],
      ['DELETE', `/members/${alex.id}`],
      ['POST', '/incomes', income],
      ['PATCH', `/incomes/${withIncome.incomes[0]!.id}`, { netCents: 1 }],
      ['DELETE', `/incomes/${withIncome.incomes[0]!.id}`],
      ['POST', '/funds', taxFund],
      ['PATCH', `/funds/${fund}`, { monthlyCents: 1 }],
      ['POST', `/funds/${fund}/entries`, { amountCents: 1 }],
      ['POST', '/bonuses', { label: 'B', expectedNetCents: 1, expectedOn: TODAY }],
      ['PATCH', `/bonuses/${bonus}`, { label: 'B' }],
      ['DELETE', `/bonuses/${bonus}`],
      ['PUT', '/payday-checks', { periodStart: PERIOD, itemKey: `fund:${fund}`, done: true }],
      ['POST', '/what-if', {}],
    ];
    for (const [who, membership] of [[blair, 'pending'], [casey, 'none']] as const) {
      expect((await call(who, 'GET', base)).json()).toEqual({ membership, planExists: true, plan: null });
      for (const [method, path, body] of requests) {
        const res = await call(who, method, base + path, body);
        expect(res.statusCode, `${membership} ${method} ${path}`).toBe(403);
        expect(res.body).not.toMatch(/AlexSecret|Salary|Taxes/);
      }
    }
    expect(await planOf(alex)).toEqual(before);
  });

  it('shows every member the same figures, and never counts or names what is not shared', async () => {
    await bank(alex, 'Shared', true);
    await start();
    await ok(alex, 'POST', '/incomes', income);
    const before = await planOf(alex);
    expect(before.safeToSpend.amountCents).toBeGreaterThan(0);

    const hidden = await bank(blair, 'BlairSecret', false, 100);
    // A shared purchase linked to a private debt still counts the same.
    await db.transaction.updateMany({ where: { externalId: 'buy', userId: alex.id }, data: { linkedDebtAccountId: hidden.loan } });
    const [seenByAlex, seenByBlair] = [await planOf(alex), await planOf(blair)];
    expect(seenByAlex).toEqual(before);
    expect(JSON.stringify(seenByAlex)).not.toContain('BlairSecret');
    expect(seenByBlair.yourUnsharedAccounts).toBe(3);
    expect(seenByBlair.warnings.map((w) => w.kind)).toContain('not-shared');
    const common = ({ yourUnsharedAccounts: _, warnings, ...plan }: HouseholdPlanView) => ({ ...plan, warnings: warnings.filter((w) => w.kind !== 'not-shared') });
    expect(common(seenByBlair)).toEqual(common(seenByAlex));

    // Not even its owner can ask what-if about it.
    expect(await status(blair, 'POST', '/what-if', { removeDebts: [{ accountId: hidden.loan, cashCostCents: 0 }] })).toBe(404);
  });

  it('says whether checking is shared, and counts as unshared only accounts the plan could use', async () => {
    const ids = await bank(blair, 'Blair', false);
    await start();
    const checkingShared = async () => [(await planOf(alex)).safeToSpend.checkingShared, (await planOf(blair)).safeToSpend.checkingShared];
    const foreign = await db.account.create({
      data: { connectionId: ids.connection, userId: blair.id, externalId: 'cad', name: 'Maple Checking', type: 'depository', subtype: 'checking', currency: 'CAD', currentBalanceCents: 5_000 },
    });
    // The Canadian account isn't one of them: sharing it would add nothing.
    expect((await planOf(blair)).yourUnsharedAccounts).toBe(3);
    // A private checking account doesn't show, not even to its owner's plan; one in another currency doesn't help.
    expect(await checkingShared()).toEqual([false, false]);
    await db.account.update({ where: { id: foreign.id }, data: { isShared: true } });
    expect(await checkingShared()).toEqual([false, false]);
    await db.account.update({ where: { id: ids.checking }, data: { isShared: true, currentBalanceCents: null } });
    expect(await checkingShared()).toEqual([true, true]);
    expect((await planOf(blair)).yourUnsharedAccounts).toBe(2);
  });

  it('counts only active members: not a pending one, nor one who left', async () => {
    await bank(alex, 'Alex', true);
    await bank(blair, 'Blair', true, 2);
    await ok(alex, 'POST', '/join');
    await ok(alex, 'POST', '/incomes', income);
    await call(blair, 'POST', `${base}/join`);
    const alone = await planOf(alex);
    expect(alone.debt.totalOwedCents).toBe(590_000);
    expect(JSON.stringify({ ...alone, members: [] })).not.toContain('Blair');

    await ok(alex, 'POST', `/members/${blair.id}/approve`);
    await ok(blair, 'POST', '/incomes', { ...income, label: 'Blair pay' });
    const together = await planOf(alex);
    expect(together.debt.totalOwedCents).toBe(3 * 590_000);
    expect(together.incomes).toHaveLength(2);

    await call(blair, 'DELETE', `${base}/members/${blair.id}`);
    expect(await planOf(alex)).toEqual({ ...alone, members: alone.members.slice(0, 1) });
  });
});

describe('the figures', () => {
  it('are read from shared records', async () => {
    const ids = await bank(alex, 'Alex', true);
    await ok(alex, 'POST', '/join');
    // The $40.00 on the card is from before today, so it isn't new spending until the plan starts earlier.
    const fresh = await ok(alex, 'POST', '/incomes', income);
    expect(fresh.safeToSpend).toMatchObject({ newCardPurchasesCents: 0, amountCents: 230_000 });
    const plan = await ok(alex, 'PATCH', '', { startDate: PERIOD });
    expect(plan.period).toEqual({ start: PERIOD, end: '2026-12-31', nextPayday: '2027-01-01' });
    expect(plan.payday.map((i) => [i.label, i.amountCents, i.dueDate])).toEqual([['Alex Loan', 20_000, '2026-12-28'], ['Alex Rent', 50_000, '2026-12-29']]);
    // $3,000 less the loan, the rent and this period's $40.00 on the card.
    expect(plan.safeToSpend).toMatchObject({ checkingCents: 300_000, newCardPurchasesCents: 4_000, amountCents: 226_000 });
    expect(plan.cards).toEqual([{ accountId: ids.card, name: 'Alex Card', ownerDisplayName: 'Alex', balanceCents: 90_000, startBalanceCents: 80_000, changeCents: 10_000, newPurchasesCents: 4_000 }]);
    expect(plan.monthly).toMatchObject({ debtMinimumsCents: 20_000, billsCents: 50_000, everydayTargetsCents: 30_000, actual: { months: 3, moneyInCents: 33_333 } });
    expect(plan.warnings.map((w) => w.kind)).toEqual(['card-rising', 'tax-fund-missing', 'missing-terms']);
  });

  it('use the first balance after the start date when there is none before it', async () => {
    const { card } = await bank(alex, 'Alex', true);
    await ok(alex, 'POST', '/join');
    await db.balanceSnapshot.deleteMany({ where: { accountId: card, currentCents: 80_000 } });
    expect((await planOf(alex)).cards[0]!.startBalanceCents).toBe(90_000);
    await db.balanceSnapshot.deleteMany({ where: { accountId: card } });
    expect((await planOf(alex)).cards[0]).toMatchObject({ startBalanceCents: null, changeCents: null });
  });

  it('leave cosigned debts out, and never treat an overdraft or an HSA as spendable', async () => {
    const ids = await bank(alex, 'Alex', true);
    await ok(alex, 'POST', '/join');
    await ok(alex, 'POST', '/incomes', income);
    await db.debtResponsibility.create({ data: { accountId: ids.loan, paidBy: 'Sam' } });
    await db.account.update({ where: { id: ids.checking }, data: { availableBalanceCents: 900_000 } });
    await db.account.create({ data: { connectionId: ids.connection, userId: alex.id, externalId: 'hsa', name: 'HSA', type: 'depository', subtype: 'hsa', currentBalanceCents: 700_000 } });
    const plan = await planOf(alex);
    expect(plan.debt).toMatchObject({ totalOwedCents: 90_000, cosignedCents: 500_000 });
    expect(plan.payday.some((i) => i.kind === 'debt')).toBe(false);
    expect(plan.safeToSpend.checkingCents).toBe(300_000);
  });

  it('say which shared balances are missing or from before the last sync, and settle ticks only against known ones', async () => {
    const ids = await bank(alex, 'Alex', true);
    await ok(alex, 'POST', '/join');
    await ok(alex, 'POST', '/incomes', income);
    const balanceWarnings = async () => (await planOf(alex)).warnings.filter((w) => w.kind === 'missing-balance' || w.kind === 'old-balance').map((w) => [w.kind, w.message]);
    const read = new Date('2026-12-20T12:00:00Z');
    await db.connection.update({ where: { id: ids.connection }, data: { lastSyncedAt: read } });
    expect(await balanceWarnings()).toEqual([]);

    await db.connection.update({ where: { id: ids.connection }, data: { lastSyncedAt: new Date('2026-12-21T12:00:00Z') } });
    await db.account.updateMany({ where: { id: { in: [ids.checking, ids.loan] } }, data: { balanceAsOf: new Date('2026-12-21T12:00:00Z') } });
    const extra = await db.account.create({
      data: { connectionId: ids.connection, userId: alex.id, externalId: 'new', name: 'New Checking', type: 'depository', subtype: 'checking' },
    });
    expect(await balanceWarnings()).toEqual([
      ['missing-balance', expect.stringContaining('New Checking')],
      ['old-balance', expect.stringContaining('Alex Card')],
    ]);
    expect((await planOf(alex)).safeToSpend.checkingCents).toBe(300_000);

    // Nothing to work from once no checking balance is known: no figure rather than one that starts at $0.
    await db.account.deleteMany({ where: { id: ids.checking } });
    expect((await planOf(alex)).safeToSpend).toMatchObject({ amountCents: null, checkingShared: true });
    // What is available is a figure too.
    await db.account.update({ where: { id: extra.id }, data: { availableBalanceCents: 70_000, balanceAsOf: read } });
    expect((await planOf(alex)).safeToSpend.checkingCents).toBe(70_000);
  });

  it('agree with the debts list on a debt due on the 31st in a short month', async () => {
    const ids = await bank(alex, 'Alex', true);
    await ok(alex, 'POST', '/join');
    await ok(alex, 'POST', '/incomes', income);
    await db.manualDebtTerms.update({ where: { accountId: ids.loan }, data: { paymentDueDay: 31 } });
    await db.transaction.createMany({
      data: ['2027-01-05', '2027-01-30'].map((date) => ({
        userId: alex.id, accountId: ids.checking, externalId: date, amountCents: 20_000, date, description: 'Alex auto', linkedDebtAccountId: ids.loan,
      })),
    });
    // Pay period February 26 to March 11: February's minimum is due, and both payments were January's.
    const now = new Date('2027-02-26T15:00:00Z');
    const listed = (await services.debts.listDebts(alex.id, now)).find((d) => d.accountId === ids.loan);
    expect(listed).toMatchObject({ nextPaymentDueDate: '2027-02-28', cycleStart: '2027-02-01', paidThisCycleCents: 0, paidThisCycle: false });
    const { plan } = await services.householdPlan.get(alex.id, now);
    expect(plan!.payday.find((i) => i.key === `debt:${ids.loan}`)).toMatchObject({ dueDate: '2027-02-28', amountCents: 20_000, done: false });
  });

  it('count a card purchase whose stored link names that card as spending, not as a payment on the card', async () => {
    const ids = await bank(alex, 'Alex', true);
    await ok(alex, 'POST', '/join');
    await ok(alex, 'POST', '/incomes', income);
    await db.manualDebtTerms.create({ data: { accountId: ids.card, minimumPaymentCents: 3_000 } });
    // The bill is paid on the card too: that doesn't make it a payment on the card.
    const rent = await db.recurringSeries.findFirstOrThrow({ where: { userId: alex.id } });
    const charge = { userId: alex.id, accountId: ids.card, amountCents: rent.expectedAmountCents, date: '2026-11-29', description: rent.payee, recurringSeriesId: rent.id };
    await db.transaction.create({ data: { ...charge, externalId: 'rent-on-card' } });
    const before = await ok(alex, 'PATCH', '', { startDate: PERIOD });
    expect(before.safeToSpend.newCardPurchasesCents).toBe(4_000);

    await db.transaction.updateMany({ where: { accountId: ids.card, amountCents: { gt: 0 } }, data: { linkedDebtAccountId: ids.card, debtLinkSource: 'rule' } });
    expect(await planOf(alex)).toEqual(before);
  });

  it('count a debt payment linked on both sides once', async () => {
    const ids = await bank(alex, 'Alex', true);
    await ok(alex, 'POST', '/join');
    await ok(alex, 'POST', '/incomes', income);
    const pay = (accountId: string, amountCents: number, date: string) =>
      db.transaction.create({ data: { userId: alex.id, accountId, externalId: `${accountId}${date}`, amountCents, date, description: 'Alex auto', linkedDebtAccountId: ids.loan } });
    const due = async () => (await planOf(alex)).payday.find((i) => i.key === `debt:${ids.loan}`);
    // $120 of the $200 minimum, out of checking and in on the loan.
    await pay(ids.checking, 12_000, '2026-12-18');
    await pay(ids.loan, -12_000, '2026-12-20');
    expect(await due()).toMatchObject({ amountCents: 8_000, done: false });
    // A second real payment of the same amount covers it.
    await pay(ids.checking, 12_000, '2026-12-21');
    expect(await due()).toMatchObject({ amountCents: 20_000, done: true });
  });

  it('answer what-if without saving anything', async () => {
    const ids = await bank(alex, 'Alex', true);
    await ok(alex, 'POST', '/join');
    const before = await ok(alex, 'POST', '/incomes', income);
    const res = await call(alex, 'POST', `${base}/what-if`, { removeDebts: [{ accountId: ids.loan, cashCostCents: 5_000 }], endIncomeIds: [before.incomes[0]!.id] });
    expect(res.json()).toMatchObject({ cashNeededCents: 5_000, before: { totalOwedCents: 590_000 }, after: { totalOwedCents: 90_000 } });
    expect(await status(alex, 'POST', '/what-if', { endIncomeIds: ['nope'] })).toBe(404);
    expect(await planOf(alex)).toEqual(before);
  });
});

describe('changing the plan', () => {
  it('lets only its owner change an income', async () => {
    await start();
    const { incomes } = await ok(alex, 'POST', '/incomes', income);
    const path = `/incomes/${incomes[0]!.id}`;
    expect(await status(blair, 'PATCH', path, { netCents: 1 })).toBe(403);
    expect(await status(blair, 'DELETE', path)).toBe(403);
    expect((await ok(alex, 'PATCH', path, { netCents: 5, endsOn: '2027-05-01' })).incomes[0]).toMatchObject({ netCents: 5, endsOn: '2027-05-01', label: 'Salary' });
    expect(await status(alex, 'DELETE', path)).toBe(204);
    expect(await status(alex, 'DELETE', path)).toBe(404);
  });

  it('checks settings, funds and bonuses', async () => {
    await start();
    expect(await ok(blair, 'PATCH', '', { cushionCents: 5_000, strategyId: 'snowball', startDate: '2026-12-01' })).toMatchObject({ cushionCents: 5_000, strategyId: 'snowball', startDate: '2026-12-01' });
    for (const bad of [{ startDate: '2026-12-22' }, { startDate: '2026-02-30' }, { cushionCents: 1.5 }, { cushionCents: -1 }, { strategyId: 'minimums-only' }]) expect(await status(alex, 'PATCH', '', bad)).toBe(400);

    const fund = `/funds/${(await ok(blair, 'POST', '/funds', taxFund)).funds[0]!.id}`;
    expect((await ok(alex, 'POST', `${fund}/entries`, { amountCents: 700, date: TODAY })).funds[0]!.savedCents).toBe(700);
    const takeOut = await Promise.all([1, 2].map(() => status(alex, 'POST', `${fund}/entries`, { amountCents: -500 })));
    expect(takeOut.sort()).toEqual([201, 400]);
    expect((await planOf(alex)).funds[0]!.savedCents).toBe(200);
    expect((await ok(alex, 'PATCH', fund, { isArchived: true })).funds).toEqual([]);
    expect(await status(alex, 'POST', `${fund}/entries`, { amountCents: 1 })).toBe(400);

    const allocations = [{ kind: 'tax', label: 'IRS', amountCents: 60_000 }];
    const bonus = { label: 'Bonus', expectedNetCents: 100_000, expectedOn: '2027-02-15', allocations };
    const { bonuses } = await ok(alex, 'POST', '/bonuses', bonus);
    expect(bonuses[0]).toMatchObject({ allocations, unallocatedCents: 40_000 });
    expect(await status(alex, 'POST', '/bonuses', { ...bonus, expectedNetCents: 59_999 })).toBe(400);
    expect(await status(alex, 'PATCH', `/bonuses/${bonuses[0]!.id}`, { expectedNetCents: 59_999 })).toBe(400);
    expect(await status(alex, 'DELETE', `/bonuses/${bonuses[0]!.id}`)).toBe(204);
  });
});

describe('the payday list', () => {
  const tick = (itemKey: string, done: boolean, periodStart = PERIOD) => ({ periodStart, itemKey, done });

  it('saves one tick and one fund entry however many people tick at once, and removes both', async () => {
    await bank(alex, 'Alex', true);
    await start();
    await ok(alex, 'POST', '/incomes', income);
    const before = await ok(alex, 'POST', '/funds', taxFund);
    const item = before.payday.find((i) => i.kind === 'fund')!;
    const other = createServices(env, silent, { db, providers: { plaid: null } as unknown as Providers });

    const answers = await Promise.all([alex, blair, alex, blair].map((p) => call(p, 'PUT', `${base}/payday-checks`, tick(item.key, true))));
    await Promise.all([services, other].map((s) => s.householdPlan.setCheck(alex.id, tick(item.key, true))));
    expect(answers.map((a) => a.statusCode)).toEqual([200, 200, 200, 200]);
    expect(await db.paydayCheck.count()).toBe(1);
    expect(await db.planFundEntry.findMany()).toEqual([expect.objectContaining({ amountCents: item.amountCents, date: TODAY })]);
    const ticked = await planOf(blair);
    expect(ticked.payday.find((i) => i.key === item.key)).toMatchObject({ done: true, paidByBank: false });
    // The money hasn't left checking as last read, so nothing more is safe to spend.
    expect(ticked.safeToSpend.amountCents).toBe(before.safeToSpend.amountCents);

    await Promise.all([alex, blair].map((p) => call(p, 'PUT', `${base}/payday-checks`, tick(item.key, false))));
    expect(await db.paydayCheck.count()).toBe(0);
    expect(await db.planFundEntry.count()).toBe(0);
    expect(await planOf(alex)).toEqual(before);
  });

  it('saves one tick when two servers tick at the same moment', async () => {
    await start();
    await ok(alex, 'POST', '/incomes', income);
    const key = (await ok(alex, 'POST', '/funds', taxFund)).payday[0]!.key;
    const other = createServices(env, silent, { db, providers: { plaid: null } as unknown as Providers });
    await Promise.all([services.householdPlan.setCheck(alex.id, tick(key, true)), other.householdPlan.setCheck(blair.id, tick(key, true))]);
    expect([await db.paydayCheck.count(), await db.planFundEntry.count()]).toEqual([1, 1]);
  });

  it("won't untick what the bank shows as paid, nor tick another period or an unknown item", async () => {
    const ids = await bank(alex, 'Alex', true);
    await ok(alex, 'POST', '/join');
    await ok(alex, 'POST', '/incomes', income);
    await db.transaction.create({ data: { userId: alex.id, accountId: ids.checking, externalId: 'loan', amountCents: 20_000, date: '2026-12-19', description: 'Alex auto', linkedDebtAccountId: ids.loan } });
    const key = `debt:${ids.loan}`;
    expect((await planOf(alex)).payday.find((i) => i.key === key)).toMatchObject({ done: true, paidByBank: true, doneBy: null });
    expect(await status(alex, 'PUT', '/payday-checks', tick(key, true))).toBe(200);
    expect(await status(alex, 'PUT', '/payday-checks', tick(key, false))).toBe(409);
    expect(await db.paydayCheck.count()).toBe(0);
    expect(await status(alex, 'PUT', '/payday-checks', tick('extra', true, '2026-12-04'))).toBe(409);
    expect(await status(alex, 'PUT', '/payday-checks', tick('bill:nope:2026-12-20', true))).toBe(404);
  });
});

describe('a tick followed by a sync', () => {
  const fund = { ...taxFund, monthlyCents: 100_000 };
  const at = (time: string) => new Date(`${TODAY}T${time}:00Z`);
  const cipher = new TokenCipher(env.TOKEN_ENCRYPTION_KEY);

  /** Alex's plan with a fund item ticked at 15:00. `sync` brings `cents` of checking, which the bank says it read at `readAt`. */
  async function ticked() {
    const { connection } = await bank(alex, 'Alex', true);
    const { externalId } = await db.connection.findUniqueOrThrow({ where: { id: connection } });
    await db.connection.update({ where: { id: connection }, data: { accessTokenCiphertext: cipher.encrypt('tok', connectionAad('plaid', externalId)) } });
    await ok(alex, 'POST', '/join');
    await ok(alex, 'POST', '/incomes', income);
    const item = (await ok(alex, 'POST', '/funds', fund)).payday.find((i) => i.kind === 'fund')!;
    const before = (await planOf(alex)).safeToSpend.amountCents!;
    await ok(alex, 'PUT', '/payday-checks', { periodStart: PERIOD, itemKey: item.key, done: true });
    // Shared savings hold the fund's money, so that only the tick itself is left to come off.
    const accounts = (cents: number | null) =>
      [
        ['Checking', 'depository', 'checking', cents],
        ['Card', 'credit', 'credit card', 90_000],
        ['Loan', 'loan', 'auto', 500_000],
        ['Savings', 'depository', 'savings', 1_000_000],
      ] as const;
    const sync = async (now: Date, cents: number | null, readAt: Date | null) => {
      vi.setSystemTime(now);
      const provider: DataProvider = {
        name: 'plaid',
        balancesReadAt: async () => readAt,
        fetchAccounts: async () =>
          accounts(cents).map(([externalId, type, subtype, currentBalanceCents]) => ({
            externalId, name: externalId, officialName: null, mask: null, type, subtype, currency: 'USD', isClosed: false,
            currentBalanceCents, availableBalanceCents: null, creditLimitCents: null, apyBps: null, supportsTransactions: true,
          })),
        syncTransactions: async () => ({ upserted: [], removedExternalIds: [], nextCursor: 'c1' }),
        fetchDebtProfiles: async () => [],
        revoke: async () => {},
      };
      const outcome = await new SyncService(db, { get: () => provider } as unknown as Providers, cipher, silent).syncConnection(connection);
      expect(outcome).toMatchObject({ ok: true });
      return (await planOf(alex)).safeToSpend.amountCents;
    };
    return { before, amountCents: item.amountCents, sync };
  }

  it("isn't settled by an unchanged balance the bank read before it", async () => {
    const { before, amountCents, sync } = await ticked();
    expect(amountCents).toBeGreaterThan(0);

    expect(await sync(at('16:00'), 300_000, at('08:00'))).toBe(before);
    // Nor by one that changed, if it was still read before the tick.
    expect(await sync(at('17:00'), 299_000, at('14:59'))).toBe(before - 1_000);
    // The bank shows the money gone: it comes off once, not twice.
    expect(await sync(at('18:00'), 300_000 - amountCents, at('17:30'))).toBe(before);
  });

  it('is settled by an unchanged balance the bank read after it', async () => {
    const { before, amountCents, sync } = await ticked();

    expect(await sync(at('16:00'), 300_000, at('15:30'))).toBe(before + amountCents);
    // It stays settled when the next sync can't tell the balance's age, or brings none.
    expect(await sync(at('17:00'), 300_000, null)).toBe(before + amountCents);
    expect(await sync(at('18:00'), null, at('17:30'))).toBe(before + amountCents);
  });

  it("is settled a day later when the bank can't say when it read the balance", async () => {
    const { before, amountCents, sync } = await ticked();

    expect(await sync(at('16:00'), 300_000, null)).toBe(before);
    expect(await sync(new Date('2026-12-22T14:59:00Z'), 300_000, null)).toBeLessThan(before + amountCents);
    expect(await sync(new Date('2026-12-22T15:01:00Z'), 300_000, null)).toBe(before + amountCents);
  });
});
