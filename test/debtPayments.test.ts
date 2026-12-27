import { createDb } from '../src/db.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { cycleStatus, debtLinkRuleMatches, linkedPayments, paidOffChange, paymentCents, paymentCycle, pickDebtLinkRule } from '../src/domain/debtPayments.js';
import type { NormalizedAccount, NormalizedTransaction } from '../src/domain/types.js';
import { buildApp } from '../src/http/app.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import type { DataProvider } from '../src/providers/types.js';

const db = createDb();
const apiKey = 'k'.repeat(32);
const encryptionKey = Buffer.alloc(32, 1).toString('base64');
const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL, APP_API_KEY: apiKey, TOKEN_ENCRYPTION_KEY: encryptionKey });
const silent = { info() {}, warn() {}, error() {} };

/** One checking account whose transactions a test adds between syncs (the cursor is an index). */
class FakeBank implements DataProvider {
  readonly name = 'plaid' as const;
  checkingCents = 500_000;
  txns: NormalizedTransaction[] = [];
  removed: string[] = [];
  async fetchAccounts(): Promise<NormalizedAccount[]> {
    return [{
      externalId: 'chk', name: 'Everyday Checking', officialName: null, mask: '0001', type: 'depository', subtype: 'checking', currency: 'USD',
      isClosed: false, currentBalanceCents: this.checkingCents, availableBalanceCents: this.checkingCents, creditLimitCents: null, apyBps: null, supportsTransactions: true,
    }];
  }
  async syncTransactions(_c: unknown, cursor: string | null) {
    const from = Number(cursor ?? 0);
    const removedExternalIds = this.removed;
    this.removed = [];
    return { upserted: this.txns.slice(from), removedExternalIds, nextCursor: String(this.txns.length) };
  }
  async fetchDebtProfiles() {
    return [];
  }
  async revoke() {}
}

let app: FastifyInstance;
let services: ReturnType<typeof createServices>;
let bank: FakeBank;
let alex: { id: string; cookie: string };
let blair: { id: string; cookie: string };

type Who = { cookie: string } | 'apiKey';
const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: who === 'apiKey' ? { authorization: `Bearer ${apiKey}` } : { cookie: who.cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });

async function member(username: string, displayName: string) {
  const user = await services.auth.createMember({ username, password: `${username}-Pass-123!`, displayName });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: `${username}-Pass-123!` } });
  expect(res.statusCode).toBe(200);
  return { id: user.id, cookie: String(res.headers['set-cookie']).split(';')[0]! };
}

async function manualDebt(who: { id: string; cookie: string }, name: string, balanceCents: number, minimumPaymentCents: number, extra: object = {}) {
  const res = await call(who, 'POST', `/api/users/${who.id}/manual-debts`, { name, type: 'loan', subtype: 'other', balanceCents, aprBps: 0, minimumPaymentCents, ...extra });
  expect(res.statusCode).toBe(201);
  return res.json() as { accountId: string };
}

async function purchase(who: Who, description: string, amountCents: number, extra: object = {}) {
  const res = await call(who, 'POST', '/api/transactions', { description, amountCents, ...extra });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string };
}

const link = (who: Who, txId: string, debtAccountId: string | null, extra: object = {}) =>
  call(who, 'PUT', `/api/transactions/${txId}/debt-link`, { debtAccountId, ...extra });

async function debtOf(who: { id: string; cookie: string }, accountId: string) {
  const res = await call(who, 'GET', `/api/users/${who.id}/debts`);
  return (res.json().debts as Array<Record<string, unknown> & { accountId: string }>).find((d) => d.accountId === accountId)!;
}

const snapshots = (accountId: string) =>
  db.balanceSnapshot.findMany({ where: { accountId }, orderBy: [{ capturedAt: 'asc' }, { id: 'asc' }], select: { currentCents: true } });

/** Links the fake bank to `userId` and returns the connection id. */
async function linkBank(userId: string) {
  const externalId = `item_${userId}`;
  const conn = await db.connection.create({
    data: {
      userId, provider: 'plaid', externalId, institutionName: 'Acceptance Credit Union',
      accessTokenCiphertext: new TokenCipher(encryptionKey).encrypt('tok', connectionAad('plaid', externalId)),
    },
  });
  return conn.id;
}

const bankTxn = (externalId: string, description: string, amountCents: number, over: Partial<NormalizedTransaction> = {}): NormalizedTransaction => ({
  externalId, accountExternalId: 'chk', amountCents, currency: 'USD', date: '2026-12-17', description, merchantName: null,
  category: 'LOAN_PAYMENTS', categoryDetailed: null, pending: false, ...over,
});

const txnByExternal = (externalId: string) => db.transaction.findFirstOrThrow({ where: { externalId } });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0)); // Thu Dec 17, 2026
  await db.user.deleteMany();
  bank = new FakeBank();
  const providers = { plaid: bank, get: () => bank } as unknown as Providers;
  services = createServices(env, silent, { providers, db });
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

describe('Debt payments (pure)', () => {
  it('counts money out, or money in on the debt itself, as a payment', () => {
    expect(paymentCents({ amountCents: 5_000, accountId: 'chk' }, 'loan')).toBe(5_000);
    expect(paymentCents({ amountCents: 5_000, accountId: null }, 'loan')).toBe(5_000);
    expect(paymentCents({ amountCents: -5_000, accountId: 'loan' }, 'loan')).toBe(5_000);
    expect(paymentCents({ amountCents: -5_000, accountId: 'chk' }, 'loan')).toBeNull(); // a deposit
    expect(paymentCents({ amountCents: 0, accountId: 'chk' }, 'loan')).toBeNull();
  });

  it('matches rule text where it looks and the amount within its tolerance', () => {
    const rule = { id: 'r', field: 'any', patternKey: 'dental office', amountCents: 10_000, amountToleranceCents: 500, createdAt: new Date(0), debtAccountId: 'loan' };
    const tx = (description: string, amountCents: number) => ({ description, merchantName: null, amountCents, accountId: 'chk' });
    expect(debtLinkRuleMatches(rule, tx('DENTAL OFFICE PMT 0517', 10_400))).toBe(true);
    expect(debtLinkRuleMatches(rule, tx('DENTAL OFFICE PMT 0517', 9_500))).toBe(true);
    expect(debtLinkRuleMatches(rule, tx('DENTAL OFFICE PMT 0517', 10_501))).toBe(false);
    expect(debtLinkRuleMatches(rule, tx('GROCERY STORE', 10_000))).toBe(false);
    expect(debtLinkRuleMatches(rule, tx('DENTAL OFFICE REFUND', -10_000))).toBe(false);
    expect(debtLinkRuleMatches({ ...rule, amountCents: null }, tx('Dental Office pmt', 99_999))).toBe(true);
    expect(debtLinkRuleMatches({ ...rule, field: 'merchant' }, tx('DENTAL OFFICE PMT', 10_000))).toBe(false);
  });

  it('picks the longest text, then a rule with an amount, then the oldest, whatever the order', () => {
    const base = { field: 'any', amountToleranceCents: 0, debtAccountId: 'loan' };
    const rules = [
      { ...base, id: 'b', patternKey: 'dental', amountCents: null, createdAt: new Date(1) },
      { ...base, id: 'a', patternKey: 'dental office', amountCents: null, createdAt: new Date(2) },
      { ...base, id: 'c', patternKey: 'dental office', amountCents: 5_000, createdAt: new Date(3) },
    ];
    const tx = { description: 'DENTAL OFFICE PMT', merchantName: null, amountCents: 5_000, accountId: 'chk' };
    expect(pickDebtLinkRule(rules, tx)?.id).toBe('c');
    expect(pickDebtLinkRule([...rules].reverse(), tx)?.id).toBe('c');
    expect(pickDebtLinkRule(rules, { ...tx, amountCents: 7_000 })?.id).toBe('a');
    expect(pickDebtLinkRule(rules, { ...tx, description: 'PHARMACY' })).toBeNull();
  });

  it('uses the month up to the due date as the payment cycle, else the calendar month', () => {
    expect(paymentCycle(null, '2026-12-17')).toEqual({ start: '2026-12-01', end: '2026-12-31' });
    expect(paymentCycle('2026-12-28', '2026-12-17')).toEqual({ start: '2026-11-29', end: '2026-12-28' });
    expect(paymentCycle('2027-03-31', '2027-03-10')).toEqual({ start: '2027-03-01', end: '2027-03-31' });
    // A due date already past: the next cycle has started.
    expect(paymentCycle('2026-12-10', '2026-12-17')).toEqual({ start: '2026-12-11', end: '2027-01-10' });
  });

  it('starts the cycle after the due day of the month before, clamped in that month', () => {
    expect(paymentCycle('2027-02-28', '2027-02-10', 31)).toEqual({ start: '2027-02-01', end: '2027-02-28' });
    expect(paymentCycle('2027-02-28', '2027-02-10', 30)).toEqual({ start: '2027-01-31', end: '2027-02-28' });
    expect(paymentCycle('2027-02-28', '2027-02-10', 29)).toEqual({ start: '2027-01-30', end: '2027-02-28' });
    expect(paymentCycle('2028-02-29', '2028-02-10', 31)).toEqual({ start: '2028-02-01', end: '2028-02-29' });
    expect(paymentCycle('2027-04-30', '2027-04-10', 31)).toEqual({ start: '2027-04-01', end: '2027-04-30' });
    expect(paymentCycle('2027-03-31', '2027-03-10', 31)).toEqual({ start: '2027-03-01', end: '2027-03-31' });
    // A bank's date says nothing about the day it was clamped from.
    expect(paymentCycle('2027-02-28', '2027-02-10', null)).toEqual({ start: '2027-01-29', end: '2027-02-28' });
  });

  it('counts a payment for one cycle only when the due day is clamped', () => {
    const debt = { minimumPaymentCents: 10_000, balanceOwedCents: 20_000, manualPaymentDueDay: 31 };
    const pays = [{ date: '2027-01-30', cents: 10_000 }];
    expect(cycleStatus({ ...debt, nextPaymentDueDate: '2027-01-31' }, pays, '2027-01-30').paidThisCycle).toBe(true);
    expect(cycleStatus({ ...debt, nextPaymentDueDate: '2027-02-28' }, pays, '2027-02-10')).toMatchObject({ paidThisCycleCents: 0, paidThisCycle: false });
  });

  it('is paid this cycle once the payments in it reach the minimum, or nothing is owed', () => {
    const debt = { nextPaymentDueDate: null, manualPaymentDueDay: null, minimumPaymentCents: 10_000, balanceOwedCents: 20_000 };
    const pays = [{ date: '2026-11-30', cents: 10_000 }, { date: '2026-12-02', cents: 6_000 }];
    expect(cycleStatus(debt, pays, '2026-12-17')).toMatchObject({ paidThisCycleCents: 6_000, paidThisCycle: false });
    expect(cycleStatus(debt, [...pays, { date: '2026-12-15', cents: 4_000 }], '2026-12-17')).toMatchObject({ paidThisCycleCents: 10_000, paidThisCycle: true });
    expect(cycleStatus({ ...debt, balanceOwedCents: 0 }, pays, '2026-12-17').paidThisCycle).toBe(true);
    expect(cycleStatus({ ...debt, minimumPaymentCents: null }, pays, '2026-12-17').paidThisCycle).toBe(true);
    expect(cycleStatus(debt, [], '2026-12-17').paidThisCycle).toBe(false);
  });

  it('marks a debt paid off when its balance reaches 0 and unmarks it when it owes again', () => {
    const now = new Date('2026-12-17T12:00:00Z');
    const earlier = new Date('2026-11-01T00:00:00Z');
    expect(paidOffChange(5_000, 0, null, now)).toBe(now);
    expect(paidOffChange(5_000, 0, earlier, now)).toBeUndefined(); // keeps the first time
    expect(paidOffChange(0, 0, null, now)).toBeUndefined(); // never owed: nothing was paid off
    expect(paidOffChange(0, 3_000, earlier, now)).toBeNull();
    expect(paidOffChange(3_000, 2_000, null, now)).toBeUndefined();
  });
});

describe('Linking payments to debts', () => {
  it('links a manual payment to a manual debt: the balance drops through a new snapshot, and unlinking puts it back', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000, { paymentDueDay: null, notes: 'Dr. Ortiz' });
    const check = await purchase(alex, 'Check to Dental Office', 10_000);

    const res = await link(alex, check.id, dental.accountId);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ linkedDebtAccountId: dental.accountId, linkedDebtName: 'Dental Plan', debtLinkSource: 'user', spendingExclusion: 'debtPayment' });

    expect(await debtOf(alex, dental.accountId)).toMatchObject({
      balanceOwedCents: 20_000, paidThisCycleCents: 10_000, paidThisCycle: true, paidOff: false, cycleStart: '2026-12-01', cycleEnd: '2026-12-31',
      // Terms typed in stay as they were.
      minimumPaymentCents: 10_000, minimumPaymentSource: 'manual',
    });
    expect((await snapshots(dental.accountId)).map((s) => s.currentCents)).toEqual([30_000, 20_000]);
    expect(await db.manualDebtTerms.findUnique({ where: { accountId: dental.accountId } })).toMatchObject({ minimumPaymentCents: 10_000, notes: 'Dr. Ortiz' });

    // Unlinking appends another snapshot (history is never rewritten).
    const un = await call(alex, 'DELETE', `/api/transactions/${check.id}/debt-link`);
    expect(un.statusCode).toBe(200);
    expect(un.json()).toMatchObject({ linkedDebtAccountId: null, debtLinkSource: 'user', spendingExclusion: null });
    expect(await debtOf(alex, dental.accountId)).toMatchObject({ balanceOwedCents: 30_000, paidThisCycleCents: 0, paidThisCycle: false });
    expect((await snapshots(dental.accountId)).map((s) => s.currentCents)).toEqual([30_000, 20_000, 30_000]);
  });

  it('never takes a manual balance below 0, and puts back only what it took off', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 5_000, 2_500);
    const big = await purchase(alex, 'Final payment', 8_000);
    expect((await link(alex, big.id, dental.accountId)).statusCode).toBe(200);
    expect(await debtOf(alex, dental.accountId)).toMatchObject({ balanceOwedCents: 0, paidOff: true, paidThisCycle: true });
    expect((await db.transaction.findUniqueOrThrow({ where: { id: big.id } })).debtLinkAppliedCents).toBe(5_000);

    expect((await link(alex, big.id, null)).statusCode).toBe(200);
    expect(await debtOf(alex, dental.accountId)).toMatchObject({ balanceOwedCents: 5_000, paidOff: false, paidOffAt: null });
  });

  it('unmarks a paid-off manual debt when a balance above 0 is typed in, so typing 0 later does not bring the mark back', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 5_000, 2_500);
    await link(alex, (await purchase(alex, 'Final payment', 5_000)).id, dental.accountId);
    expect(await debtOf(alex, dental.accountId)).toMatchObject({ balanceOwedCents: 0, paidOff: true });

    const typeBalance = async (balanceCents: number) => {
      const res = await call(alex, 'PATCH', `/api/accounts/${dental.accountId}/manual-debt`, { userId: alex.id, balanceCents });
      expect(res.statusCode).toBe(200);
      return debtOf(alex, dental.accountId);
    };
    expect(await typeBalance(3_000)).toMatchObject({ balanceOwedCents: 3_000, paidOff: false, paidOffAt: null });
    // The debt list ignores a mark while money is owed; at 0 again, one left behind would show.
    expect(await typeBalance(0)).toMatchObject({ balanceOwedCents: 0, paidOff: false, paidOffAt: null });
  });

  it('moves a payment from one debt to another, and deleting a linked manual payment restores the balance', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    const car = await manualDebt(alex, 'Old Car Loan', 200_000, 15_000);
    const pay = await purchase(alex, 'Payment', 10_000);
    await link(alex, pay.id, dental.accountId);
    expect((await link(alex, pay.id, car.accountId)).json()).toMatchObject({ linkedDebtName: 'Old Car Loan' });
    expect((await debtOf(alex, dental.accountId)).balanceOwedCents).toBe(30_000);
    expect((await debtOf(alex, car.accountId)).balanceOwedCents).toBe(190_000);

    expect((await call(alex, 'DELETE', `/api/transactions/${pay.id}`)).statusCode).toBe(204);
    expect((await debtOf(alex, car.accountId)).balanceOwedCents).toBe(200_000);
  });

  it('excludes linked payments from category spending', async () => {
    const target = (await call(alex, 'POST', '/api/category-targets', { name: 'Health', cadence: 'monthly', amountCents: 50_000 })).json() as { id: string };
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    const check = await purchase(alex, 'Check to Dental Office', 10_000, { categoryTargetId: target.id });
    const spent = async () =>
      ((await call(alex, 'GET', '/api/spending/summary?scope=personal&asOf=2026-12-17')).json().targets as Array<{ id: string; spentCents: number }>).find((t) => t.id === target.id)!.spentCents;
    expect(await spent()).toBe(10_000);

    await link(alex, check.id, dental.accountId);
    expect(await spent()).toBe(0);
    // A linked payment can't be categorized either.
    expect((await call(alex, 'PUT', `/api/transactions/${check.id}/categorization`, { categoryTargetId: target.id })).statusCode).toBe(400);

    await link(alex, check.id, null);
    expect(await spent()).toBe(10_000);
  });

  it('refuses deposits, other members, and debts that are not the owner’s', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    const blairDebt = await manualDebt(blair, 'Blair Loan', 50_000, 5_000, { isShared: true });
    const check = await purchase(alex, 'Check', 5_000);
    const blairCheck = await purchase(blair, 'Blair check', 5_000, { isShared: true });

    // Blair can see Alex's shared purchase, but only its owner links it.
    expect((await link(blair, check.id, dental.accountId)).statusCode).toBe(404);
    expect((await link(blair, blairCheck.id, dental.accountId)).statusCode).toBe(404);
    // Alex can see Blair's shared debt, but can't pay it down with a link.
    expect((await link(alex, check.id, blairDebt.accountId)).statusCode).toBe(404);
    expect((await link(alex, check.id, dental.accountId, { userId: blair.id })).statusCode).toBe(403);
    expect((await link(alex, blairCheck.id, blairDebt.accountId)).statusCode).toBe(403);

    // Money in on a checking account isn't a payment.
    const conn = await linkBank(alex.id);
    bank.txns.push(bankTxn('dep', 'PAYROLL', -300_000, { category: 'INCOME' }));
    expect((await services.sync.syncConnection(conn)).ok).toBe(true);
    expect((await link(alex, (await txnByExternal('dep')).id, dental.accountId)).statusCode).toBe(400);

    // APP_API_KEY may link for the owner, naming them.
    expect((await link('apiKey', check.id, dental.accountId, { userId: alex.id })).statusCode).toBe(200);
    expect((await debtOf(alex, dental.accountId)).balanceOwedCents).toBe(25_000);
  });

  it('shows the linked debt only to viewers who may read it', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    const check = await purchase(alex, 'Check to Dental Office', 10_000, { isShared: true });
    await link(alex, check.id, dental.accountId);
    const seenByBlair = (await call(blair, 'GET', '/api/transactions?scope=household')).json() as Array<{ id: string }>;
    expect(seenByBlair.find((t) => t.id === check.id)).toMatchObject({ linkedDebtAccountId: null, linkedDebtName: null, spendingExclusion: 'debtPayment' });

    await call(alex, 'PATCH', `/api/accounts/${dental.accountId}/sharing`, { isShared: true });
    const again = (await call(blair, 'GET', '/api/transactions?scope=household')).json() as Array<{ id: string }>;
    expect(again.find((t) => t.id === check.id)).toMatchObject({ linkedDebtName: 'Dental Plan' });
  });
});

describe('Payment rules and sync', () => {
  it('saves private rules that link future synced payments, lowering the manual balance in the same sync', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    const conn = await linkBank(alex.id);
    bank.txns.push(bankTxn('t1', 'DENTAL OFFICE PMT 0423', 5_000));
    await services.sync.syncConnection(conn);
    const first = await txnByExternal('t1');
    expect(first.linkedDebtAccountId).toBeNull();

    const rule = await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: dental.accountId, pattern: 'Dental Office PMT' });
    expect(rule.statusCode).toBe(201);
    expect(rule.json()).toMatchObject({ userId: alex.id, debtName: 'Dental Plan', field: 'any', pattern: 'Dental Office PMT', amountCents: null, amountToleranceCents: 0 });
    expect((await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: dental.accountId, pattern: 'dental office pmt ' })).statusCode).toBe(409);
    expect((await link(alex, first.id, dental.accountId)).statusCode).toBe(200);
    expect((await debtOf(alex, dental.accountId)).balanceOwedCents).toBe(25_000);

    // Private: nobody else sees it or changes it.
    expect((await call(blair, 'GET', '/api/debt-link-rules')).json()).toEqual([]);
    expect((await call(blair, 'GET', `/api/debt-link-rules?userId=${alex.id}`)).statusCode).toBe(403);
    expect((await call(blair, 'DELETE', `/api/debt-link-rules/${rule.json().id}`)).statusCode).toBe(404);
    expect((await call('apiKey', 'GET', `/api/debt-link-rules?userId=${alex.id}`)).json()).toHaveLength(1);

    bank.txns.push(bankTxn('t2', 'DENTAL OFFICE PMT 0517', 25_000), bankTxn('t3', 'GROCERY OUTLET', 4_000, { category: 'FOOD_AND_DRINK' }));
    const outcome = await services.sync.syncConnection(conn);
    expect(outcome).toMatchObject({ ok: true, linked: 1 });
    expect(await txnByExternal('t2')).toMatchObject({ linkedDebtAccountId: dental.accountId, debtLinkSource: 'rule', debtLinkRuleId: rule.json().id, debtLinkAppliedCents: 25_000 });
    expect((await txnByExternal('t3')).linkedDebtAccountId).toBeNull();
    expect(await debtOf(alex, dental.accountId)).toMatchObject({ balanceOwedCents: 0, paidOff: true, paidThisCycle: true });
    expect((await snapshots(dental.accountId)).map((s) => s.currentCents)).toEqual([30_000, 25_000, 0]);

    // The transactions list says a rule linked it.
    const listed = (await call(alex, 'GET', '/api/transactions?scope=personal')).json() as Array<{ description: string; debtLinkSource: string | null }>;
    expect(listed.find((t) => t.description === 'DENTAL OFFICE PMT 0517')).toMatchObject({ debtLinkSource: 'rule', linkedDebtName: 'Dental Plan' });
  });

  it('saves a rule along with a link in one transaction: both, or neither', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    const first = await purchase(alex, 'DENTAL OFFICE PMT 0423', 5_000);
    const res = await link(alex, first.id, dental.accountId, { rule: { pattern: 'DENTAL OFFICE PMT', amountCents: 5_000, amountToleranceCents: 20_000 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ linkedDebtAccountId: dental.accountId });
    expect((await call(alex, 'GET', '/api/debt-link-rules')).json()).toMatchObject([
      { debtAccountId: dental.accountId, pattern: 'DENTAL OFFICE PMT', field: 'any', amountCents: 5_000, amountToleranceCents: 20_000 },
    ]);

    // A duplicate rule refuses the whole request: the payment stays unlinked and the balance as it was.
    const second = await purchase(alex, 'DENTAL OFFICE PMT 0517', 5_000);
    const dup = await link(alex, second.id, dental.accountId, { rule: { pattern: 'dental office pmt' } });
    expect(dup.statusCode).toBe(409);
    expect((await db.transaction.findUniqueOrThrow({ where: { id: second.id } })).linkedDebtAccountId).toBeNull();
    expect((await debtOf(alex, dental.accountId)).balanceOwedCents).toBe(25_000);
    // Unlinking can't carry a rule.
    expect((await link(alex, second.id, null, { rule: { pattern: 'X' } })).statusCode).toBe(400);
  });

  it('only links amounts within the tolerance, and never relinks a payment unlinked by hand', async () => {
    const car = await manualDebt(alex, 'Old Car Loan', 200_000, 15_000);
    const conn = await linkBank(alex.id);
    await services.sync.syncConnection(conn);
    const rule = await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: car.accountId, pattern: 'AUTO LOAN', field: 'description', amountCents: 15_000, amountToleranceCents: 1_000 });
    expect(rule.statusCode).toBe(201);

    bank.txns.push(bankTxn('a1', 'AUTO LOAN PMT', 15_500), bankTxn('a2', 'AUTO LOAN PMT', 30_000), bankTxn('a3', 'AUTO LOAN PMT', 14_000, { pending: true }));
    expect(await services.sync.syncConnection(conn)).toMatchObject({ linked: 1 });
    expect((await txnByExternal('a1')).linkedDebtAccountId).toBe(car.accountId);
    expect((await txnByExternal('a2')).linkedDebtAccountId).toBeNull();
    expect((await txnByExternal('a3')).linkedDebtAccountId).toBeNull(); // pending: it may come back under a new id
    expect((await debtOf(alex, car.accountId)).balanceOwedCents).toBe(184_500);

    // Unlinked by hand: a resync of the same transaction (Plaid "modified") leaves it alone.
    const a1 = await txnByExternal('a1');
    await link(alex, a1.id, null);
    bank.txns.push({ ...bank.txns[0]!, description: 'AUTO LOAN PMT (posted)' });
    expect(await services.sync.syncConnection(conn)).toMatchObject({ linked: 0 });
    expect((await txnByExternal('a1')).linkedDebtAccountId).toBeNull();
    expect((await debtOf(alex, car.accountId)).balanceOwedCents).toBe(200_000);

    // Rules can be changed and deleted by their owner.
    const patched = await call(alex, 'PATCH', `/api/debt-link-rules/${rule.json().id}`, { amountCents: null });
    expect(patched.json()).toMatchObject({ amountCents: null });
    expect((await call(alex, 'DELETE', `/api/debt-link-rules/${rule.json().id}`)).statusCode).toBe(204);
    expect((await call(alex, 'GET', '/api/debt-link-rules')).json()).toEqual([]);
  });

  it('puts the balance back when the bank removes a linked payment', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    const conn = await linkBank(alex.id);
    await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: dental.accountId, pattern: 'DENTAL' });
    bank.txns.push(bankTxn('d1', 'DENTAL PMT', 10_000));
    await services.sync.syncConnection(conn);
    expect((await debtOf(alex, dental.accountId)).balanceOwedCents).toBe(20_000);

    bank.removed = ['d1'];
    expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true, removed: 1 });
    expect((await debtOf(alex, dental.accountId)).balanceOwedCents).toBe(30_000);
  });

  it('keeps a hand-made link when the pending payment posts, taking the posted amount off the balance once', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    const conn = await linkBank(alex.id);
    const owed = async () => (await debtOf(alex, dental.accountId)).balanceOwedCents;
    bank.txns.push(bankTxn('p1', 'DENTAL PMT', 10_000, { pending: true }), bankTxn('p2', 'DENTAL PMT', 5_000, { pending: true }));
    await services.sync.syncConnection(conn);
    const pending = await txnByExternal('p1');
    await link(alex, pending.id, dental.accountId);
    await link(alex, (await txnByExternal('p2')).id, dental.accountId);
    expect(await owed()).toBe(15_000);

    // One posts for more than the hold, the other for less.
    const posted = [bankTxn('d1', 'DENTAL PMT', 12_000, { pendingExternalId: 'p1' }), bankTxn('d2', 'DENTAL PMT', 4_000, { pendingExternalId: 'p2' })];
    for (const run of ['first', 'replayed']) {
      bank.txns.push(...posted);
      bank.removed = ['p1', 'p2'];
      expect(await services.sync.syncConnection(conn), run).toMatchObject({ ok: true, linked: 0 });
      expect(await owed(), run).toBe(14_000);
      expect(await txnByExternal('d1'), run).toMatchObject({ id: pending.id, linkedDebtAccountId: dental.accountId, debtLinkSource: 'user', debtLinkAppliedCents: 12_000 });
      expect(await txnByExternal('d2'), run).toMatchObject({ linkedDebtAccountId: dental.accountId, debtLinkAppliedCents: 4_000 });
      // Added, two links, two corrections: a replay appends nothing.
      expect((await snapshots(dental.accountId)).at(-1), run).toEqual({ currentCents: 14_000 });
      expect(await snapshots(dental.accountId), run).toHaveLength(5);
    }

    await link(alex, pending.id, null);
    expect(await owed()).toBe(26_000); // unlinking puts back what the posted payment took off
  });

  it('moves the balance when the bank changes the amount of a linked payment, keeping the link', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 100_000, 10_000);
    const conn = await linkBank(alex.id);
    const rule = await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: dental.accountId, pattern: 'DENTAL' });
    bank.txns.push(bankTxn('d1', 'DENTAL PMT', 10_000));
    await services.sync.syncConnection(conn);
    const before = await txnByExternal('d1');

    // Raised, sent again unchanged (no new snapshot), then lowered.
    for (const [amountCents, owed, snapshotCount] of [[15_000, 85_000, 3], [15_000, 85_000, 3], [4_000, 96_000, 4]] as const) {
      bank.txns.push(bankTxn('d1', 'DENTAL PMT', amountCents));
      expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true, linked: 0 });
      expect((await debtOf(alex, dental.accountId)).balanceOwedCents).toBe(owed);
      expect(await snapshots(dental.accountId)).toHaveLength(snapshotCount);
      expect(await txnByExternal('d1')).toMatchObject({
        id: before.id, amountCents, linkedDebtAccountId: dental.accountId, debtLinkSource: 'rule', debtLinkRuleId: rule.json().id,
        debtLinkAppliedCents: amountCents, debtLinkedAt: before.debtLinkedAt,
      });
    }
  });

  it('never takes a manual balance below 0 when a linked payment posts for more', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 11_000, 10_000);
    const conn = await linkBank(alex.id);
    bank.txns.push(bankTxn('p1', 'DENTAL PMT', 10_000, { pending: true }));
    await services.sync.syncConnection(conn);
    await link(alex, (await txnByExternal('p1')).id, dental.accountId);

    bank.txns.push(bankTxn('d1', 'DENTAL PMT', 12_000, { pendingExternalId: 'p1' }));
    bank.removed = ['p1'];
    await services.sync.syncConnection(conn);
    expect(await txnByExternal('d1')).toMatchObject({ debtLinkAppliedCents: 11_000 });
    expect(await debtOf(alex, dental.accountId)).toMatchObject({ balanceOwedCents: 0, paidOff: true });
  });

  it('unlinks a linked pending payment that posts as money in', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    const conn = await linkBank(alex.id);
    bank.txns.push(bankTxn('p1', 'DENTAL PMT', 10_000, { pending: true }));
    await services.sync.syncConnection(conn);
    await link(alex, (await txnByExternal('p1')).id, dental.accountId);

    bank.txns.push(bankTxn('d1', 'DENTAL PMT', -10_000, { pendingExternalId: 'p1' }));
    bank.removed = ['p1'];
    await services.sync.syncConnection(conn);
    expect(await txnByExternal('d1')).toMatchObject({ linkedDebtAccountId: null, debtLinkAppliedCents: null });
    expect((await debtOf(alex, dental.accountId)).balanceOwedCents).toBe(30_000);
  });

  it('does not let a rule relink a payment that was unlinked by hand while it was pending', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    const conn = await linkBank(alex.id);
    await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: dental.accountId, pattern: 'DENTAL' });
    bank.txns.push(bankTxn('p1', 'DENTAL PMT', 10_000, { pending: true }));
    await services.sync.syncConnection(conn);
    await link(alex, (await txnByExternal('p1')).id, null);

    bank.txns.push(bankTxn('d1', 'DENTAL PMT', 10_000, { pendingExternalId: 'p1' }));
    bank.removed = ['p1'];
    expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true, linked: 0 });
    expect(await txnByExternal('d1')).toMatchObject({ linkedDebtAccountId: null, debtLinkSource: 'user' });
    expect((await debtOf(alex, dental.accountId)).balanceOwedCents).toBe(30_000);
  });

  it('links old payments a new bank imports without taking them off a balance typed in later', async () => {
    const irs = await manualDebt(alex, 'IRS plan', 90_000, 10_000);
    const rule = await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: irs.accountId, pattern: 'IRS' });
    const conn = await linkBank(alex.id);
    bank.txns.push(
      bankTxn('i1', 'IRS USATAXPYMT', 10_000, { date: '2025-01-15' }),
      bankTxn('i2', 'IRS USATAXPYMT', 10_000, { date: '2026-12-16' }), // the day before the debt was added
      bankTxn('i3', 'IRS USATAXPYMT', 10_000, { date: '2026-12-17' }), // the day it was added: counts
    );
    expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true, linked: 3 });
    for (const old of ['i1', 'i2']) {
      expect(await txnByExternal(old), old).toMatchObject({ linkedDebtAccountId: irs.accountId, debtLinkSource: 'rule', debtLinkRuleId: rule.json().id, debtLinkAppliedCents: null });
    }
    expect(await txnByExternal('i3')).toMatchObject({ debtLinkAppliedCents: 10_000 });
    expect((await debtOf(alex, irs.accountId)).balanceOwedCents).toBe(80_000);
    expect((await snapshots(irs.accountId)).map((s) => s.currentCents)).toEqual([90_000, 80_000]);

    // Unlinking one by hand puts nothing back; linking it again by hand takes it off, as for any payment.
    const old = await txnByExternal('i1');
    await link(alex, old.id, null);
    expect((await debtOf(alex, irs.accountId)).balanceOwedCents).toBe(80_000);
    await link(alex, old.id, irs.accountId);
    expect((await debtOf(alex, irs.accountId)).balanceOwedCents).toBe(70_000);
  });

  it('still takes nothing off for an old payment when its amount changes', async () => {
    const irs = await manualDebt(alex, 'IRS plan', 90_000, 10_000);
    const conn = await linkBank(alex.id);
    await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: irs.accountId, pattern: 'IRS' });
    bank.txns.push(bankTxn('i1', 'IRS USATAXPYMT', 10_000, { date: '2025-01-15' }));
    await services.sync.syncConnection(conn);

    for (const amountCents of [15_000, 5_000]) {
      bank.txns.push(bankTxn('i1', 'IRS USATAXPYMT', amountCents, { date: '2025-01-15' }));
      await services.sync.syncConnection(conn);
      expect(await txnByExternal('i1')).toMatchObject({ amountCents, linkedDebtAccountId: irs.accountId, debtLinkAppliedCents: null });
      expect((await debtOf(alex, irs.accountId)).balanceOwedCents).toBe(90_000);
    }
  });

  it('does not take payments off a second time when their bank is removed and added again', async () => {
    const irs = await manualDebt(alex, 'IRS plan', 90_000, 10_000);
    const owed = async () => (await debtOf(alex, irs.accountId)).balanceOwedCents;
    await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: irs.accountId, pattern: 'IRS' });
    vi.setSystemTime(new Date(2026, 11, 27, 12, 0, 0));
    const history = (item: string) => [
      bankTxn(`${item}-old`, 'IRS USATAXPYMT', 10_000, { date: '2025-01-15' }),
      bankTxn(`${item}-a`, 'IRS USATAXPYMT', 10_000, { date: '2026-12-20' }),
      bankTxn(`${item}-b`, 'IRS USATAXPYMT', 10_000, { date: '2026-12-20' }), // two alike on one day
    ];
    let conn = await linkBank(alex.id);
    bank.txns = history('first');
    await services.sync.syncConnection(conn);
    expect(await owed()).toBe(70_000);

    // Twice over; the bank gives every transaction a new id each time.
    for (const item of ['second', 'third']) {
      expect((await call(alex, 'DELETE', `/api/connections/${conn}`)).statusCode, item).toBe(204);
      expect(await owed(), item).toBe(70_000);
      conn = await linkBank(alex.id);
      bank.txns = history(item);
      expect(await services.sync.syncConnection(conn), item).toMatchObject({ ok: true, linked: 3 });
      expect(await owed(), item).toBe(70_000);
      expect(await txnByExternal(`${item}-old`), item).toMatchObject({ debtLinkAppliedCents: null });
      expect(await txnByExternal(`${item}-a`), item).toMatchObject({ debtLinkAppliedCents: 10_000 });
    }

    // A payment made since is new, and unlinking a re-imported one puts back what it took off.
    bank.txns.push(bankTxn('new', 'IRS USATAXPYMT', 10_000, { date: '2026-12-27' }));
    await services.sync.syncConnection(conn);
    expect(await owed()).toBe(60_000);
    await link(alex, (await txnByExternal('third-a')).id, null);
    expect(await owed()).toBe(70_000);
  });

  describe('after a new balance is typed in', () => {
    const edit = async (accountId: string, changes: object) =>
      expect((await call(alex, 'PATCH', `/api/accounts/${accountId}/manual-debt`, { userId: alex.id, ...changes })).statusCode).toBe(200);
    const on = (month: number, day: number) => vi.setSystemTime(new Date(2026, month - 1, day, 12, 0, 0));

    async function irsWithRule() {
      const irs = await manualDebt(alex, 'IRS plan', 90_000, 10_000);
      await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: irs.accountId, pattern: 'IRS' });
      return { id: irs.accountId, owed: async () => (await debtOf(alex, irs.accountId)).balanceOwedCents };
    }

    it('links payments dated before that day without taking them off, even one that syncs late', async () => {
      const irs = await irsWithRule();
      on(12, 27);
      await edit(irs.id, { balanceCents: 40_000 });
      const conn = await linkBank(alex.id);
      bank.txns.push(
        bankTxn('i1', 'IRS USATAXPYMT', 10_000, { date: '2026-12-18' }),
        bankTxn('i2', 'IRS USATAXPYMT', 10_000, { date: '2026-12-26' }), // the day before the correction
        bankTxn('i3', 'IRS USATAXPYMT', 10_000, { date: '2026-12-27' }), // the day of the correction: counts
      );
      expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true, linked: 3 });
      expect(await txnByExternal('i1')).toMatchObject({ linkedDebtAccountId: irs.id, debtLinkAppliedCents: null });
      expect(await txnByExternal('i2')).toMatchObject({ linkedDebtAccountId: irs.id, debtLinkAppliedCents: null });
      expect(await txnByExternal('i3')).toMatchObject({ linkedDebtAccountId: irs.id, debtLinkAppliedCents: 10_000 });
      expect(await irs.owed()).toBe(30_000);
    });

    it('counts the same balance typed in again as a new cutoff', async () => {
      const irs = await irsWithRule();
      on(12, 27);
      await edit(irs.id, { balanceCents: 90_000 });
      const conn = await linkBank(alex.id);
      bank.txns.push(bankTxn('i1', 'IRS USATAXPYMT', 10_000, { date: '2026-12-18' }));
      await services.sync.syncConnection(conn);
      expect(await irs.owed()).toBe(90_000);
    });

    it('keeps the cutoff when only the name or limit changes, or a payment is linked', async () => {
      const irs = await irsWithRule();
      on(12, 27);
      await edit(irs.id, { name: 'IRS payment plan' });
      await edit(irs.id, { creditLimitCents: 100_000 });
      await link(alex, (await purchase(alex, 'Check to the tax office', 5_000)).id, irs.id);
      const conn = await linkBank(alex.id);
      bank.txns.push(bankTxn('i1', 'IRS USATAXPYMT', 10_000, { date: '2026-12-18' }));
      await services.sync.syncConnection(conn);
      expect(await txnByExternal('i1')).toMatchObject({ debtLinkAppliedCents: 10_000 });
      expect(await irs.owed()).toBe(75_000);
    });

    it('keeps the typed balance when the bank is added again or sends an earlier payment under a new id', async () => {
      const irs = await irsWithRule();
      on(12, 22);
      let conn = await linkBank(alex.id);
      bank.txns = [bankTxn('a1', 'IRS USATAXPYMT', 10_000, { date: '2026-12-20' })];
      await services.sync.syncConnection(conn);
      expect(await irs.owed()).toBe(80_000);
      on(12, 27);
      await edit(irs.id, { balanceCents: 40_000 });

      await call(alex, 'DELETE', `/api/connections/${conn}`);
      conn = await linkBank(alex.id);
      bank.txns = [bankTxn('b1', 'IRS USATAXPYMT', 10_000, { date: '2026-12-20' })];
      await services.sync.syncConnection(conn);
      expect(await txnByExternal('b1')).toMatchObject({ linkedDebtAccountId: irs.id, debtLinkAppliedCents: 10_000 });
      expect(await db.removedDebtPayment.count({ where: { debtAccountId: irs.id } })).toBe(0);
      expect(await irs.owed()).toBe(40_000);

      bank.txns.push(bankTxn('b2', 'IRS USATAXPYMT', 10_000, { date: '2026-12-20' }));
      bank.removed = ['b1'];
      expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true, linked: 1, removed: 1 });
      expect(await txnByExternal('b2')).toMatchObject({ linkedDebtAccountId: irs.id, debtLinkAppliedCents: null });
      expect(await irs.owed()).toBe(40_000);
    });

    it.each([
      ['unlinked by hand', null],
      ['changed to a higher amount by the bank', 15_000],
      ['changed to a lower amount by the bank', 4_000],
    ])('keeps the typed balance when a re-imported payment whose link was confirmed by hand is %s', async (_name, amountCents) => {
      const { irs, connectionId } = await correctedAfter('rule');
      await call(alex, 'DELETE', `/api/connections/${connectionId}`);
      const conn = await linkBank(alex.id);
      bank.txns = [bankTxn('again', 'IRS USATAXPYMT', 10_000, { date: '2026-12-18' })];
      await services.sync.syncConnection(conn);
      const { id: paymentId } = await txnByExternal('again');
      expect((await link(alex, paymentId, irs.id)).statusCode).toBe(200);
      expect(await txnByExternal('again')).toMatchObject({ linkedDebtAccountId: irs.id, debtLinkSource: 'user' });
      expect(await irs.owed()).toBe(40_000);

      if (amountCents === null) {
        expect((await link(alex, paymentId, null)).statusCode).toBe(200);
      } else {
        bank.txns.push(bankTxn('again', 'IRS USATAXPYMT', amountCents, { date: '2026-12-18' }));
        expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true });
        expect(await txnByExternal('again')).toMatchObject({ amountCents, linkedDebtAccountId: irs.id });
      }
      expect(await irs.owed()).toBe(40_000);
    });

    it('still puts back a payment linked by hand after the correction when that link is confirmed again', async () => {
      const { irs, paymentId } = await correctedAfter('rule');
      await link(alex, paymentId, null);
      await link(alex, paymentId, irs.id);
      await link(alex, paymentId, irs.id);
      expect(await irs.owed()).toBe(30_000);
      await link(alex, paymentId, null);
      expect(await irs.owed()).toBe(40_000);
    });

    it('puts back an earlier payment linked by hand since then when the bank removes it', async () => {
      const irs = await irsWithRule();
      on(12, 27);
      await edit(irs.id, { balanceCents: 40_000 });
      const conn = await linkBank(alex.id);
      bank.txns.push(bankTxn('i1', 'IRS USATAXPYMT', 10_000, { date: '2026-12-26' }));
      await services.sync.syncConnection(conn);
      const payment = await txnByExternal('i1');
      await link(alex, payment.id, null);
      await link(alex, payment.id, irs.id);
      expect(await irs.owed()).toBe(30_000);
      bank.removed = ['i1'];
      await services.sync.syncConnection(conn);
      expect(await irs.owed()).toBe(40_000);
    });

    /** A $100 payment dated Dec 18 comes off the $900 balance that day; on Dec 27 the owner types in $400. */
    async function correctedAfter(how: 'user' | 'rule', over: Partial<NormalizedTransaction> = {}) {
      const irs = await irsWithRule();
      on(12, 18);
      const conn = await linkBank(alex.id);
      bank.txns.push(bankTxn('i1', how === 'rule' ? 'IRS USATAXPYMT' : 'Check 101', 10_000, { date: '2026-12-18', ...over }));
      await services.sync.syncConnection(conn);
      const { id: paymentId } = await txnByExternal('i1');
      if (how === 'user') await link(alex, paymentId, irs.id);
      expect(await irs.owed()).toBe(80_000);
      on(12, 27);
      await edit(irs.id, { balanceCents: 40_000 });
      const resend = async (changes: Partial<NormalizedTransaction>) => {
        bank.txns.push({ ...bank.txns.at(-1)!, ...changes });
        expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true });
      };
      return { irs, paymentId, connectionId: conn, resend };
    }

    it.each(['user', 'rule'] as const)('keeps the typed balance when an earlier payment (linked by %s) is unlinked by hand', async (how) => {
      const { irs, paymentId } = await correctedAfter(how);
      expect((await link(alex, paymentId, null)).statusCode).toBe(200);
      expect(await txnByExternal('i1')).toMatchObject({ linkedDebtAccountId: null, debtLinkSource: 'user', debtLinkAppliedCents: null });
      expect(await irs.owed()).toBe(40_000);
      expect((await snapshots(irs.id)).map((s) => s.currentCents)).toEqual([90_000, 80_000, 40_000]);
    });

    it('keeps the typed balance when an earlier payment still pending is unlinked by hand', async () => {
      const { irs, paymentId } = await correctedAfter('user', { pending: true });
      await link(alex, paymentId, null);
      expect(await irs.owed()).toBe(40_000);
    });

    it('keeps the typed balance when an earlier payment moves to another debt, which it comes off', async () => {
      const { irs, paymentId } = await correctedAfter('user');
      const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
      await link(alex, paymentId, dental.accountId);
      expect(await irs.owed()).toBe(40_000);
      expect((await debtOf(alex, dental.accountId)).balanceOwedCents).toBe(20_000);
    });

    it('keeps the typed balance when an earlier payment logged by hand is deleted', async () => {
      const irs = await irsWithRule();
      const payment = await purchase(alex, 'Check to the tax office', 5_000);
      await link(alex, payment.id, irs.id);
      on(12, 27);
      await edit(irs.id, { balanceCents: 40_000 });
      expect((await call(alex, 'DELETE', `/api/transactions/${payment.id}`)).statusCode).toBeLessThan(300);
      expect(await irs.owed()).toBe(40_000);
    });

    it.each(['user', 'rule'] as const)('keeps the typed balance when the bank changes the amount of an earlier payment (linked by %s)', async (how) => {
      const { irs, resend } = await correctedAfter(how);
      for (const amountCents of [15_000, 4_000]) {
        await resend({ amountCents });
        expect(await txnByExternal('i1')).toMatchObject({ amountCents, linkedDebtAccountId: irs.id });
        expect(await irs.owed()).toBe(40_000);
      }
      await resend({ amountCents: -4_000 }); // no longer a payment
      expect(await txnByExternal('i1')).toMatchObject({ linkedDebtAccountId: null });
      expect(await irs.owed()).toBe(40_000);
    });

    it.each([
      ['before the correction leaves the typed balance alone', '2026-12-26', 40_000],
      ['after it moves the balance by the difference', '2026-12-28', 38_000],
    ])('a linked pending payment that posts for more, dated %s', async (_name, date, owed) => {
      const { irs, resend } = await correctedAfter('user', { pending: true });
      on(12, 29);
      await resend({ externalId: 'posted', pendingExternalId: 'i1', pending: false, amountCents: 12_000, date });
      expect(await txnByExternal('posted')).toMatchObject({ linkedDebtAccountId: irs.id });
      expect(await irs.owed()).toBe(owed);
    });

    it('still moves the balance for an earlier payment linked by hand after the correction', async () => {
      const { irs, paymentId, resend } = await correctedAfter('user');
      await link(alex, paymentId, null);
      await link(alex, paymentId, irs.id);
      expect(await irs.owed()).toBe(30_000);
      await resend({ amountCents: 15_000 });
      expect(await irs.owed()).toBe(25_000);
      await link(alex, paymentId, null);
      expect(await irs.owed()).toBe(40_000);
    });
  });

  it('refuses rules for debts that are not the owner’s', async () => {
    const blairDebt = await manualDebt(blair, 'Blair Loan', 50_000, 5_000, { isShared: true });
    expect((await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: blairDebt.accountId, pattern: 'LOAN' })).statusCode).toBe(404);
    expect((await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: blairDebt.accountId, pattern: '  ' })).statusCode).toBe(400);
    expect((await call('apiKey', 'POST', '/api/debt-link-rules', { debtAccountId: blairDebt.accountId, pattern: 'LOAN' })).statusCode).toBe(400);
  });

  it('keeps the existing payment-match text working alongside links', async () => {
    const irs = await manualDebt(alex, 'IRS plan', 600_000, 50_000, { paymentMatch: 'IRS USATAXPYMT' });
    const conn = await linkBank(alex.id);
    bank.txns.push(bankTxn('irs', 'IRS USATAXPYMT 0099', 50_000, { category: 'GOVERNMENT_AND_NON_PROFIT' }));
    await services.sync.syncConnection(conn);
    const listed = (await call(alex, 'GET', '/api/transactions?scope=personal')).json() as Array<{ description: string; spendingExclusion: string | null; linkedDebtAccountId: string | null }>;
    // Matched by text, it is a debt payment that doesn't count as spending, without being linked.
    expect(listed.find((t) => t.description === 'IRS USATAXPYMT 0099')).toMatchObject({ spendingExclusion: 'debtPayment', linkedDebtAccountId: null });
    expect((await debtOf(alex, irs.accountId)).balanceOwedCents).toBe(600_000);
  });
});

describe('Paid off and the Debt Payoff plan', () => {
  it('rolls a paid-off debt’s minimum to the next target in the active strategy', async () => {
    const dental = await manualDebt(alex, 'Dental Plan', 30_000, 10_000);
    await manualDebt(alex, 'Old Car Loan', 200_000, 15_000, { aprBps: 500 });
    await call(alex, 'PUT', '/api/payoff-plan/strategy', { strategyId: 'snowball' });
    await call(alex, 'PUT', '/api/payoff-plan/extra', { extraOverrideCents: 0 });
    type PlanDebt = { name: string; recommendedPaymentCents: number; paidOff: boolean; paidThisCycle: boolean; minimumRollsTo: { name: string } | null };
    const plan = async () => (await call(alex, 'GET', '/api/payoff-plan?scope=personal')).json() as { monthlyBudgetCents: number; rolledOverMinimumsCents: number; debts: PlanDebt[] };
    const row = (p: Awaited<ReturnType<typeof plan>>, name: string) => p.debts.find((d) => d.name === name)!;

    let p = await plan();
    expect(row(p, 'Old Car Loan').recommendedPaymentCents).toBe(15_000);
    expect(p.rolledOverMinimumsCents).toBe(0);

    const first = await purchase(alex, 'Check to Dental Office', 10_000);
    await link(alex, first.id, dental.accountId);
    p = await plan();
    expect(row(p, 'Dental Plan')).toMatchObject({ paidThisCycle: true, paidOff: false });

    const last = await purchase(alex, 'Dental final', 20_000);
    await link(alex, last.id, dental.accountId);
    p = await plan();
    expect(row(p, 'Dental Plan')).toMatchObject({ paidOff: true, recommendedPaymentCents: 0, minimumRollsTo: { name: 'Old Car Loan' } });
    expect(p.rolledOverMinimumsCents).toBe(10_000);
    expect(p.monthlyBudgetCents).toBe(25_000);
    expect(row(p, 'Old Car Loan').recommendedPaymentCents).toBe(25_000);

    // Owing again (the last payment unlinked): the minimum goes back to it.
    await link(alex, last.id, null);
    p = await plan();
    expect(row(p, 'Dental Plan')).toMatchObject({ paidOff: false, minimumRollsTo: null, recommendedPaymentCents: 10_000 });
    expect(row(p, 'Old Car Loan').recommendedPaymentCents).toBe(15_000);
  });
});

describe('Charges on a card are not payments to that card', () => {
  const cardTxn = (externalId: string, description: string, amountCents: number, over: Partial<NormalizedTransaction> = {}) =>
    bankTxn(externalId, description, amountCents, { accountExternalId: 'apple', category: 'GENERAL_MERCHANDISE', ...over });

  /** Alex's bank with a checking account, an Apple Card ($80 minimum) and a Visa. */
  async function cards() {
    const checking = bank.fetchAccounts.bind(bank);
    const card = (externalId: string, name: string): NormalizedAccount => ({
      externalId, name, officialName: null, mask: null, type: 'credit', subtype: 'credit card', currency: 'USD', isClosed: false,
      currentBalanceCents: 200_000, availableBalanceCents: null, creditLimitCents: 500_000, apyBps: null, supportsTransactions: true,
    });
    bank.fetchAccounts = async () => [...(await checking()), card('apple', 'Apple Card'), card('visa', 'Visa')];
    const conn = await linkBank(alex.id);
    expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true });
    const idOf = async (externalId: string) => (await db.account.findFirstOrThrow({ where: { connectionId: conn, externalId } })).id;
    const ids = { conn, apple: await idOf('apple'), visa: await idOf('visa') };
    await db.manualDebtTerms.create({ data: { accountId: ids.apple, minimumPaymentCents: 8_000 } });
    return ids;
  }
  const paid = async (accountId: string) => {
    const { paidThisCycleCents, paidThisCycle } = await debtOf(alex, accountId);
    return { paidThisCycleCents, paidThisCycle };
  };
  const listed = async (id: string) =>
    ((await call(alex, 'GET', '/api/transactions?scope=personal')).json() as Array<Record<string, unknown> & { id: string }>).find((t) => t.id === id)!;

  it('tells a charge from a payment', () => {
    expect(paymentCents({ amountCents: 99_900, accountId: 'card' }, 'card')).toBeNull();
    expect(paymentCents({ amountCents: -99_900, accountId: 'card' }, 'card')).toBe(99_900);
    expect(paymentCents({ amountCents: 99_900, accountId: 'other_card' }, 'card')).toBe(99_900);
    const rule = { id: 'r', field: 'any', patternKey: 'apple', amountCents: null, amountToleranceCents: 0, createdAt: new Date(0), debtAccountId: 'card' };
    const tx = { description: 'APPLE STORE', merchantName: 'Apple', amountCents: 99_900, accountId: 'card' };
    expect(debtLinkRuleMatches(rule, tx)).toBe(false);
    expect(debtLinkRuleMatches(rule, { ...tx, amountCents: -99_900 })).toBe(true);
    expect(debtLinkRuleMatches(rule, { ...tx, accountId: 'chk' })).toBe(true);
    // The rule that can't apply doesn't hide one that can.
    expect(pickDebtLinkRule([rule, { ...rule, id: 's', patternKey: 'app', debtAccountId: 'loan' }], tx)?.id).toBe('s');
  });

  it('never links a purchase by rule to the card it is on, but links payments to it from either side', async () => {
    const { conn, apple } = await cards();
    const shopping = (await call(alex, 'POST', '/api/category-targets', { name: 'Shopping', cadence: 'monthly', amountCents: 200_000 })).json() as { id: string };
    expect((await call(alex, 'POST', '/api/categorization-rules', { categoryTargetId: shopping.id, pattern: 'APPLE STORE' })).statusCode).toBe(201);
    expect((await call(alex, 'POST', '/api/debt-link-rules', { debtAccountId: apple, pattern: 'apple' })).statusCode).toBe(201);

    bank.txns.push(cardTxn('buy', 'APPLE STORE', 99_900));
    expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true, linked: 0, categorized: 1 });
    expect(await txnByExternal('buy')).toMatchObject({ linkedDebtAccountId: null, debtLinkSource: null, categoryTargetId: shopping.id });
    expect(await paid(apple)).toEqual({ paidThisCycleCents: 0, paidThisCycle: false });

    bank.txns.push(cardTxn('received', 'APPLE CARD PAYMENT THANK YOU', -3_000));
    expect(await services.sync.syncConnection(conn)).toMatchObject({ linked: 1 });
    expect(await paid(apple)).toEqual({ paidThisCycleCents: 3_000, paidThisCycle: false });
    bank.txns.push(bankTxn('sent', 'APPLE CARD GSBANK', 6_000), cardTxn('transfer', 'APPLE CARD BALANCE TRANSFER', 1_000, { accountExternalId: 'visa' }));
    expect(await services.sync.syncConnection(conn)).toMatchObject({ linked: 2 });
    expect(await paid(apple)).toEqual({ paidThisCycleCents: 10_000, paidThisCycle: true });
  });

  it('refuses such a link by hand, saving no rule either, and still links the charge to another debt', async () => {
    const { conn, apple, visa } = await cards();
    bank.txns.push(cardTxn('buy', 'APPLE STORE', 99_900), cardTxn('received', 'PAYMENT THANK YOU', -8_000));
    await services.sync.syncConnection(conn);
    const buy = await txnByExternal('buy');

    const refused = await link(alex, buy.id, apple, { rule: { pattern: 'APPLE STORE' } });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatch(/charge on that debt, not a payment to it/i);
    expect((await call(alex, 'GET', '/api/debt-link-rules')).json()).toEqual([]);
    expect(await txnByExternal('buy')).toMatchObject({ linkedDebtAccountId: null, debtLinkSource: null });

    expect((await link(alex, (await txnByExternal('received')).id, apple)).statusCode).toBe(200);
    expect(await paid(apple)).toEqual({ paidThisCycleCents: 8_000, paidThisCycle: true });
    // From this card to another debt is a payment (a balance transfer).
    expect((await link(alex, buy.id, visa)).statusCode).toBe(200);
    expect((await debtOf(alex, visa)).paidThisCycleCents).toBe(99_900);
  });

  it('ignores such a link an older version saved, and the next sync clears it without touching real ones', async () => {
    const { conn, apple } = await cards();
    const shopping = (await call(alex, 'POST', '/api/category-targets', { name: 'Shopping', cadence: 'monthly', amountCents: 200_000 })).json() as { id: string };
    bank.txns.push(cardTxn('buy', 'APPLE STORE', 99_900), cardTxn('received', 'PAYMENT THANK YOU', -3_000), bankTxn('sent', 'GSBANK', 2_000));
    await services.sync.syncConnection(conn);
    await db.transaction.updateMany({
      where: { externalId: { in: ['buy', 'received', 'sent'] } },
      data: { linkedDebtAccountId: apple, debtLinkSource: 'user', debtLinkedAt: new Date(), debtLinkAppliedCents: 0 },
    });
    const buy = await txnByExternal('buy');
    const spent = async () =>
      ((await call(alex, 'GET', '/api/spending/summary?scope=personal&asOf=2026-12-17')).json().targets as Array<{ id: string; spentCents: number }>).find((t) => t.id === shopping.id)!.spentCents;

    const check = async () => {
      expect(await listed(buy.id)).toMatchObject({ linkedDebtAccountId: null, linkedDebtName: null, debtLinkSource: null, spendingExclusion: null });
      expect(await paid(apple)).toEqual({ paidThisCycleCents: 5_000, paidThisCycle: false });
      expect(await spent()).toBe(99_900);
    };
    // Before any sync: the purchase can be filed and counts.
    expect((await call(alex, 'PUT', `/api/transactions/${buy.id}/categorization`, { categoryTargetId: shopping.id })).statusCode).toBe(200);
    await check();
    expect((await txnByExternal('buy')).linkedDebtAccountId).toBe(apple);

    expect(await services.sync.syncConnection(conn)).toMatchObject({ ok: true });
    await check();
    expect(await txnByExternal('buy')).toMatchObject({ amountCents: 99_900, linkedDebtAccountId: null, debtLinkSource: null, debtLinkAppliedCents: null, categoryTargetId: shopping.id });
    expect((await txnByExternal('received')).linkedDebtAccountId).toBe(apple);
    expect((await txnByExternal('sent')).linkedDebtAccountId).toBe(apple);
  });
});

describe('A payment linked on both sides', () => {
  const out = (date: string, amountCents = 5_000, accountId: string | null = 'chk') => ({ date, amountCents, accountId });
  const back = (date: string, cents = 5_000) => ({ date, amountCents: -cents, accountId: 'card' });
  const dates = (...rows: Parameters<typeof linkedPayments>[0][number][]) => {
    const found = linkedPayments(rows, 'card');
    // The same answer whatever order the rows come in.
    expect(linkedPayments([...rows].reverse(), 'card')).toEqual(found);
    return found.map((p) => p.date);
  };

  it('counts once, whichever side is dated first and wherever the money came from', () => {
    expect(linkedPayments([out('2026-12-10'), back('2026-12-12')], 'card')).toEqual([{ date: '2026-12-10', cents: 5_000 }]);
    expect(dates(out('2026-12-12'), back('2026-12-10'))).toEqual(['2026-12-10']);
    expect(dates(out('2026-12-10', 5_000, null), back('2026-12-10'))).toEqual(['2026-12-10']);
  });

  it('still counts one side alone, and every real payment of the same amount', () => {
    expect(dates(out('2026-12-10'))).toEqual(['2026-12-10']);
    expect(dates(back('2026-12-10'))).toEqual(['2026-12-10']);
    expect(dates(out('2026-12-10'), out('2026-12-10'))).toHaveLength(2);
    expect(dates(back('2026-12-10'), back('2026-12-11'))).toHaveLength(2);
    // Two payments, both linked on both sides; then one of them on one side only.
    expect(dates(out('2026-12-10'), back('2026-12-10'), out('2026-12-10'), back('2026-12-10'))).toHaveLength(2);
    expect(dates(out('2026-12-01'), back('2026-12-04'), out('2026-12-05'), back('2026-12-09'))).toEqual(['2026-12-01', '2026-12-05']);
    expect(dates(out('2026-12-01'), out('2026-12-05'), back('2026-12-06'))).toEqual(['2026-12-01', '2026-12-05']);
  });

  it('pairs only the same amount, up to 5 days apart', () => {
    expect(dates(out('2026-12-10'), back('2026-12-15'))).toHaveLength(1);
    expect(dates(out('2026-12-10'), back('2026-12-16'))).toHaveLength(2);
    expect(dates(out('2026-12-10'), back('2026-12-10', 5_001))).toHaveLength(2);
    // Weekly payments, each linked on the other side.
    expect(dates(out('2026-12-01'), back('2026-12-08'))).toHaveLength(2);
  });

  it('gives a payment that straddles a due date to one cycle, the one it was made in', () => {
    const debt = { manualPaymentDueDay: null, minimumPaymentCents: 5_000, balanceOwedCents: 20_000 };
    for (const rows of [[out('2026-12-28'), back('2026-12-30')], [back('2026-12-28'), out('2026-12-30')]]) {
      const pays = linkedPayments(rows, 'card');
      expect(cycleStatus({ ...debt, nextPaymentDueDate: '2026-12-28' }, pays, '2026-12-28')).toMatchObject({ paidThisCycleCents: 5_000, paidThisCycle: true });
      expect(cycleStatus({ ...debt, nextPaymentDueDate: '2027-01-28' }, pays, '2026-12-31')).toMatchObject({ paidThisCycleCents: 0, paidThisCycle: false });
    }
  });

  it('leaves the minimum partly paid in the debts list, until a second real payment', async () => {
    const conn = await linkBank(alex.id);
    const account = (externalId: string, data: object) => db.account.create({ data: { connectionId: conn, userId: alex.id, externalId, name: externalId, ...data } as never });
    const checking = await account('own-chk', { type: 'depository', subtype: 'checking', currentBalanceCents: 100_000 });
    const card = await account('own-card', { type: 'credit', subtype: 'credit card', currentBalanceCents: 90_000, manualDebtTerms: { create: { minimumPaymentCents: 8_000 } } });
    const add = async (accountId: string, amountCents: number, date: string, pending = false) => {
      const row = await db.transaction.create({ data: { userId: alex.id, accountId, externalId: `${accountId}${date}`, amountCents, date, description: 'CARD PAYMENT', pending } });
      expect((await link(alex, row.id, card.id)).statusCode).toBe(200);
    };
    await add(checking.id, 5_000, '2026-12-10', true);
    expect(await debtOf(alex, card.id)).toMatchObject({ paidThisCycleCents: 5_000, paidThisCycle: false });
    await add(card.id, -5_000, '2026-12-11');
    expect(await debtOf(alex, card.id)).toMatchObject({ paidThisCycleCents: 5_000, paidThisCycle: false });
    await add(checking.id, 5_000, '2026-12-14');
    await add(card.id, -5_000, '2026-12-15');
    expect(await debtOf(alex, card.id)).toMatchObject({ paidThisCycleCents: 10_000, paidThisCycle: true });
  });
});
