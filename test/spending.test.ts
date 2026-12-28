import { createDb } from '../src/db.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import type { Db } from '../src/db.js';
import { API_KEY_VIEWER, isCategoryTargetVisible, userViewer, type Viewer, visibleCategoryTargets } from '../src/domain/ownership.js';
import { buildApp } from '../src/http/app.js';
import type { Providers } from '../src/providers/registry.js';
import { canIBuy, isIsoCalendarDay, periodBounds } from '../src/domain/spending.js';
import { SpendingService } from '../src/services/spendingService.js';
import { estimateMonthlyAfterTaxCents } from '../src/simulation/tax.js';

const db = createDb();
const apiKey = 'k'.repeat(32);
const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: apiKey,
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});
const silent = { info() {}, warn() {}, error() {} };

let app: FastifyInstance;
let services: ReturnType<typeof createServices>;
let alex: { id: string; cookie: string };
let blair: { id: string; cookie: string };

type Who = { cookie: string } | 'apiKey';
const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: who === 'apiKey' ? { authorization: `Bearer ${apiKey}` } : { cookie: who.cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
const status = async (...args: Parameters<typeof call>) => (await call(...args)).statusCode;
/** Creates a target and returns it (the request must succeed). */
async function newTarget(who: Who, name: string, cadence: 'weekly' | 'monthly', amountCents: number, extra: object = {}) {
  const res = await call(who, 'POST', '/api/category-targets', { name, cadence, amountCents, ...extra });
  expect(res.statusCode).toBe(201);
  return res.json();
}
const buy = (who: Who, body: object) => call(who, 'POST', '/api/transactions', body);
const summaryRes = (who: Who, scope = 'personal', asOf = '2026-12-17') => call(who, 'GET', `/api/spending/summary?scope=${scope}&asOf=${asOf}`);
const summary = async (who: Who, scope = 'personal', asOf = '2026-12-17') => (await summaryRes(who, scope, asOf)).json();
const targetAction = (who: Who, id: string, action: 'archive' | 'unarchive') => call(who, 'POST', `/api/category-targets/${id}/${action}`, {});
const card = <T extends { id: string }>(s: { targets: T[] }, id: string) => s.targets.find((t) => t.id === id);
/** An unlinked purchase as a bank sync writes it, matched to a target by category name. */
const synced = (userId: string, externalId: string, amountCents: number, date: string, description: string, category: string, isShared = false) =>
  db.transaction.create({ data: { userId, externalId, amountCents, date, description, category, isShared } });

async function member(username: string, displayName: string) {
  const user = await services.auth.createMember({ username, password: `${username}-Pass-123!`, displayName });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: `${username}-Pass-123!` } });
  expect(res.statusCode).toBe(200);
  return { id: user.id, cookie: String(res.headers['set-cookie']).split(';')[0]! };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0)); // Thu 2026-12-17 local
  await db.user.deleteMany();
  services = createServices(env, silent, { providers: {} as Providers, db });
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

const check = (who: Who, categoryId: string, amountCents: string, scope = 'personal') =>
  call(who, 'GET', `/api/spending/can-i-buy?categoryId=${categoryId}&amountCents=${amountCents}&scope=${scope}`);

async function cashAccount(userId: string, balanceCents: number | null, isShared = false, extra: { subtype?: string | null; availableBalanceCents?: number; isClosed?: boolean } = {}) {
  const connection = await db.connection.create({
    data: { userId, provider: 'plaid', externalId: `bank:${crypto.randomUUID()}`, institutionName: 'Test bank' },
  });
  return db.account.create({
    data: { connectionId: connection.id, userId, externalId: 'checking', name: 'Checking', type: 'depository',
      subtype: 'checking', currentBalanceCents: balanceCents, isShared, ...extra },
  });
}

describe('Can I buy this?', () => {
  it('uses the current weekly target and cash after the owner’s reserve', async () => {
    const target = await newTarget(alex, 'Groceries', 'weekly', 10_000);
    await buy(alex, { description: 'Shop', amountCents: 7_000, categoryTargetId: target.id, date: '2026-12-17' });
    await cashAccount(alex.id, 20_000);
    expect((await call(alex, 'PATCH', '/api/profile', { minimumCashBufferCents: 5_000 })).statusCode).toBe(200);
    expect((await check(alex, target.id, '2000')).json()).toMatchObject({
      verdict: 'yes', canAfford: true, remainingTargetCents: 3_000, remainingTargetAfterCents: 1_000,
      cashBalanceCents: 20_000, minimumCashBufferCents: 5_000, availableCashCents: 15_000, cashBufferAfterCents: 13_000,
      cadence: 'weekly', periodStart: '2026-12-13', periodEnd: '2026-12-19',
    });
    expect((await check(alex, target.id, '5000')).json()).toMatchObject({ verdict: 'over-target', canAfford: false, remainingTargetAfterCents: -2_000 });
    // Checking and savings added by hand are cash; investments are not.
    for (const [kind, balanceCents] of [['checking', 700], ['savings', 300], ['investment', 9_000]] as const) {
      expect((await call(alex, 'POST', '/api/profile/accounts', { name: kind, kind, balanceCents })).statusCode).toBe(201);
    }
    expect((await check(alex, target.id, '2000')).json()).toMatchObject({ cashBalanceCents: 21_000 });
    expect(canIBuy(3_000, 5_000, 2_000)).toEqual({ verdict: 'over-buffer', canAfford: false, remainingTargetAfterCents: 2_000, cashBufferAfterCents: -1_000 });
  });

  it('checks against the week holding asOf, and the server’s today without it', async () => {
    const target = await newTarget(alex, 'Groceries', 'weekly', 10_000);
    await cashAccount(alex.id, 20_000);
    await buy(alex, { description: 'Shop', amountCents: 7_000, categoryTargetId: target.id, date: '2026-12-19' });
    vi.setSystemTime(new Date(2026, 11, 20, 2, 0, 0)); // Sunday on the server, still Saturday on the phone
    const url = `/api/spending/can-i-buy?categoryId=${target.id}&amountCents=5000&scope=personal`;
    expect((await call(alex, 'GET', `${url}&asOf=2026-12-19`)).json()).toMatchObject({
      verdict: 'over-target', remainingTargetCents: 3_000, periodStart: '2026-12-13', periodEnd: '2026-12-19',
    });
    expect((await call(alex, 'GET', url)).json()).toMatchObject({
      verdict: 'yes', remainingTargetCents: 10_000, periodStart: '2026-12-20', periodEnd: '2026-12-26',
    });
  });

  it('ignores another member’s private accounts and targets, and includes shared cash in either scope', async () => {
    const own = await newTarget(alex, 'Groceries', 'monthly', 10_000);
    const privateTarget = await newTarget(blair, 'Private', 'monthly', 10_000);
    const sharedTarget = await newTarget(blair, 'Shared', 'monthly', 10_000, { isShared: true });
    await cashAccount(alex.id, 1_000);
    await cashAccount(blair.id, 100_000);
    await cashAccount(blair.id, 2_000, true);
    expect((await check(alex, own.id, '2000', 'household')).json()).toMatchObject({
      verdict: 'yes', cashBalanceCents: 3_000, cashBufferAfterCents: 1_000,
    });
    expect((await check(alex, own.id, '2000')).json()).toMatchObject({
      verdict: 'yes', cashBalanceCents: 3_000, cashBufferAfterCents: 1_000,
    });
    expect((await check(alex, own.id, '4000')).json()).toMatchObject({
      verdict: 'over-buffer', canAfford: false, cashBufferAfterCents: -1_000,
    });
    expect((await check(alex, sharedTarget.id, '2000', 'household')).statusCode).toBe(200);
    expect((await check(alex, sharedTarget.id, '2000')).statusCode).toBe(404);
    expect((await check(alex, privateTarget.id, '2000', 'household')).statusCode).toBe(404);
  });

  it('marks another member’s category incomplete, the same whether or not private purchases count against it', async () => {
    const target = await newTarget(blair, 'Hobbies', 'monthly', 40_000, { isShared: true });
    await cashAccount(alex.id, 100_000);
    const answer = async (amount = '5000') => {
      const res = await check(alex, target.id, amount, 'household');
      expect(res.statusCode).toBe(200);
      return res.json();
    };
    const untouched = await answer();
    expect(untouched).toMatchObject({
      verdict: 'incomplete', canAfford: false, remainingTargetCents: null, remainingTargetAfterCents: null,
      cashBalanceCents: 100_000, cashBufferAfterCents: 95_000,
    });

    // Private spending changes nothing in the answer, and neither does sharing it.
    const purchase = (await buy(blair, { description: 'Secret', amountCents: 39_000, categoryTargetId: target.id, date: '2026-12-17' })).json();
    expect(await answer()).toEqual(untouched);
    expect(await status(blair, 'PATCH', `/api/transactions/${purchase.id}/sharing`, { isShared: true })).toBe(200);
    expect(await answer()).toEqual(untouched);
    // Nor does an amount over the whole target or over the cash get another verdict.
    expect(await answer('200000')).toMatchObject({ verdict: 'incomplete', canAfford: false, remainingTargetAfterCents: null });

    // APP_API_KEY asking for Alex gets Alex's answer; the category's owner still gets the full one.
    const url = `/api/spending/can-i-buy?categoryId=${target.id}&amountCents=5000&scope=household`;
    expect((await call('apiKey', 'GET', `${url}&userId=${alex.id}`)).json()).toEqual(untouched);
    expect((await check(blair, target.id, '5000', 'household')).json()).toMatchObject({
      verdict: 'over-target', canAfford: false, remainingTargetCents: 1_000, remainingTargetAfterCents: -4_000,
    });
  });

  it('leaves HSA and EBT accounts out of cash, own or shared, and counts every other deposit account', async () => {
    const target = await newTarget(alex, 'Groceries', 'monthly', 1_000_000);
    await cashAccount(alex.id, 10_000);
    await cashAccount(alex.id, 300_000, false, { subtype: 'hsa' });
    await cashAccount(alex.id, 40_000, false, { subtype: 'EBT', availableBalanceCents: 40_000 });
    await cashAccount(blair.id, 50_000, true, { subtype: 'hsa' });
    expect((await check(alex, target.id, '10000')).json()).toMatchObject({ verdict: 'yes', cashBalanceCents: 10_000, cashBufferAfterCents: 0 });
    expect((await check(alex, target.id, '10001')).json()).toMatchObject({ verdict: 'over-buffer', canAfford: false, cashBufferAfterCents: -1 });

    for (const subtype of ['savings', 'money market', 'cd', 'prepaid', null]) await cashAccount(alex.id, 100, false, { subtype });
    expect((await check(alex, target.id, '100')).json()).toMatchObject({ cashBalanceCents: 10_500 });
  });

  it('counts each account at the lower of its current and available balance', async () => {
    const target = await newTarget(alex, 'Groceries', 'monthly', 1_000_000);
    const cash = async () => (await check(alex, target.id, '100')).json().cashBalanceCents;
    // Current, available, and what counts of them.
    for (const [current, available, counted] of [
      [50_000, 8_000, 8_000], // charges pending
      [50_000, 70_000, 50_000], // the bank adds an overdraft
      [50_000, null, 50_000],
      [null, 6_000, 6_000],
      [null, null, 0],
      [-2_000, 30_000, -2_000], // overdrawn, with overdraft left
      [1_000, -3_000, -3_000], // pending charges overdraw it
      [-2_000, null, -2_000],
    ] as const) {
      const { id } = await cashAccount(alex.id, current, false, available === null ? {} : { availableBalanceCents: available });
      expect(await cash(), `${current} / ${available}`).toBe(counted);
      await db.account.delete({ where: { id } });
    }

    // Taken account by account, not on the totals, and the same for shared accounts. Private and closed ones stay out.
    await cashAccount(alex.id, 50_000, false, { availableBalanceCents: 8_000 });
    await cashAccount(alex.id, 10_000, false, { availableBalanceCents: 90_000 });
    await cashAccount(blair.id, 5_000, true, { availableBalanceCents: 2_000 });
    await cashAccount(blair.id, 5_000, false, { availableBalanceCents: 4_000 });
    await cashAccount(alex.id, 5_000, false, { availableBalanceCents: 4_000, isClosed: true });
    expect(await cash()).toBe(20_000);
    expect((await check(alex, target.id, '20001')).json()).toMatchObject({ verdict: 'over-buffer', cashBufferAfterCents: -1 });
  });

  it('rejects invalid input and requires authentication', async () => {
    const target = await newTarget(alex, 'Groceries', 'weekly', 10_000);
    for (const amount of ['0', '-1', '1.5', 'abc', '2147483648', '']) {
      expect((await check(alex, target.id, amount)).statusCode, amount).toBe(400);
    }
    expect((await call(alex, 'GET', '/api/spending/can-i-buy?amountCents=100')).statusCode).toBe(400);
    expect((await check(alex, target.id, '100', 'bad')).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/spending/can-i-buy?categoryId=${target.id}&amountCents=100` })).statusCode).toBe(401);
  });
});

/**
 * A SpendingService on the test database, except that right after the `afterReads`-th category
 * target read (`reads`: which methods count), `race` runs: another request's change landing between
 * this request's reads and its write.
 */
function racing(afterReads: number, race: () => Promise<unknown>, reads = ['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow']) {
  let seen = 0;
  const targets = new Proxy(db.categoryTarget, {
    get(delegate, prop) {
      const value = Reflect.get(delegate, prop) as unknown;
      if (typeof value !== 'function') return value;
      if (!reads.includes(String(prop))) return value.bind(delegate);
      return async (...args: unknown[]) => {
        const out = await value.apply(delegate, args);
        if (++seen === afterReads) await race();
        return out;
      };
    },
  });
  const raced = new Proxy(db, { get: (client, prop) => (prop === 'categoryTarget' ? targets : Reflect.get(client, prop)) }) as Db;
  return { spending: new SpendingService(raced, services.debts), raced: () => seen >= afterReads };
}

describe('Category targets CRUD & period summaries', () => {
  it('creates, edits, archives, and unarchives weekly and monthly targets and computes live period totals', async () => {
    const groceries = await newTarget(alex, 'Groceries', 'weekly', 15_000);
    expect(groceries).toMatchObject({ name: 'Groceries', cadence: 'weekly', amountCents: 15_000, monthlyEquivalentCents: 65_000, isArchived: false, isShared: false, userId: alex.id });
    const dining = await newTarget(alex, 'Dining Out', 'monthly', 20_000);

    // Duplicate active name (case-insensitive) is rejected
    expect(await status(alex, 'POST', '/api/category-targets', { name: 'groceries', cadence: 'monthly', amountCents: 10_000 })).toBe(409);

    // A purchase today ($40), one 8 days ago ($25, last week), one earlier this month for Dining Out ($50),
    // and one last month that doesn't count toward December.
    for (const [description, amountCents, target, date] of [
      ['Market run', 4_000, groceries, '2026-12-17'],
      ['Old market run', 2_500, groceries, '2026-12-09'],
      ['Pizza night', 5_000, dining, '2026-12-02'],
      ['November dinner', 9_000, dining, '2026-11-28'],
    ] as const) {
      expect((await buy(alex, { description, amountCents, categoryTargetId: target.id, date })).statusCode).toBe(201);
    }

    const summary1 = await summary(alex);
    expect(summary1).toMatchObject({ weekStart: '2026-12-13', weekEnd: '2026-12-19', monthStart: '2026-12-01', monthEnd: '2026-12-31' });
    expect(card(summary1, groceries.id)).toMatchObject({ spentCents: 4_000, remainingCents: 11_000, overCents: 0 });
    expect(card(summary1, dining.id)).toMatchObject({ spentCents: 5_000, remainingCents: 15_000, overCents: 0 });

    // Overspend Groceries ($130 more => $170 total vs $150 target => $20 over)
    await buy(alex, { description: 'Big stock-up', amountCents: 13_000, categoryTargetId: groceries.id, date: '2026-12-17' });
    const summary2 = await summary(alex);
    expect(card(summary2, groceries.id)).toMatchObject({ spentCents: 17_000, remainingCents: 0, overCents: 2_000 });
    expect(summary2.totals).toMatchObject({
      weeklySpentCents: 17_000, weeklyRemainingCents: 0, weeklyOverCents: 2_000,
      monthlySpentCents: 5_000, monthlyRemainingCents: 15_000, monthlyOverCents: 0,
    });

    // Edit Groceries target to $250 => remaining becomes $80, over becomes $0
    expect(await status(alex, 'PATCH', `/api/category-targets/${groceries.id}`, { amountCents: 25_000 })).toBe(200);
    expect(card(await summary(alex), groceries.id)).toMatchObject({ amountCents: 25_000, spentCents: 17_000, remainingCents: 8_000, overCents: 0 });

    // Archive Dining Out => leaves active list, stays in archivedTargets, transactions remain intact
    const archived = await targetAction(alex, dining.id, 'archive');
    expect(archived.statusCode).toBe(200);
    expect(archived.json().isArchived).toBe(true);
    const summary4 = await summary(alex);
    expect(summary4.targets.map((t: { name: string }) => t.name)).toEqual(['Groceries']);
    expect(summary4.archivedTargets.map((t: { name: string }) => t.name)).toEqual(['Dining Out']);
    const txns = (await call(alex, 'GET', '/api/transactions?scope=personal')).json();
    expect(txns.map((t: { description: string }) => t.description)).toContain('Pizza night');

    // Recreating Dining Out while archived is allowed; unarchiving old one conflicts
    await newTarget(alex, 'Dining Out', 'monthly', 15_000);
    expect((await targetAction(alex, dining.id, 'unarchive')).statusCode).toBe(409);
  });

  it('derives remaining debt-paydown capacity from profile income, debt minimums, and active targets', async () => {
    await call(alex, 'PUT', '/api/profile', { incomeCents: 600_000, payFrequency: 'MONTHLY', taxState: 'TX', completeSetup: true });
    await call(alex, 'POST', `/api/users/${alex.id}/manual-debts`, {
      name: 'Card', type: 'credit', subtype: 'credit card', balanceCents: 100_000, minimumPaymentCents: 15_000, aprBps: 2000,
    });
    const dining = await newTarget(alex, 'Dining Out', 'monthly', 20_000);
    await newTarget(alex, 'Groceries', 'weekly', 10_000); // monthly equivalent = Math.round(10000 * 52 / 12) = 43333

    const expectedTakeHome = estimateMonthlyAfterTaxCents(600_000, 0, '2026-12-17').monthlyNetCents;
    expect((await summary(alex)).capacity).toMatchObject({
      userId: alex.id,
      monthlyGrossIncomeCents: 600_000,
      estimatedMonthlyTakeHomeCents: expectedTakeHome,
      minimumDebtPaymentsCents: 15_000,
      activeTargetsMonthlyCents: 20_000 + 43_333,
      remainingDebtPaydownCapacityCents: expectedTakeHome - 15_000 - (20_000 + 43_333),
      overCommittedCents: 0,
    });

    // Archiving Dining Out restores $200 to debt-paydown capacity
    await targetAction(alex, dining.id, 'archive');
    expect((await summary(alex)).capacity.remainingDebtPaydownCapacityCents).toBe(expectedTakeHome - 15_000 - 43_333);
  });

  it('counts a card by the name it shows when the target is renamed during the summary', async () => {
    const dining = await newTarget(alex, 'Dining', 'monthly', 10_000);
    // Unlinked purchases, matched to a target by category name: one under each name.
    for (const [category, amountCents] of [['Dining', 4_000], ['Food', 2_500]] as const) {
      expect((await buy(alex, { description: category, amountCents, category, date: '2026-12-10' })).statusCode).toBe(201);
    }

    // "Dining" becomes "Food" right after the summary's first target read returns.
    const rename = () => db.categoryTarget.update({ where: { id: dining.id }, data: { name: 'Food', activeNameKey: 'food' } });
    const { spending, raced } = racing(1, rename, ['findMany']);
    const result = await spending.getSummary(userViewer(alex.id), { scope: 'personal', asOf: '2026-12-17' });
    expect(raced()).toBe(true);
    // One consistent version: the card read as "Dining" counts the Dining purchase.
    expect(result.targets).toHaveLength(1);
    expect(result.targets[0]).toMatchObject({ id: dining.id, name: 'Dining', spentCents: 4_000, remainingCents: 6_000 });
    expect(result.totals.monthlySpentCents).toBe(4_000);

    // The next summary sees the rename and counts the Food purchase instead.
    expect((await summary(alex)).targets[0]).toMatchObject({ id: dining.id, name: 'Food', spentCents: 2_500 });
  });

  // The target cards and the capacity deduction come from one snapshot.
  it('deducts the same target amounts it displays when a target changes during the summary', async () => {
    await call(alex, 'PUT', '/api/profile', { incomeCents: 600_000, payFrequency: 'MONTHLY', taxState: 'TX', completeSetup: true });
    const dining = await newTarget(alex, 'Dining Out', 'monthly', 10_000);

    // The amount doubles right after the summary's first target read returns.
    const double = () => db.categoryTarget.update({ where: { id: dining.id }, data: { amountCents: 20_000 } });
    const { spending, raced } = racing(1, double, ['findMany']);
    const result = await spending.getSummary(userViewer(alex.id), { scope: 'personal', asOf: '2026-12-17' });
    expect(raced()).toBe(true);
    const shown = card(result, dining.id)!;
    expect(result.capacity.activeTargetsMonthlyCents).toBe(shown.monthlyEquivalentCents);
    expect(result.totals.monthlyTargetCents).toBe(shown.amountCents);
    expect(result.capacity.remainingDebtPaydownCapacityCents).toBe(result.capacity.estimatedMonthlyTakeHomeCents! - shown.monthlyEquivalentCents);
  });
});

describe('Privacy & household sharing for category targets and manual purchases', () => {
  it('keeps targets and purchases private by default and reveals shared targets only in household scope', async () => {
    const target = await newTarget(alex, 'Alex Hobby Fund', 'monthly', 15_000);
    const txnRes = await buy(alex, { description: 'Alex Secret Purchase', amountCents: 4_200, categoryTargetId: target.id, date: '2026-12-17' });
    expect(txnRes.statusCode).toBe(201);
    const txn = txnRes.json();

    // Blair cannot see or touch Alex's unshared target or purchase
    expect((await call(blair, 'GET', '/api/category-targets?scope=household')).json()).toEqual([]);
    expect(await status(blair, 'GET', `/api/category-targets/${target.id}`)).toBe(404);
    expect(await status(blair, 'PATCH', `/api/category-targets/${target.id}`, { amountCents: 1 })).toBe(404);
    expect(await status(blair, 'PATCH', `/api/category-targets/${target.id}/sharing`, { isShared: true })).toBe(404);
    expect((await targetAction(blair, target.id, 'archive')).statusCode).toBe(404);

    const blairSummary = await summaryRes(blair, 'household');
    expect(blairSummary.statusCode).toBe(200);
    expect(blairSummary.body).not.toContain('Alex Hobby Fund');
    expect(blairSummary.body).not.toContain('Alex Secret Purchase');

    // Blair cannot create targets or transactions for Alex
    expect(await status(blair, 'POST', '/api/category-targets', { userId: alex.id, name: 'Sneaky', cadence: 'monthly', amountCents: 100 })).toBe(403);
    expect(await status(blair, 'POST', '/api/transactions', { userId: alex.id, description: 'Sneaky', amountCents: 100 })).toBe(403);
    expect(await status(blair, 'GET', `/api/spending/summary?userId=${alex.id}`)).toBe(403);

    // Alex shares the target (without sharing the private purchase): Blair sees target with $0 spent, and gets 403 on edits
    const shareRes = await call(alex, 'PATCH', `/api/category-targets/${target.id}/sharing`, { isShared: true });
    expect(shareRes.statusCode).toBe(200);
    expect(shareRes.json()).toEqual({ id: target.id, kind: 'categoryTarget', userId: alex.id, isShared: true });

    const blairHousehold = await summary(blair, 'household');
    expect(blairHousehold.targets).toHaveLength(1);
    // The private transaction stays hidden.
    expect(blairHousehold.targets[0]).toMatchObject({ name: 'Alex Hobby Fund', spentCents: 0, remainingCents: 15_000 });
    expect(blairHousehold.capacity.activeTargetsMonthlyCents).toBe(0); // Alex's shared target does not reduce Blair's personal debt capacity

    expect((await call(blair, 'GET', '/api/category-targets?scope=personal')).json()).toEqual([]);
    expect(await status(blair, 'PATCH', `/api/category-targets/${target.id}`, { amountCents: 1 })).toBe(403);
    expect((await targetAction(blair, target.id, 'archive')).statusCode).toBe(403);

    // Once Alex shares the transaction too, Blair's household summary reflects its spent amount
    await call(alex, 'PATCH', `/api/transactions/${txn.id}/sharing`, { isShared: true });
    expect((await summary(blair, 'household')).targets[0]).toMatchObject({ spentCents: 4_200, remainingCents: 10_800 });

    // Alex unshares the target -> hidden from Blair again
    await call(alex, 'PATCH', `/api/category-targets/${target.id}/sharing`, { isShared: false });
    expect((await summary(blair, 'household')).targets).toEqual([]);
  });

  it('supports APP_API_KEY when userId is provided and rejects missing userId on creates', async () => {
    expect(await status('apiKey', 'POST', '/api/category-targets', { name: 'Groceries', cadence: 'weekly', amountCents: 10_000 })).toBe(400);
    const { id } = await newTarget('apiKey', 'Groceries', 'weekly', 10_000, { userId: alex.id });
    expect(await status('apiKey', 'PATCH', `/api/category-targets/${id}`, { userId: blair.id, amountCents: 5_000 })).toBe(404);
    expect(await status('apiKey', 'PATCH', `/api/category-targets/${id}`, { userId: alex.id, amountCents: 5_000 })).toBe(200);
  });
});

describe('A shared purchase never reveals a private target', () => {
  it('hides the target id and name from other members, including after a rename, until the target itself is shared', async () => {
    const target = await newTarget(alex, 'Alex Private Fund', 'monthly', 10_000);
    const created = await buy(alex, { description: 'Shared gift', amountCents: 2_000, categoryTargetId: target.id, date: '2026-12-17', isShared: true });
    expect(created.statusCode).toBe(201);
    const txn = created.json();
    // The owner sees the link; the target's name is not copied onto the purchase.
    expect(txn).toMatchObject({ categoryTargetId: target.id, categoryTargetName: 'Alex Private Fund', category: null });
    const storedCategory = async () => (await db.transaction.findUniqueOrThrow({ where: { id: txn.id } })).category;
    expect(await storedCategory()).toBeNull();

    const blairSees = async (hidden: string[]) => {
      const one = await call(blair, 'GET', `/api/transactions/${txn.id}`);
      expect(one.statusCode).toBe(200);
      for (const res of [await call(blair, 'GET', '/api/transactions?scope=household'), one]) {
        for (const text of hidden) expect(res.body).not.toContain(text);
      }
      return one.json();
    };
    expect(await blairSees([target.id, 'Alex Private Fund'])).toMatchObject({ description: 'Shared gift', categoryTargetId: null, categoryTargetName: null, category: null });

    // Renaming the private target doesn't reach the shared purchase.
    expect(await status(alex, 'PATCH', `/api/category-targets/${target.id}`, { name: 'Alex Renamed Fund' })).toBe(200);
    expect(await storedCategory()).toBeNull();
    await blairSees([target.id, 'Renamed']);
    const alexView = (await call(alex, 'GET', '/api/transactions?scope=personal')).json();
    expect(alexView[0]).toMatchObject({ id: txn.id, categoryTargetId: target.id, categoryTargetName: 'Alex Renamed Fund' });

    // Once Alex shares the target too, Blair may see what the purchase is logged against.
    await call(alex, 'PATCH', `/api/category-targets/${target.id}/sharing`, { isShared: true });
    expect(await blairSees([])).toMatchObject({ categoryTargetId: target.id, categoryTargetName: 'Alex Renamed Fund' });
  });
});

describe('Live totals count what has been spent so far, once', () => {
  it('leaves purchases dated after asOf out until their day arrives', async () => {
    const weekly = await newTarget(alex, 'Groceries', 'weekly', 10_000);
    const monthly = await newTarget(alex, 'Gifts', 'monthly', 10_000);
    const log = (categoryTargetId: string, amountCents: number, date: string) => buy(alex, { description: `Buy ${date}`, amountCents, categoryTargetId, date });
    await log(weekly.id, 4_000, '2026-12-17'); // today (Thursday)
    await log(weekly.id, 8_000, '2026-12-18'); // tomorrow, same week
    await log(monthly.id, 3_000, '2026-12-10');
    await log(monthly.id, 9_000, '2026-12-24'); // later this month

    const today = await summary(alex);
    expect(card(today, weekly.id)).toMatchObject({ periodEnd: '2026-12-19', spentCents: 4_000, remainingCents: 6_000, overCents: 0 });
    expect(card(today, monthly.id)).toMatchObject({ periodEnd: '2026-12-31', spentCents: 3_000, remainingCents: 7_000, overCents: 0 });
    expect(today.totals).toMatchObject({ totalSpentCents: 7_000, totalOverCents: 0 });

    // The default asOf is the server's today, so the same holds without the query parameter.
    const byDefault = (await call(alex, 'GET', '/api/spending/summary?scope=personal')).json();
    expect(byDefault.asOf).toBe('2026-12-17');
    expect(byDefault.totals.totalSpentCents).toBe(7_000);

    const tomorrow = await summary(alex, 'personal', '2026-12-18');
    expect(card(tomorrow, weekly.id)).toMatchObject({ spentCents: 12_000, remainingCents: 0, overCents: 2_000 });
    expect(card(tomorrow, monthly.id)).toMatchObject({ spentCents: 3_000 });
  });

  it('refuses a second active target with the same name even when the creates race', async () => {
    const body = { name: 'Groceries', cadence: 'weekly', amountCents: 10_000 };
    const results = await Promise.all([1, 2, 3, 4].map(() => status(alex, 'POST', '/api/category-targets', body)));
    expect(results.sort()).toEqual([201, 409, 409, 409]);
    expect(await db.categoryTarget.count({ where: { userId: alex.id, isArchived: false } })).toBe(1);

    // The database itself refuses it, whatever the caller checked first.
    await expect(
      db.categoryTarget.create({ data: { userId: alex.id, name: ' GROCERIES ', activeNameKey: 'groceries', cadence: 'monthly', amountCents: 1 } }),
    ).rejects.toMatchObject({ code: 'P2002' });

    // Renaming into a taken name and restoring an archived duplicate are refused too.
    const other = await newTarget(alex, 'Dining', 'monthly', 5_000);
    expect(await status(alex, 'PATCH', `/api/category-targets/${other.id}`, { name: 'groceries' })).toBe(409);
    expect((await targetAction(alex, other.id, 'archive')).statusCode).toBe(200);
    await newTarget(alex, 'Dining', 'weekly', 1_000);
    expect((await targetAction(alex, other.id, 'unarchive')).statusCode).toBe(409);

    // Each member has their own names.
    expect(await status(blair, 'POST', '/api/category-targets', body)).toBe(201);
  });

  it('counts a purchase matched by category name toward one target only', async () => {
    const old = await newTarget(alex, 'Groceries', 'monthly', 50_000);
    await targetAction(alex, old.id, 'archive');
    const current = await newTarget(alex, 'groceries', 'monthly', 20_000);
    // An unlinked purchase whose category matches both names.
    await synced(alex.id, 'synced-1', 6_000, '2026-12-15', 'Market', 'GROCERIES');

    const result = await summary(alex);
    expect(result.targets).toHaveLength(1);
    expect(result.targets[0]).toMatchObject({ id: current.id, spentCents: 6_000, remainingCents: 14_000 });
    expect(result.archivedTargets[0]).toMatchObject({ id: old.id, spentCents: 0 });
    expect(result.totals.totalSpentCents).toBe(6_000);
  });
});

describe('Reads and writes that race another request', () => {
  it('never returns a target that was made private while the request was being answered', async () => {
    const target = await newTarget(alex, 'Group Trip', 'monthly', 10_000, { isShared: true });
    // Alex makes it private and renames it right after Blair's request first reads it.
    const goPrivate = () => db.categoryTarget.update({ where: { id: target.id }, data: { isShared: false, name: 'Alex Surprise', activeNameKey: 'alex surprise' } });
    const seen = await racing(1, goPrivate).spending.getTarget(userViewer(blair.id), target.id).catch((err: Error) => err);
    expect(JSON.stringify(seen)).not.toContain('Alex Surprise');
    // From then on Blair gets a 404 like any other private target.
    const after = await call(blair, 'GET', `/api/category-targets/${target.id}`);
    expect(after.statusCode).toBe(404);
    expect(after.body).not.toContain('Alex Surprise');
  });

  it("keeps the active-name key in step with a rename that lands between an edit's read and its write", async () => {
    const target = await newTarget(alex, 'Dining', 'monthly', 10_000);
    // Read 1 is the ownership check, read 2 the row the edit starts from; then a rename lands.
    const rename = () => db.categoryTarget.update({ where: { id: target.id }, data: { name: 'Food', activeNameKey: 'food' } });
    const edited = await racing(2, rename).spending.updateTarget(userViewer(alex.id), target.id, { amountCents: 12_000 });
    expect(edited).toMatchObject({ name: 'Food', amountCents: 12_000 });
    expect(await db.categoryTarget.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ name: 'Food', activeNameKey: 'food', amountCents: 12_000 });

    // So "Food" is taken and "Dining" is free again.
    expect(await status(alex, 'POST', '/api/category-targets', { name: 'Food', cadence: 'monthly', amountCents: 1 })).toBe(409);
    expect(await status(alex, 'POST', '/api/category-targets', { name: 'Dining', cadence: 'monthly', amountCents: 1 })).toBe(201);
  });

  it("keeps the key cleared when an archive lands between a rename's read and its write", async () => {
    const target = await newTarget(alex, 'Dining', 'monthly', 10_000);
    const archive = () => db.categoryTarget.update({ where: { id: target.id }, data: { isArchived: true, archivedAt: new Date(), activeNameKey: null } });
    await racing(2, archive).spending.updateTarget(userViewer(alex.id), target.id, { name: 'Food' });
    expect(await db.categoryTarget.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ name: 'Food', isArchived: true, activeNameKey: null });
    expect(await status(alex, 'POST', '/api/category-targets', { name: 'Food', cadence: 'monthly', amountCents: 1 })).toBe(201);
  });
});

describe('Household totals count a shared purchase the way its owner does', () => {
  it("leaves out a shared payment that matches the owner's private debt rule", async () => {
    expect(
      await status(alex, 'POST', `/api/users/${alex.id}/manual-debts`, {
        name: 'Alex IRS plan', type: 'loan', subtype: 'other', balanceCents: 300_000, minimumPaymentCents: 6_000, aprBps: 700, paymentMatch: 'IRS USATAXPYMT',
      }),
    ).toBe(201);
    const bills = await newTarget(alex, 'Bills', 'monthly', 20_000, { isShared: true });
    await synced(alex.id, 'irs-1', 6_000, '2026-12-15', 'IRS USATAXPYMT 1234', 'Bills', true);
    await synced(alex.id, 'power-1', 4_000, '2026-12-16', 'City Power', 'Bills', true);

    expect(card(await summary(alex), bills.id)).toMatchObject({ spentCents: 4_000 });
    const blairView = await summaryRes(blair, 'household');
    expect(card(blairView.json(), bills.id)).toMatchObject({ spentCents: 4_000, remainingCents: 16_000 });
    // The private debt and its rule are used, not shown.
    expect(blairView.body).not.toContain('Alex IRS plan');
    expect(blairView.body).not.toContain('USATAXPYMT');
  });

  it("doesn't credit a shared archived target with purchases the owner's private active target claims", async () => {
    const old = await newTarget(alex, 'Groceries', 'monthly', 30_000, { isShared: true });
    await targetAction(alex, old.id, 'archive');
    const current = await newTarget(alex, 'Groceries', 'monthly', 25_000);
    await synced(alex.id, 'market-1', 6_000, '2026-12-15', 'Market', 'Groceries', true);

    expect(card(await summary(alex), current.id)).toMatchObject({ spentCents: 6_000 });
    const blairView = await summaryRes(blair, 'household');
    const body = blairView.json();
    expect(body.targets).toEqual([]);
    expect(body.archivedTargets).toHaveLength(1);
    expect(body.archivedTargets[0]).toMatchObject({ id: old.id, spentCents: 0 });
    expect(blairView.body).not.toContain(current.id);
  });
});

describe('Category target visibility', () => {
  it('picks out in memory exactly the targets the visibility filter selects', async () => {
    for (const [userId, name, isShared] of [[alex.id, 'A private', false], [alex.id, 'A shared', true], [blair.id, 'B private', false], [blair.id, 'B shared', true]] as const) {
      await db.categoryTarget.create({ data: { userId, name, isShared, cadence: 'monthly', amountCents: 1_000, activeNameKey: name.toLowerCase() } });
    }
    const all = await db.categoryTarget.findMany();
    const viewers: Viewer[] = [API_KEY_VIEWER, userViewer(alex.id), userViewer(blair.id)];
    for (const viewer of viewers) {
      for (const scope of ['personal', 'household'] as const) {
        for (const ownerId of [undefined, alex.id, blair.id]) {
          const viaDb = (await db.categoryTarget.findMany({ where: visibleCategoryTargets(viewer, scope, ownerId) })).map((r) => r.id).sort();
          const inMemory = all.filter((r) => isCategoryTargetVisible(viewer, scope, ownerId, r)).map((r) => r.id).sort();
          expect(inMemory, JSON.stringify({ viewer, scope, ownerId })).toEqual(viaDb);
        }
      }
    }
  });
});

describe('Dates must be real calendar days', () => {
  it('refuses purchases and summaries on days that do not exist', async () => {
    const target = await newTarget(alex, 'Groceries', 'weekly', 10_000);
    for (const date of ['2027-02-30', '2026-02-29', '2026-13-01', '2026-12-00', '2026-04-31']) {
      expect((await buy(alex, { description: 'Ghost', amountCents: 1_000, categoryTargetId: target.id, date })).statusCode, date).toBe(400);
      expect(await status(alex, 'GET', `/api/spending/summary?scope=personal&asOf=${date}`), date).toBe(400);
      expect(await status(alex, 'GET', `/api/spending/can-i-buy?categoryId=${target.id}&amountCents=100&asOf=${date}`), date).toBe(400);
    }
    expect(await db.transaction.count({ where: { description: 'Ghost' } })).toBe(0);
    // A leap day is real.
    expect((await buy(alex, { description: 'Leap', amountCents: 1_000, categoryTargetId: target.id, date: '2028-02-29' })).statusCode).toBe(201);
    expect(await status(alex, 'GET', '/api/spending/summary?scope=personal&asOf=2028-02-29')).toBe(200);
  });

  it('accepts real days in years 0000-0099, which Date.UTC would read as 1900-1999', async () => {
    // Real days whose 19xx twin isn't (1900 was not a leap year; 0004 and 0000 were).
    for (const day of ['0099-01-01', '0004-02-29', '0000-02-29', '0001-01-01']) {
      expect(isIsoCalendarDay(day), day).toBe(true);
      const res = await buy(alex, { description: `Old ${day}`, amountCents: 1_000, date: day });
      expect(res.statusCode, day).toBe(201);
      expect(res.json().date).toBe(day);
      const result = await call(alex, 'GET', `/api/spending/summary?scope=personal&asOf=${day}`);
      expect(result.statusCode, day).toBe(200);
      expect(result.json().asOf).toBe(day);
    }
    // And the days that don't exist in those years are still refused.
    for (const day of ['0001-02-29', '0099-02-29', '0050-04-31']) {
      expect(isIsoCalendarDay(day), day).toBe(false);
      expect((await buy(alex, { description: 'Ghost', amountCents: 1_000, date: day })).statusCode, day).toBe(400);
    }
    // Period bounds stay in the year asked for.
    expect(periodBounds('0099-01-01')).toEqual({ weekStart: '0098-12-28', weekEnd: '0099-01-03', monthStart: '0099-01-01', monthEnd: '0099-01-31' });
    expect(periodBounds('0004-02-10').monthEnd).toBe('0004-02-29');
  });
});
