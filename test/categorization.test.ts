import { createDb } from '../src/db.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { pickRule, ruleMatches, scaleSplit, spendingExclusion, splitError, suggestRulePattern } from '../src/domain/categorization.js';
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

let app: FastifyInstance;
let services: ReturnType<typeof createServices>;
let alex: { id: string; cookie: string };
let blair: { id: string; cookie: string };

type Who = { cookie: string } | 'apiKey';
const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: who === 'apiKey' ? { authorization: `Bearer ${apiKey}` } : { cookie: who.cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
const status = async (...args: Parameters<typeof call>) => (await call(...args)).statusCode;
async function newTarget(who: Who, name: string, amountCents = 50_000, extra: object = {}) {
  const res = await call(who, 'POST', '/api/category-targets', { name, cadence: 'monthly', amountCents, ...extra });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; name: string };
}
const spent = async (who: Who, targetId: string, scope = 'personal') => {
  const res = await call(who, 'GET', `/api/spending/summary?scope=${scope}&asOf=2026-12-17`);
  return (res.json().targets as Array<{ id: string; spentCents: number }>).find((t) => t.id === targetId)?.spentCents;
};
const categorize = (who: Who, txId: string, body: object) => call(who, 'PUT', `/api/transactions/${txId}/categorization`, body);

/** A bank account for `userId`, so its transactions are synced ones (not manual). */
async function bankAccount(userId: string) {
  const conn = await db.connection.create({ data: { userId, provider: 'plaid', externalId: `item_${userId}`, institutionName: 'Test Bank' } });
  return db.account.create({ data: { connectionId: conn.id, userId, externalId: 'acc_checking', name: 'Checking', type: 'depository' } });
}
async function synced(accountId: string, userId: string, externalId: string, amountCents: number, description: string, category: string | null = 'GENERAL_MERCHANDISE', extra: object = {}) {
  return db.transaction.create({ data: { accountId, userId, externalId, amountCents, date: '2026-12-15', description, category, ...extra } });
}

async function member(username: string, displayName: string) {
  const user = await services.auth.createMember({ username, password: `${username}-Pass-123!`, displayName });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: `${username}-Pass-123!` } });
  expect(res.statusCode).toBe(200);
  return { id: user.id, cookie: String(res.headers['set-cookie']).split(';')[0]! };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0));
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

describe('Categorization rules and exclusions (pure)', () => {
  const tx = (description: string, merchantName: string | null = null) => ({ description, merchantName });

  it('matches rule text case-insensitively where the rule looks', () => {
    expect(ruleMatches({ field: 'any', patternKey: 'trader joes' }, tx('TRADER JOES #123'))).toBe(true);
    expect(ruleMatches({ field: 'merchant', patternKey: 'trader joes' }, tx('TRADER JOES #123'))).toBe(false);
    expect(ruleMatches({ field: 'merchant', patternKey: 'costco' }, tx('POS 991', 'Costco'))).toBe(true);
    expect(ruleMatches({ field: 'description', patternKey: 'costco' }, tx('POS 991', 'Costco'))).toBe(false);
    expect(ruleMatches({ field: 'any', patternKey: '' }, tx('anything'))).toBe(false);
  });

  it('picks the longest matching text, then the oldest rule, so the answer never depends on order', () => {
    const rules = [
      { id: 'b', field: 'any', patternKey: 'target', createdAt: new Date('2026-01-02') },
      { id: 'a', field: 'any', patternKey: 'target', createdAt: new Date('2026-01-02') },
      { id: 'c', field: 'any', patternKey: 'target pharmacy', createdAt: new Date('2026-01-03') },
      { id: 'd', field: 'any', patternKey: 'targ', createdAt: new Date('2026-01-01') },
    ];
    expect(pickRule(rules, tx('TARGET PHARMACY 12'))?.id).toBe('c');
    expect(pickRule(rules, tx('TARGET T-0911'))?.id).toBe('a');
    expect(pickRule([...rules].reverse(), tx('TARGET T-0911'))?.id).toBe('a');
    expect(pickRule(rules, tx('WALMART'))).toBeNull();
  });

  it('treats transfers and debt payments as not spending', () => {
    expect(spendingExclusion({ ...tx('ONLINE TRANSFER TO SAVINGS'), category: 'TRANSFER_OUT' })).toBe('transfer');
    expect(spendingExclusion({ ...tx('ZELLE FROM SAM'), category: 'TRANSFER_IN' })).toBe('transfer');
    expect(spendingExclusion({ ...tx('CHASE CARD AUTOPAY'), category: 'LOAN_PAYMENTS' })).toBe('debtPayment');
    expect(spendingExclusion({ ...tx('IRS USATAXPYMT 1234'), category: null }, ['irs usataxpymt'])).toBe('debtPayment');
    expect(spendingExclusion({ ...tx('TRADER JOES #123'), category: 'GENERAL_MERCHANDISE' }, ['irs usataxpymt'])).toBeNull();
  });

  it('ignores a stored link from a charge to the card it is on, but not a real payment', () => {
    const linked = (accountId: string | null, amountCents: number, category: string | null = null) =>
      spendingExclusion({ description: 'APPLE STORE', merchantName: null, category, accountId, amountCents, linkedDebtAccountId: 'card' });
    expect(linked('card', 99_900)).toBeNull();
    expect(linked('card', 99_900, 'LOAN_PAYMENTS')).toBe('debtPayment'); // the bank's own word still counts
    expect(linked('card', -99_900)).toBe('debtPayment'); // the payment the card received
    expect(linked('checking', 99_900)).toBe('debtPayment');
    expect(linked('other_card', 99_900)).toBe('debtPayment'); // a balance transfer
    expect(linked(null, 99_900)).toBe('debtPayment'); // logged by hand
  });

  it('checks split lines against the amount and suggests rule text from a description', () => {
    expect(splitError(10_000, [{ amountCents: 6_000 }, { amountCents: 4_000 }])).toBeNull();
    expect(splitError(-10_000, [{ amountCents: -6_000 }, { amountCents: -4_000 }])).toBeNull();
    expect(splitError(10_000, [{ amountCents: 10_000 }])).toMatch(/two/);
    expect(splitError(10_000, [{ amountCents: 6_000 }, { amountCents: 3_000 }])).toMatch(/add up/);
    expect(splitError(10_000, [{ amountCents: 11_000 }, { amountCents: -1_000 }])).toMatch(/more than/);
    expect(suggestRulePattern(tx('TRADER JOES #123'))).toBe('TRADER JOES');
    expect(suggestRulePattern(tx('TARGET T-0911'))).toBe('TARGET');
    expect(suggestRulePattern(tx('POS 4411 0012', 'Costco'))).toBe('Costco');
  });

  it.each([
    // A merchant billed through a payment service is kept, as it appears in the description.
    ['PAYPAL *NETFLIX', 'PAYPAL *NETFLIX'],
    ['PAYPAL *SPOTIFY 4029357733', 'PAYPAL *SPOTIFY'],
    ['SQ *BLUE BOTTLE COFFEE', 'SQ *BLUE BOTTLE COFFEE'],
    ['SQ *BLUE BOTTLE #12', 'SQ *BLUE BOTTLE'],
    ['TST* CORNER BISTRO', 'TST* CORNER BISTRO'],
    ['TST* 5 GUYS', 'TST* 5 GUYS'],
    // A reference code is dropped, with whatever follows it.
    ['AMZN Mktp US*2K4AB1CD3', 'AMZN Mktp US'],
    ['AMZN Mktp US*2K4AB1CD3 AMZN.COM/BILL WA', 'AMZN Mktp US'],
    ['PAYPAL *4029357733', 'PAYPAL'],
    ['PAYPAL *NETFLIX*4029357733', 'PAYPAL *NETFLIX'],
    ['VISA ****1234', 'VISA'],
    ['PAYPAL *', 'PAYPAL'],
    ['STORE #12 *DOWNTOWN', 'STORE'],
  ])('suggests rule text from %s', (description, expected) => {
    expect(suggestRulePattern(tx(description))).toBe(expected);
  });

  it('scales split amounts in proportion to exactly the new total, or gives up', () => {
    expect(scaleSplit([4_000, 6_000], 12_000)).toEqual([4_800, 7_200]);
    expect(scaleSplit([-4_000, -6_000], -5_000)).toEqual([-2_000, -3_000]);
    expect(scaleSplit([1, 1, 1], 100)).toEqual([33, 34, 33]);
    // As large as the database stores: no cent lost to rounding.
    expect(scaleSplit([1_000_000_000, 1_000_000_001], 2_147_483_647)!.reduce((a, b) => a + b)).toBe(2_147_483_647);
    expect(scaleSplit([4_000, 6_000], -10_000)).toBeNull(); // a purchase that became a refund
    expect(scaleSplit([4_000, 6_000], 0)).toBeNull();
    expect(scaleSplit([1, 9_999], 100)).toBeNull(); // a line would be left with $0.00
  });
});

describe('Transactions on Spending', () => {
  it('lists synced and manual purchases together, marking which is which', async () => {
    const account = await bankAccount(alex.id);
    await synced(account.id, alex.id, 'tj-1', 5_520, 'TRADER JOES #123');
    await synced(account.id, alex.id, 'xfer-1', 50_000, 'ONLINE TRANSFER TO SAVINGS', 'TRANSFER_OUT');
    expect((await call(alex, 'POST', '/api/transactions', { description: 'Farmers market', amountCents: 2_000, date: '2026-12-16' })).statusCode).toBe(201);

    const list = (await call(alex, 'GET', '/api/transactions?scope=personal')).json() as Array<Record<string, unknown>>;
    expect(list[0]).toMatchObject({ description: 'Farmers market', isManual: true }); // newest first
    expect(Object.fromEntries(list.map((t) => [t.description, [t.isManual, t.spendingExclusion]]))).toEqual({
      'Farmers market': [true, null],
      'TRADER JOES #123': [false, null],
      'ONLINE TRANSFER TO SAVINGS': [false, 'transfer'],
    });
    expect(list.every((t) => Array.isArray(t.splits) && 'categorySource' in t)).toBe(true);
  });
});

describe('Assigning and splitting categories', () => {
  it('assigns one category, splits across two, and counts each line toward its own target', async () => {
    const groceries = await newTarget(alex, 'Groceries', 40_000);
    const household = await newTarget(alex, 'Household', 30_000);
    const account = await bankAccount(alex.id);
    const tj = await synced(account.id, alex.id, 'tj-1', 5_520, 'TRADER JOES #123');
    const target = await synced(account.id, alex.id, 'tg-1', 10_000, 'TARGET T-0911');
    await call(alex, 'POST', '/api/transactions', { description: 'Farmers market', amountCents: 2_000, categoryTargetId: groceries.id });

    const one = await categorize(alex, tj.id, { categoryTargetId: groceries.id });
    expect(one.statusCode).toBe(200);
    expect(one.json()).toMatchObject({ id: tj.id, categoryTargetId: groceries.id, categoryTargetName: 'Groceries', categorySource: 'user', splits: [] });

    const split = await categorize(alex, target.id, {
      splits: [{ categoryTargetId: groceries.id, amountCents: 6_000 }, { categoryTargetId: household.id, amountCents: 4_000 }],
    });
    expect(split.statusCode).toBe(200);
    expect(split.json()).toMatchObject({
      categoryTargetId: null,
      categorySource: 'user',
      splits: [
        { categoryTargetId: groceries.id, categoryTargetName: 'Groceries', amountCents: 6_000 },
        { categoryTargetId: household.id, categoryTargetName: 'Household', amountCents: 4_000 },
      ],
    });
    expect(await spent(alex, groceries.id)).toBe(5_520 + 6_000 + 2_000);
    expect(await spent(alex, household.id)).toBe(4_000);

    // Back to one category: the split lines go away.
    expect((await categorize(alex, target.id, { categoryTargetId: household.id })).json()).toMatchObject({ categoryTargetId: household.id, splits: [] });
    expect(await db.transactionSplit.count()).toBe(0);
    expect(await spent(alex, groceries.id)).toBe(5_520 + 2_000);
    expect(await spent(alex, household.id)).toBe(10_000);
  });

  it('refuses splits that do not add up, repeat a category, or use a target that is not the owner’s active one', async () => {
    const groceries = await newTarget(alex, 'Groceries');
    const household = await newTarget(alex, 'Household');
    const blairs = await newTarget(blair, 'Blair Fun', 10_000, { isShared: true });
    const old = await newTarget(alex, 'Old');
    await call(alex, 'POST', `/api/category-targets/${old.id}/archive`, {});
    const account = await bankAccount(alex.id);
    const tx = await synced(account.id, alex.id, 'tg-1', 10_000, 'TARGET T-0911');
    const line = (categoryTargetId: string, amountCents: number) => ({ categoryTargetId, amountCents });

    expect(await status(alex, 'PUT', `/api/transactions/${tx.id}/categorization`, { splits: [line(groceries.id, 6_000), line(household.id, 3_000)] })).toBe(400);
    expect(await status(alex, 'PUT', `/api/transactions/${tx.id}/categorization`, { splits: [line(groceries.id, 10_000)] })).toBe(400);
    expect(await status(alex, 'PUT', `/api/transactions/${tx.id}/categorization`, { splits: [line(groceries.id, 5_000), line(groceries.id, 5_000)] })).toBe(400);
    expect(await status(alex, 'PUT', `/api/transactions/${tx.id}/categorization`, { splits: [line(groceries.id, 5_000), line(blairs.id, 5_000)] })).toBe(404);
    expect(await status(alex, 'PUT', `/api/transactions/${tx.id}/categorization`, { categoryTargetId: old.id })).toBe(400);
    expect(await status(alex, 'PUT', `/api/transactions/${tx.id}/categorization`, {})).toBe(400);
    expect(await status(alex, 'PUT', `/api/transactions/${tx.id}/categorization`, { categoryTargetId: groceries.id, splits: [line(groceries.id, 5_000), line(household.id, 5_000)] })).toBe(400);
    expect(await db.transactionSplit.count()).toBe(0);
    expect((await db.transaction.findUniqueOrThrow({ where: { id: tx.id } })).categorySource).toBeNull();
  });

  it('keeps a cleared category cleared instead of matching the purchase by name again', async () => {
    const groceries = await newTarget(alex, 'Groceries');
    const res = await call(alex, 'POST', '/api/transactions', { description: 'Market', amountCents: 1_500, category: 'Groceries' });
    expect(await spent(alex, groceries.id)).toBe(1_500);
    expect((await categorize(alex, res.json().id, { categoryTargetId: null })).json()).toMatchObject({ categoryTargetId: null, categorySource: 'user' });
    expect(await spent(alex, groceries.id)).toBe(0);
  });

  it('keeps transfers and debt payments out of category spending, even when filed under a category', async () => {
    const groceries = await newTarget(alex, 'Groceries');
    expect(
      await status(alex, 'POST', `/api/users/${alex.id}/manual-debts`, {
        name: 'IRS plan', type: 'loan', balanceCents: 300_000, minimumPaymentCents: 6_000, paymentMatch: 'IRS USATAXPYMT',
      }),
    ).toBe(201);
    const account = await bankAccount(alex.id);
    const transfer = await synced(account.id, alex.id, 'xfer-1', 50_000, 'ONLINE TRANSFER TO SAVINGS', 'TRANSFER_OUT');
    const irs = await synced(account.id, alex.id, 'irs-1', 6_000, 'IRS USATAXPYMT 1234', null);
    const card = await synced(account.id, alex.id, 'card-1', 20_000, 'CARD AUTOPAY', 'LOAN_PAYMENTS');

    expect((await categorize(alex, transfer.id, { categoryTargetId: groceries.id })).json().error).toMatch(/transfer/i);
    expect(await status(alex, 'PUT', `/api/transactions/${irs.id}/categorization`, { categoryTargetId: groceries.id })).toBe(400);
    expect(await status(alex, 'PUT', `/api/transactions/${card.id}/categorization`, { categoryTargetId: groceries.id })).toBe(400);

    // Even rows filed directly in the database never count.
    await db.transaction.updateMany({ where: { id: { in: [transfer.id, irs.id, card.id] } }, data: { categoryTargetId: groceries.id, categorySource: 'user' } });
    await db.transactionSplit.createMany({
      data: [
        { transactionId: transfer.id, categoryTargetId: groceries.id, amountCents: 25_000, position: 0 },
        { transactionId: transfer.id, categoryTargetId: groceries.id, amountCents: 25_000, position: 1 },
      ],
    });
    expect(await spent(alex, groceries.id)).toBe(0);
    const list = (await call(alex, 'GET', '/api/transactions?scope=personal')).json() as Array<{ id: string; spendingExclusion: string | null }>;
    expect(Object.fromEntries(list.map((t) => [t.id, t.spendingExclusion]))).toEqual({ [transfer.id]: 'transfer', [irs.id]: 'debtPayment', [card.id]: 'debtPayment' });
  });
});

describe('Logging a purchase by hand', () => {
  it('refuses an archived category like categorizing does, and saves nothing', async () => {
    const old = await newTarget(alex, 'Old');
    const purchase = { description: 'Market', amountCents: 1_500, categoryTargetId: old.id };
    expect(await status(alex, 'POST', `/api/category-targets/${old.id}/archive`, {})).toBe(200);

    const res = await call(alex, 'POST', '/api/transactions', purchase);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/archived/i);
    // Someone else's archived target is still a 404, so its state doesn't leak.
    expect(await status(blair, 'POST', '/api/transactions', purchase)).toBe(404);
    expect(await db.transaction.count()).toBe(0);
  });

  it('answers with the same spendingExclusion as the list', async () => {
    expect(
      await status(alex, 'POST', `/api/users/${alex.id}/manual-debts`, {
        name: 'IRS plan', type: 'loan', balanceCents: 300_000, minimumPaymentCents: 6_000, paymentMatch: 'IRS USATAXPYMT',
      }),
    ).toBe(201);
    const log = async (description: string, category?: string) => {
      const res = await call(alex, 'POST', '/api/transactions', { description, amountCents: 1_000, category });
      expect(res.statusCode).toBe(201);
      return res.json() as { id: string; spendingExclusion: string | null };
    };
    const logged = [
      await log('To savings', 'TRANSFER_OUT'),
      await log('Card payment', 'LOAN_PAYMENTS'),
      await log('irs usataxpymt 1234'),
      await log('Market', 'Groceries'),
    ];
    expect(logged.map((t) => t.spendingExclusion)).toEqual(['transfer', 'debtPayment', 'debtPayment', null]);

    const list = (await call(alex, 'GET', '/api/transactions?scope=personal')).json() as typeof logged;
    const verdicts = (rows: typeof logged) => Object.fromEntries(rows.map((t) => [t.id, t.spendingExclusion]));
    expect(verdicts(logged)).toEqual(verdicts(list));
  });
});

describe('Ownership of categories and rules', () => {
  it('lets only the owner categorize, and hides private split categories from the household', async () => {
    const groceries = await newTarget(alex, 'Alex Groceries');
    const household = await newTarget(alex, 'Alex Household', 30_000, { isShared: true });
    const blairs = await newTarget(blair, 'Blair Fun');
    const account = await bankAccount(alex.id);
    const mine = await synced(account.id, alex.id, 'tg-1', 10_000, 'TARGET T-0911');
    const shared = await synced(account.id, alex.id, 'tg-2', 10_000, 'TARGET T-0912', 'GENERAL_MERCHANDISE', { isShared: true });

    // Not visible: 404. Visible but not theirs: 403. Never into someone else's target.
    expect(await status(blair, 'PUT', `/api/transactions/${mine.id}/categorization`, { categoryTargetId: blairs.id })).toBe(404);
    expect(await status(blair, 'PUT', `/api/transactions/${shared.id}/categorization`, { categoryTargetId: blairs.id })).toBe(403);
    expect(await status(alex, 'PUT', `/api/transactions/${shared.id}/categorization`, { categoryTargetId: blairs.id })).toBe(404);
    expect(await status(alex, 'PUT', `/api/transactions/${shared.id}/categorization`, { userId: blair.id, categoryTargetId: groceries.id })).toBe(403);

    await categorize(alex, shared.id, { splits: [{ categoryTargetId: groceries.id, amountCents: 7_000 }, { categoryTargetId: household.id, amountCents: 3_000 }] });
    const res = await call(blair, 'GET', '/api/transactions?scope=household');
    const seen = (res.json() as Array<{ id: string; splits: unknown }>).find((t) => t.id === shared.id);
    expect(seen?.splits).toEqual([
      { categoryTargetId: null, categoryTargetName: null, amountCents: 7_000 },
      { categoryTargetId: household.id, categoryTargetName: 'Alex Household', amountCents: 3_000 },
    ]);
    expect(res.body).not.toContain('Alex Groceries');
    expect(res.body).not.toContain(mine.id);
    expect(await spent(blair, household.id, 'household')).toBe(3_000);

    // APP_API_KEY acts for the owner it names.
    expect((await categorize('apiKey', mine.id, { userId: alex.id, categoryTargetId: groceries.id })).statusCode).toBe(200);
    expect(await status('apiKey', 'PUT', `/api/transactions/${mine.id}/categorization`, { userId: blair.id, categoryTargetId: groceries.id })).toBe(404);
  });

  it('keeps each member’s rules private and manages them through the API', async () => {
    const groceries = await newTarget(alex, 'Groceries');
    const household = await newTarget(alex, 'Household');
    const blairs = await newTarget(blair, 'Blair Fun');

    const created = await call(alex, 'POST', '/api/categorization-rules', { pattern: '  Trader Joes ', categoryTargetId: groceries.id });
    expect(created.statusCode).toBe(201);
    const rule = created.json();
    expect(rule).toMatchObject({ userId: alex.id, field: 'any', pattern: 'Trader Joes', categoryTargetId: groceries.id, categoryTargetName: 'Groceries' });
    expect(rule).not.toHaveProperty('patternKey');

    // Same text and field again (any case) is a conflict; another field is a different rule.
    expect(await status(alex, 'POST', '/api/categorization-rules', { pattern: 'TRADER JOES', categoryTargetId: household.id })).toBe(409);
    expect(await status(alex, 'POST', '/api/categorization-rules', { pattern: 'TRADER JOES', field: 'merchant', categoryTargetId: household.id })).toBe(201);
    // Only into their own targets, and never for someone else.
    expect(await status(alex, 'POST', '/api/categorization-rules', { pattern: 'Movies', categoryTargetId: blairs.id })).toBe(404);
    expect(await status(blair, 'POST', '/api/categorization-rules', { userId: alex.id, pattern: 'Movies', categoryTargetId: groceries.id })).toBe(403);
    expect(await status('apiKey', 'POST', '/api/categorization-rules', { pattern: 'Movies', categoryTargetId: groceries.id })).toBe(400);
    expect(await status(alex, 'POST', '/api/categorization-rules', { pattern: '   ', categoryTargetId: groceries.id })).toBe(400);

    // Private: Blair sees none of them and can't touch them.
    expect((await call(blair, 'GET', '/api/categorization-rules')).json()).toEqual([]);
    expect(await status(blair, 'GET', `/api/categorization-rules?userId=${alex.id}`)).toBe(403);
    expect(await status(blair, 'PATCH', `/api/categorization-rules/${rule.id}`, { pattern: 'x' })).toBe(404);
    expect(await status(blair, 'DELETE', `/api/categorization-rules/${rule.id}`)).toBe(404);
    expect((await call(alex, 'GET', '/api/categorization-rules')).json()).toHaveLength(2);
    expect((await call('apiKey', 'GET', `/api/categorization-rules?userId=${blair.id}`)).json()).toEqual([]);

    const updated = await call(alex, 'PATCH', `/api/categorization-rules/${rule.id}`, { pattern: 'TRADER JOE', categoryTargetId: household.id });
    expect(updated.json()).toMatchObject({ pattern: 'TRADER JOE', categoryTargetName: 'Household' });
    expect(await status(alex, 'DELETE', `/api/categorization-rules/${rule.id}`)).toBe(204);
    expect(await status(alex, 'DELETE', `/api/categorization-rules/${rule.id}`)).toBe(404);
    expect((await call(alex, 'GET', '/api/categorization-rules')).json()).toHaveLength(1);
  });
});
