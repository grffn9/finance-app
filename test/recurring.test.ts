import { createDb } from '../src/db.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import {
  addCadence,
  billStanding,
  type DetectableTransaction,
  detectRecurring,
  dueDatesWithin,
  payeeKey,
  pickSeries,
  scheduleFromOccurrences,
  seriesMatches,
} from '../src/domain/recurring.js';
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
const TODAY = '2026-12-17';

/** One card account whose transactions a test adds between syncs (the cursor is an index). */
class FakeBank implements DataProvider {
  readonly name = 'plaid' as const;
  txns: NormalizedTransaction[] = [];
  removed: string[] = [];
  async fetchAccounts(): Promise<NormalizedAccount[]> {
    return [{
      externalId: 'card', name: 'Everyday Card', officialName: null, mask: '0001', type: 'credit', subtype: 'credit card', currency: 'USD',
      isClosed: false, currentBalanceCents: 30_000, availableBalanceCents: null, creditLimitCents: 500_000, apyBps: null, supportsTransactions: true,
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

/** Signs `username` in and returns their session cookie. */
async function signIn(username: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: `${username}-Pass-123!` } });
  expect(res.statusCode).toBe(200);
  return String(res.headers['set-cookie']).split(';')[0]!;
}

async function member(username: string, displayName: string) {
  const user = await services.auth.createMember({ username, password: `${username}-Pass-123!`, displayName });
  return { id: user.id, cookie: await signIn(username) };
}

async function purchase(who: Who, description: string, amountCents: number, extra: object = {}) {
  const res = await call(who, 'POST', '/api/transactions', { description, amountCents, ...extra });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; recurringSeriesId: string | null; recurringCadence: string | null };
}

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

const card = (externalId: string, description: string, amountCents: number, date: string, over: Partial<NormalizedTransaction> = {}): NormalizedTransaction => ({
  externalId, accountExternalId: 'card', amountCents, currency: 'USD', date, description, merchantName: null,
  category: 'ENTERTAINMENT', categoryDetailed: null, pending: false, ...over,
});

/** The acceptance scenario's history: a monthly subscription a few cents apart, a gym, and a one-off. */
function seedHistory() {
  bank.txns.push(
    card('sp1', 'SPOTIFY USA', 1_199, '2026-09-17'),
    card('sp2', 'SPOTIFY USA', 1_199, '2026-10-17'),
    card('sp3', 'SPOTIFY USA', 1_209, '2026-11-17'),
    card('gym1', 'IRONWORKS GYM', 4_500, '2026-09-24', { category: 'PERSONAL_CARE' }),
    card('gym2', 'IRONWORKS GYM', 4_500, '2026-10-22', { category: 'PERSONAL_CARE' }),
    card('gym3', 'IRONWORKS GYM', 4_500, '2026-11-19', { category: 'PERSONAL_CARE' }),
    card('garden', 'GARDEN CENTER', 8_999, '2026-11-27', { category: 'HOME_IMPROVEMENT' }),
  );
}

type Suggestion = { key: string; payee: string; cadence: string; expectedAmountCents: number; amountToleranceCents: number; occurrences: number; nextDueDate: string };
type Bill = Record<string, unknown> & { id: string; payee: string; paymentStatus: string | null; nextDueDate: string | null; lastPaidDate: string | null };

const suggestionsOf = async (who: Who, query = '') => {
  const res = await call(who, 'GET', `/api/recurring/suggestions${query}`);
  expect(res.statusCode).toBe(200);
  return res.json() as Suggestion[];
};
const billsOf = async (who: Who, query = '') => {
  const res = await call(who, 'GET', `/api/recurring${query}`);
  expect(res.statusCode).toBe(200);
  return res.json() as Bill[];
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0)); // Thu Dec 17, 2026
  await db.user.deleteMany();
  bank = new FakeBank();
  const providers = { plaid: {}, get: () => bank } as unknown as Providers;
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

describe('Recurring bills (pure)', () => {
  it('moves dates by a week, a month (clamped to short months) or a year', () => {
    expect(addCadence('2026-12-15', 'weekly')).toBe('2026-12-22');
    expect(addCadence('2026-12-29', 'weekly')).toBe('2027-01-05');
    expect(addCadence('2026-12-15', 'monthly')).toBe('2027-01-15');
    expect(addCadence('2027-01-31', 'monthly')).toBe('2027-02-28');
    expect(addCadence('2028-02-29', 'annual')).toBe('2029-02-28');
    expect(addCadence('2027-01-15', 'monthly', -1)).toBe('2026-12-15');
  });

  it('is paid until the next due date, due for a few days after it, then overdue', () => {
    const bill = { cadence: 'monthly' as const, lastPaidDate: '2026-12-15', nextDueDate: '2027-01-15' };
    expect(billStanding(bill, TODAY)).toEqual({ status: 'paid', daysUntilDue: 29 });
    expect(billStanding(bill, '2027-01-15')).toMatchObject({ status: 'due', daysUntilDue: 0 });
    expect(billStanding(bill, '2027-01-18')).toMatchObject({ status: 'due', daysUntilDue: -3 });
    expect(billStanding(bill, '2027-01-19')).toMatchObject({ status: 'overdue', daysUntilDue: -4 });
    // Never paid, or the cycle ending at the due date started after the last payment: upcoming.
    expect(billStanding({ ...bill, lastPaidDate: null }, TODAY).status).toBe('upcoming');
    expect(billStanding({ ...bill, lastPaidDate: '2026-11-01' }, TODAY).status).toBe('upcoming');
  });

  it('lists each due date from today through the window, and a missed one once', () => {
    const due = (cadence: 'weekly' | 'monthly' | 'annual', nextDueDate: string | null, today: string) => dueDatesWithin({ cadence, nextDueDate }, today, 30);
    // Dec 25 through Jan 24, both included.
    expect(due('monthly', '2027-01-01', '2026-12-25')).toEqual(['2027-01-01']);
    expect(due('monthly', '2027-01-24', '2026-12-25')).toEqual(['2027-01-24']);
    expect(due('monthly', '2027-01-25', '2026-12-25')).toEqual([]);
    expect(due('annual', '2026-12-25', '2026-12-25')).toEqual(['2026-12-25']);
    expect(due('weekly', '2026-12-25', '2026-12-25')).toEqual(['2026-12-25', '2027-01-01', '2027-01-08', '2027-01-15', '2027-01-22']);
    // Late: the missed date once, however long ago, then the ones still to come.
    expect(due('monthly', '2026-12-20', '2026-12-25')).toEqual(['2026-12-20', '2027-01-20']);
    expect(due('weekly', '2026-12-04', '2026-12-25')).toEqual(['2026-12-04', '2026-12-25', '2027-01-01', '2027-01-08', '2027-01-15', '2027-01-22']);
    // A bill due on the 31st goes back to it after a short month.
    expect(due('monthly', '2027-01-31', '2027-03-01')).toEqual(['2027-01-31', '2027-03-31']);
    expect(due('monthly', null, '2026-12-25')).toEqual([]);
  });

  it('takes the next due date from the latest occurrence', () => {
    expect(scheduleFromOccurrences('monthly', [{ date: '2026-11-17', amountCents: 1_199 }, { date: '2026-12-17', amountCents: 1_209 }], null)).toEqual({
      lastPaidDate: '2026-12-17', lastPaidCents: 1_209, nextDueDate: '2027-01-17',
    });
    expect(scheduleFromOccurrences('weekly', [], '2026-12-20')).toEqual({ lastPaidDate: null, lastPaidCents: null, nextDueDate: '2026-12-20' });
    expect(scheduleFromOccurrences('monthly', [], '2027-01-25', '2026-12-28')).toEqual({ lastPaidDate: null, lastPaidCents: null, nextDueDate: '2026-12-28' });
  });

  it('keeps a known due day after a short month, and after an early or late payment', () => {
    const next = (cadence: 'weekly' | 'monthly' | 'annual', dueDate: string | null, ...dates: string[]) =>
      scheduleFromOccurrences(cadence, dates.map((date) => ({ date, amountCents: 1_000 })), null, dueDate).nextDueDate;
    expect(next('monthly', '2027-01-31', '2027-02-28')).toBe('2027-03-31');
    expect(next('monthly', '2027-01-31', '2027-03-31')).toBe('2027-04-30');
    expect(next('monthly', '2027-01-30', '2028-02-29')).toBe('2028-03-30');
    expect(next('monthly', '2027-03-01', '2027-02-27')).toBe('2027-04-01');
    expect(next('monthly', '2027-03-01', '2027-03-11')).toBe('2027-04-01');
    // Before the known date, as after a removed payment, and over a new year.
    expect(next('monthly', '2027-03-31', '2026-11-30')).toBe('2026-12-31');
    expect(next('monthly', '2026-11-01', '2026-12-30')).toBe('2027-02-01');
    // More than 10 days from any due date, it could be for either one: counted from the payment.
    expect(next('monthly', '2027-03-01', '2027-03-12')).toBe('2027-04-12');
    expect(next('monthly', '2027-03-01', '2027-02-18')).toBe('2027-03-18');
    expect(next('annual', '2028-02-29', '2029-02-28')).toBe('2030-02-28');
    expect(next('annual', '2028-02-29', '2031-02-20')).toBe('2032-02-29');
    expect(next('annual', '2027-01-05', '2027-12-20')).toBe('2029-01-05');
    expect(next('annual', '2027-01-05', '2027-06-30')).toBe('2028-06-30');
    // Weekly bills are counted from the payment, whatever the due date was.
    expect(next('weekly', '2027-03-01', '2027-02-27')).toBe('2027-03-06');
  });

  it('goes back to the day of the payment before when only a short month moved the latest, with no known due day', () => {
    const next = (...dates: string[]) => scheduleFromOccurrences('monthly', dates.map((date) => ({ date, amountCents: 1_000 })), null).nextDueDate;
    expect(next('2027-01-31', '2027-02-28')).toBe('2027-03-31');
    expect(next('2027-02-28', '2027-01-30')).toBe('2027-03-30');
    expect(next('2027-02-28')).toBe('2027-03-28');
    expect(next('2027-01-28', '2027-02-28')).toBe('2027-03-28');
    expect(next('2027-02-01', '2027-02-27')).toBe('2027-03-27');
  });

  it('is paid after an early payment, up to the next due date', () => {
    const bill = { cadence: 'monthly' as const, lastPaidDate: '2027-02-27', nextDueDate: '2027-04-01' };
    expect(billStanding(bill, '2027-02-27').status).toBe('paid');
    expect(billStanding(bill, '2027-03-31').status).toBe('paid');
    expect(billStanding(bill, '2027-04-01').status).toBe('due');
    expect(billStanding({ ...bill, lastPaidDate: '2027-02-18' }, '2027-03-15').status).toBe('upcoming');
    // Weekly: only a payment within the week before the due date.
    expect(billStanding({ cadence: 'weekly', lastPaidDate: '2027-03-01', nextDueDate: '2027-03-08' }, '2027-03-02').status).toBe('paid');
    expect(billStanding({ cadence: 'weekly', lastPaidDate: '2027-02-28', nextDueDate: '2027-03-08' }, '2027-03-02').status).toBe('upcoming');
  });

  it('matches occurrences by payee text and amount tolerance, and picks the most specific bill', () => {
    const base = { amountToleranceCents: 100, createdAt: new Date(0) };
    const spotify = { ...base, id: 'a', payeeKey: 'spotify', expectedAmountCents: 1_199 };
    const family = { ...base, id: 'b', payeeKey: 'spotify family', expectedAmountCents: 1_699 };
    const tx = (description: string, amountCents: number) => ({ description, merchantName: null, amountCents });
    expect(seriesMatches(spotify, tx('SPOTIFY  USA', 1_209))).toBe(true);
    expect(seriesMatches(spotify, tx('SPOTIFY USA', 1_300))).toBe(false);
    expect(seriesMatches(spotify, tx('SPOTIFY USA', -1_199))).toBe(false); // a refund
    expect(seriesMatches(spotify, { description: 'POS 1234', merchantName: 'Spotify', amountCents: 1_199 })).toBe(true);
    expect(pickSeries([spotify, family], tx('SPOTIFY FAMILY PLAN', 1_699))?.id).toBe('b');
    expect(pickSeries([family, spotify], tx('SPOTIFY USA', 1_199))?.id).toBe('a');
    expect(payeeKey('  Water   Utility ')).toBe('water utility');
  });

  it('suggests monthly, weekly and annual runs, and never one-offs, irregular, stale, incoming or transfer payments', () => {
    let n = 0;
    const t = (description: string, amountCents: number, date: string, over: Partial<DetectableTransaction> = {}): DetectableTransaction => ({
      id: `t${++n}`, description, merchantName: null, amountCents, date, category: null, ...over,
    });
    const found = detectRecurring(
      [
        t('SPOTIFY USA', 1_199, '2026-09-17'), t('SPOTIFY USA', 1_199, '2026-10-17'), t('SPOTIFY USA', 1_209, '2026-11-17'),
        t('IRONWORKS GYM #22', 4_500, '2026-09-24'), t('IRONWORKS GYM #23', 4_500, '2026-10-22'), t('IRONWORKS GYM #24', 4_500, '2026-11-19'),
        t('GARDEN CENTER', 8_999, '2026-11-27'),
        t('DOG WALKER', 2_000, '2026-11-26'), t('DOG WALKER', 2_000, '2026-12-03'), t('DOG WALKER', 2_000, '2026-12-10'),
        t('AMAZON PRIME', 13_900, '2025-12-20'), t('AMAZON PRIME', 13_900, '2024-12-21'),
        // Same store, but nothing regular about it.
        t('CORNER MARKET', 4_210, '2026-10-02'), t('CORNER MARKET', 4_150, '2026-10-20'), t('CORNER MARKET', 4_300, '2026-12-01'),
        // A gym that stopped months ago.
        t('OLD GYM', 3_000, '2026-04-01'), t('OLD GYM', 3_000, '2026-05-01'), t('OLD GYM', 3_000, '2026-06-01'),
        t('PAYROLL', -300_000, '2026-10-15'), t('PAYROLL', -300_000, '2026-11-15'), t('PAYROLL', -300_000, '2026-12-15'),
        t('TO SAVINGS', 10_000, '2026-10-01', { category: 'TRANSFER_OUT' }), t('TO SAVINGS', 10_000, '2026-11-01', { category: 'TRANSFER_OUT' }), t('TO SAVINGS', 10_000, '2026-12-01', { category: 'TRANSFER_OUT' }),
      ],
      TODAY,
    );
    expect(found.map((s) => [s.payee, s.cadence, s.expectedAmountCents, s.occurrences, s.nextDueDate])).toEqual([
      ['AMAZON PRIME', 'annual', 13_900, 2, '2026-12-20'],
      ['DOG WALKER', 'weekly', 2_000, 3, '2026-12-17'],
      ['IRONWORKS GYM', 'monthly', 4_500, 3, '2026-12-19'],
      ['SPOTIFY USA', 'monthly', 1_209, 3, '2026-12-17'],
    ]);
    const spotify = found.find((s) => s.payee === 'SPOTIFY USA')!;
    expect(spotify).toMatchObject({ key: 'monthly:1209:spotify usa', amountToleranceCents: 100, firstDate: '2026-09-17', lastDate: '2026-11-17' });
  });

  it('separates amounts at one payee, and leaves out what a bill covers or a dismissal names', () => {
    let n = 0;
    const t = (amountCents: number, date: string): DetectableTransaction => ({ id: `t${++n}`, description: 'APPLE.COM/BILL', merchantName: null, amountCents, date, category: null });
    const history = [t(99, '2026-09-05'), t(99, '2026-10-05'), t(99, '2026-11-05'), t(999, '2026-09-12'), t(999, '2026-10-12'), t(999, '2026-11-12')];
    expect(detectRecurring(history, TODAY).map((s) => s.expectedAmountCents)).toEqual([99, 999]);
    const known = (status: 'active' | 'dismissed', expectedAmountCents: number) => ({ payeeKey: 'apple.com/bill', expectedAmountCents, amountToleranceCents: 100, status });
    expect(detectRecurring(history, TODAY, [known('active', 999)]).map((s) => s.expectedAmountCents)).toEqual([99]);
    // A dismissal covers the payee whatever the amount, so a price change doesn't bring it back.
    expect(detectRecurring(history, TODAY, [known('dismissed', 5_000)])).toEqual([]);
    // Payments already on a bill are never suggested again.
    expect(detectRecurring(history.map((h) => ({ ...h, recurringSeriesId: 's1' })), TODAY)).toEqual([]);
  });
});

describe('Marking transactions and payees recurring', () => {
  it('marks a logged purchase monthly: listed with its next due date, paid, and private to its owner', async () => {
    const water = await purchase(alex, 'Water utility', 3_850, { date: '2026-12-15' });
    const res = await call(alex, 'POST', '/api/recurring', { transactionId: water.id, cadence: 'monthly' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      userId: alex.id, payee: 'Water utility', cadence: 'monthly', expectedAmountCents: 3_850, amountToleranceCents: 193, status: 'active', source: 'user',
      lastPaidDate: '2026-12-15', lastPaidCents: 3_850, nextDueDate: '2027-01-15', paymentStatus: 'paid', daysUntilDue: 29, occurrences: 1, isShared: false,
    });
    const seriesId = res.json().id as string;

    const [tx] = (await call(alex, 'GET', '/api/transactions')).json() as Array<Record<string, unknown>>;
    expect(tx).toMatchObject({ id: water.id, recurringSeriesId: seriesId, recurringCadence: 'monthly' });
    // A second time is refused.
    expect((await call(alex, 'POST', '/api/recurring', { transactionId: water.id, cadence: 'monthly' })).statusCode).toBe(409);

    // Private: Blair sees nothing, can't change it, and can't mark Alex's purchase.
    expect(await billsOf(blair)).toEqual([]);
    expect((await call(blair, 'PATCH', `/api/recurring/${seriesId}`, { cadence: 'weekly' })).statusCode).toBe(404);
    expect((await call(blair, 'DELETE', `/api/recurring/${seriesId}`)).statusCode).toBe(404);
    expect((await call(blair, 'POST', '/api/recurring', { transactionId: water.id, cadence: 'monthly' })).statusCode).toBe(404);
    expect((await call(blair, 'POST', '/api/recurring', { userId: alex.id, payee: 'Water', cadence: 'monthly', expectedAmountCents: 100 })).statusCode).toBe(403);

    // Shared: Blair sees it in the household view (read only), never in her personal one.
    expect((await call(blair, 'PATCH', `/api/recurring/${seriesId}/sharing`, { isShared: true })).statusCode).toBe(404);
    expect((await call(alex, 'PATCH', `/api/recurring/${seriesId}/sharing`, { isShared: true })).json()).toMatchObject({ isShared: true });
    expect(await billsOf(blair)).toMatchObject([{ id: seriesId, payee: 'Water utility', ownerDisplayName: 'Alex' }]);
    expect(await billsOf(blair, '?scope=personal')).toEqual([]);
    expect((await call(blair, 'PATCH', `/api/recurring/${seriesId}`, { cadence: 'weekly' })).statusCode).toBe(403);
    // The shared bill doesn't share the private payment itself.
    expect((await call(blair, 'GET', '/api/transactions')).json()).toEqual([]);
  });

  it('marks a payee recurring, linking past payments that match, and logging the next one pays it', async () => {
    const old = await purchase(alex, 'City Water Dept', 3_900, { date: '2026-11-14' });
    await purchase(alex, 'City Water Dept', 12_000, { date: '2026-11-20' }); // far from the usual amount
    const res = await call(alex, 'POST', '/api/recurring', { payee: 'city water', cadence: 'monthly', expectedAmountCents: 3_850, amountToleranceCents: 200 });
    expect(res.statusCode).toBe(201);
    const bill = res.json() as Bill;
    expect(bill).toMatchObject({ payee: 'city water', lastPaidDate: '2026-11-14', nextDueDate: '2026-12-14', paymentStatus: 'due', daysUntilDue: -3, occurrences: 1 });

    const paid = await purchase(alex, 'CITY WATER DEPT AUTOPAY', 3_800, { date: '2026-12-17' });
    expect(paid).toMatchObject({ recurringSeriesId: bill.id, recurringCadence: 'monthly' });
    expect(await billsOf(alex)).toMatchObject([{ id: bill.id, lastPaidDate: '2026-12-17', lastPaidCents: 3_800, nextDueDate: '2027-01-17', paymentStatus: 'paid', occurrences: 2 }]);

    // Deleting that payment puts the bill back where it was.
    expect((await call(alex, 'DELETE', `/api/transactions/${paid.id}`)).statusCode).toBe(204);
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: '2026-11-14', nextDueDate: '2026-12-14', paymentStatus: 'due', occurrences: 1 }]);

    // A new cadence moves the next due date from the last payment; stopping tracking keeps the payments.
    expect((await call(alex, 'PATCH', `/api/recurring/${bill.id}`, { cadence: 'weekly' })).json()).toMatchObject({ cadence: 'weekly', nextDueDate: '2026-11-21' });
    expect((await call(alex, 'DELETE', `/api/recurring/${bill.id}`)).statusCode).toBe(204);
    expect(await billsOf(alex)).toEqual([]);
    expect((await call(alex, 'GET', `/api/transactions/${old.id}`)).json()).toMatchObject({ recurringSeriesId: null });
  });

  it('refuses a payee and amount that don’t match the transaction, and income', async () => {
    const water = await purchase(alex, 'Water utility', 3_850);
    expect((await call(alex, 'POST', '/api/recurring', { transactionId: water.id, cadence: 'monthly', payee: 'Electric' })).statusCode).toBe(400);
    expect((await call(alex, 'POST', '/api/recurring', { transactionId: water.id, cadence: 'monthly', expectedAmountCents: 9_000 })).statusCode).toBe(400);
    expect((await call(alex, 'POST', '/api/recurring', { transactionId: water.id, cadence: 'fortnightly' })).statusCode).toBe(400);
    expect((await call(alex, 'POST', '/api/recurring', { cadence: 'monthly', payee: 'Rent' })).statusCode).toBe(400);
    const refund = await db.transaction.create({ data: { userId: alex.id, externalId: 'manual:refund', amountCents: -1_000, date: TODAY, description: 'Refund' } });
    expect((await call(alex, 'POST', '/api/recurring', { transactionId: refund.id, cadence: 'monthly' })).statusCode).toBe(400);
  });
});

describe('Removing a bill’s only payment', () => {
  /** Rent due Dec 28, tracked before any payment. */
  const rentDueDec28 = async () => {
    const res = await call(alex, 'POST', '/api/recurring', { payee: 'Oak Street Rent', cadence: 'monthly', expectedAmountCents: 150_000, nextDueDate: '2026-12-28' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ lastPaidDate: null, nextDueDate: '2026-12-28' });
    return res.json() as Bill;
  };
  const payRent = (date: string) => purchase(alex, 'Oak Street Rent', 150_000, { date });
  const deletePurchase = async (id: string) => expect((await call(alex, 'DELETE', `/api/transactions/${id}`)).statusCode).toBe(204);
  const edit = async (id: string, changes: object) => {
    const res = await call(alex, 'PATCH', `/api/recurring/${id}`, changes);
    expect(res.statusCode).toBe(200);
    return res.json() as Bill;
  };
  beforeEach(() => void vi.setSystemTime(new Date(2026, 11, 25, 12, 0, 0)));

  it('puts the due date back when a purchase is deleted, each time', async () => {
    const bill = await rentDueDec28();
    for (const date of ['2026-12-25', '2026-12-24']) {
      const paid = await payRent(date);
      const [moved] = await billsOf(alex);
      expect(moved).toMatchObject({ id: bill.id, lastPaidDate: date, nextDueDate: '2027-01-28', paymentStatus: 'paid' });
      expect(moved).not.toHaveProperty('dueDateBeforePaid');
      await deletePurchase(paid.id);
      expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: null, lastPaidCents: null, nextDueDate: '2026-12-28', paymentStatus: 'upcoming', occurrences: 0 }]);
    }
  });

  it('puts the due date back when the bank removes the payment, but not when it only replaces it', async () => {
    await rentDueDec28();
    const connectionId = await linkBank(alex.id);
    const sync = async () => expect((await call(alex, 'POST', `/api/connections/${connectionId}/sync`)).json()).toMatchObject({ ok: true });
    bank.txns.push(card('rent1', 'OAK STREET RENT', 150_000, '2026-12-24'));
    await sync();
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: '2026-12-24', nextDueDate: '2027-01-28' }]);

    bank.txns.push(card('rent2', 'OAK STREET RENT', 150_000, '2026-12-25'));
    bank.removed = ['rent1'];
    await sync();
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: '2026-12-25', nextDueDate: '2027-01-28', occurrences: 1 }]);

    bank.removed = ['rent2'];
    await sync();
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: null, nextDueDate: '2026-12-28', paymentStatus: 'upcoming', occurrences: 0 }]);
  });

  it('puts it back after later payments are removed too', async () => {
    await rentDueDec28();
    const december = await payRent('2026-12-25');
    vi.setSystemTime(new Date(2027, 0, 10, 12, 0, 0));
    const january = await payRent('2027-01-10');
    await deletePurchase(january.id);
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: '2026-12-25', nextDueDate: '2027-01-28' }]);
    await deletePurchase(december.id);
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: null, nextDueDate: '2026-12-28', paymentStatus: 'overdue' }]);
  });

  it('keeps a due date typed after the payment, and ignores one an edit sends unchanged', async () => {
    const bill = await rentDueDec28();
    let paid = await payRent('2026-12-25');
    // The edit dialog always sends the due date.
    expect(await edit(bill.id, { amountToleranceCents: 5_000, nextDueDate: '2027-01-28' })).toMatchObject({ nextDueDate: '2027-01-28' });
    await deletePurchase(paid.id);
    expect(await billsOf(alex)).toMatchObject([{ nextDueDate: '2026-12-28' }]);

    paid = await payRent('2026-12-25');
    expect(await edit(bill.id, { nextDueDate: '2027-01-05' })).toMatchObject({ nextDueDate: '2027-01-05' });
    await deletePurchase(paid.id);
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: null, nextDueDate: '2027-01-05' }]);
  });

  it('keeps the current due date when there is no earlier one: an older row, or a bill made from its payment', async () => {
    const bill = await rentDueDec28();
    const paid = await payRent('2026-12-25');
    await db.recurringSeries.update({ where: { id: bill.id }, data: { nextDueDate: '2027-01-25', dueDateBeforePaid: null } }); // as stored before the column
    await deletePurchase(paid.id);
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: null, nextDueDate: '2027-01-25' }]);
    // From its next payment on, the older row has one.
    await deletePurchase((await payRent('2026-12-24')).id);
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: null, nextDueDate: '2027-01-25' }]);
    await call(alex, 'DELETE', `/api/recurring/${bill.id}`);

    const water = await purchase(alex, 'Water utility', 3_850, { date: '2026-12-15' });
    expect((await call(alex, 'POST', '/api/recurring', { transactionId: water.id, cadence: 'monthly' })).statusCode).toBe(201);
    await deletePurchase(water.id);
    expect(await billsOf(alex)).toMatchObject([{ payee: 'Water utility', lastPaidDate: null, nextDueDate: '2027-01-15' }]);
  });

  it('does not go back to an old due date when a bill is edited after its bank was disconnected', async () => {
    const bill = await rentDueDec28();
    const connectionId = await linkBank(alex.id);
    bank.txns.push(card('rent1', 'OAK STREET RENT', 150_000, '2026-12-25'));
    await services.sync.syncConnection(connectionId);
    await db.connection.delete({ where: { id: connectionId } });
    expect(await edit(bill.id, { amountToleranceCents: 5_000 })).toMatchObject({ lastPaidDate: null, nextDueDate: '2027-01-28' });
  });
});

describe('A bill’s due day', () => {
  const track = async (cadence: string, nextDueDate?: string) => {
    const res = await call(alex, 'POST', '/api/recurring', { payee: 'Oak Street Rent', cadence, expectedAmountCents: 150_000, nextDueDate });
    expect(res.statusCode).toBe(201);
    return res.json() as Bill;
  };
  /** Pays the rent on `date` (today, then; months may have passed, so sign in again) and returns the bill. */
  const pay = async (date: string) => {
    const [y, m, d] = date.split('-').map(Number) as [number, number, number];
    vi.setSystemTime(new Date(y, m - 1, d, 12, 0, 0));
    alex.cookie = await signIn('alex');
    await purchase(alex, 'Oak Street Rent', 150_000, { date });
    return (await billsOf(alex))[0]!;
  };

  it('stays the 31st after February', async () => {
    await track('monthly', '2027-01-31');
    expect(await pay('2027-01-31')).toMatchObject({ nextDueDate: '2027-02-28', paymentStatus: 'paid' });
    expect(await pay('2027-02-28')).toMatchObject({ nextDueDate: '2027-03-31', paymentStatus: 'paid' });
    expect(await pay('2027-03-31')).toMatchObject({ nextDueDate: '2027-04-30', paymentStatus: 'paid' });
  });

  it('stays the 1st after an early and a late payment', async () => {
    await track('monthly', '2027-03-01');
    expect(await pay('2027-02-27')).toMatchObject({ nextDueDate: '2027-04-01', paymentStatus: 'paid' });
    expect(await pay('2027-04-05')).toMatchObject({ nextDueDate: '2027-05-01', paymentStatus: 'paid' });
  });

  it('follows a due date typed later, and starts over with a new cadence', async () => {
    const { id } = await track('monthly', '2027-01-31');
    await pay('2027-01-31');
    const edit = async (changes: object) => (await call(alex, 'PATCH', `/api/recurring/${id}`, changes)).json() as Bill;
    await edit({ nextDueDate: '2027-02-15' });
    expect(await pay('2027-02-13')).toMatchObject({ nextDueDate: '2027-03-15' });

    expect(await edit({ cadence: 'weekly' })).toMatchObject({ nextDueDate: '2027-02-20' });
    expect(await edit({ cadence: 'monthly' })).toMatchObject({ nextDueDate: '2027-03-13' });
    expect(await pay('2027-03-13')).toMatchObject({ nextDueDate: '2027-04-13' });
  });

  it('keeps a due date typed in an edit that also links an older payment, and moves one the edit sends unchanged', async () => {
    const edit = async (id: string, changes: object) => {
      const res = await call(alex, 'PATCH', `/api/recurring/${id}`, changes);
      expect(res.statusCode).toBe(200);
      return res.json() as Bill;
    };
    // Too far from the usual amount to match until the edit allows a bigger difference.
    await purchase(alex, 'Oak Street Rent', 170_000, { date: '2026-12-15' });
    const linked = { lastPaidDate: '2026-12-15', lastPaidCents: 170_000, occurrences: 1 };

    const untouched = await track('monthly', '2026-12-20');
    expect(untouched).toMatchObject({ lastPaidDate: null, nextDueDate: '2026-12-20', occurrences: 0 });
    // The edit dialog always sends the due date.
    expect(await edit(untouched.id, { amountToleranceCents: 25_000, nextDueDate: '2026-12-20' })).toMatchObject({ ...linked, nextDueDate: '2027-01-20' });
    await call(alex, 'DELETE', `/api/recurring/${untouched.id}`);

    // Counted from the payment, the next one would be January 15.
    const typed = await track('monthly', '2026-12-20');
    expect(await edit(typed.id, { amountToleranceCents: 25_000, nextDueDate: '2027-01-28' })).toMatchObject({ ...linked, nextDueDate: '2027-01-28' });
    // The next payment moves it on, on the typed day.
    expect(await pay('2027-01-26')).toMatchObject({ lastPaidDate: '2027-01-26', nextDueDate: '2027-02-28' });
  });

  it('keeps a typed due date when the bill was already paid and the edit links a newer payment', async () => {
    await purchase(alex, 'Oak Street Rent', 150_000, { date: '2026-11-20' });
    await purchase(alex, 'Oak Street Rent', 170_000, { date: '2026-12-15' });
    const { id, ...bill } = await track('monthly');
    expect(bill).toMatchObject({ lastPaidDate: '2026-11-20', nextDueDate: '2026-12-20' });
    const res = await call(alex, 'PATCH', `/api/recurring/${id}`, { amountToleranceCents: 25_000, nextDueDate: '2026-12-28' });
    expect(res.json()).toMatchObject({ lastPaidDate: '2026-12-15', nextDueDate: '2026-12-28', occurrences: 2 });
  });

  it('is not taken from a placeholder or a suggestion when the bill is made from its payments', async () => {
    await purchase(alex, 'Oak Street Rent', 150_000, { date: '2026-12-10' });
    await track('monthly'); // today is Dec 17
    expect(await pay('2027-01-12')).toMatchObject({ nextDueDate: '2027-02-12' });

    for (const date of ['2026-09-30', '2026-10-31', '2026-11-30']) await purchase(alex, 'Piano school', 9_000, { date });
    const [piano] = await suggestionsOf(alex, '?asOf=2026-12-17');
    expect(piano).toMatchObject({ payee: 'Piano school', nextDueDate: '2026-12-31' });
    const res = await call(alex, 'POST', '/api/recurring/suggestions/confirm', { key: piano!.key, asOf: '2026-12-17' });
    expect(res.json()).toMatchObject({ lastPaidDate: '2026-11-30', nextDueDate: '2026-12-31' });
    await purchase(alex, 'Piano school', 9_000, { date: '2026-12-28' });
    expect(await billsOf(alex)).toContainEqual(expect.objectContaining({ payee: 'Piano school', nextDueDate: '2027-01-28' }));
  });
});

describe('Probable bills from sync', () => {
  it('keeps a dismissal private when two members sync the same gym payments', async () => {
    seedHistory();
    const alexBank = await linkBank(alex.id);
    const blairBank = await linkBank(blair.id);
    for (const [member, connectionId] of [[alex, alexBank], [blair, blairBank]] as const) {
      expect((await call(member, 'POST', `/api/connections/${connectionId}/sync`)).json()).toMatchObject({ ok: true });
    }

    const gym = (await suggestionsOf(alex)).find((s) => s.payee === 'IRONWORKS GYM')!;
    expect(await suggestionsOf(blair)).toContainEqual(expect.objectContaining({ key: gym.key }));
    expect((await call(alex, 'POST', '/api/recurring/suggestions/dismiss', { key: gym.key })).statusCode).toBe(201);
    expect((await call(alex, 'POST', `/api/connections/${alexBank}/sync`)).json()).toMatchObject({ ok: true });
    expect((await suggestionsOf(alex)).map((s) => s.payee)).toEqual(['SPOTIFY USA']);
    expect(await suggestionsOf(blair)).toContainEqual(expect.objectContaining({ key: gym.key }));
    expect(await billsOf(blair, '?scope=household&includeDismissed=true')).toEqual([]);
  });

  it('suggests regular charges, confirms one, dismisses another for good, and marks the bill paid when the next one syncs', async () => {
    seedHistory();
    const connectionId = await linkBank(alex.id);
    expect((await call(alex, 'POST', `/api/connections/${connectionId}/sync`)).json()).toMatchObject({ ok: true, billsPaid: 0 });

    const found = await suggestionsOf(alex, `?asOf=${TODAY}`);
    expect(found.map((s) => [s.payee, s.cadence, s.expectedAmountCents, s.occurrences])).toEqual([
      ['IRONWORKS GYM', 'monthly', 4_500, 3],
      ['SPOTIFY USA', 'monthly', 1_209, 3],
    ]);
    // Suggestions are private: Blair has none, and APP_API_KEY must name the member.
    expect(await suggestionsOf(blair)).toEqual([]);
    expect((await call('apiKey', 'GET', '/api/recurring/suggestions')).statusCode).toBe(400);
    expect(await suggestionsOf('apiKey', `?userId=${alex.id}`)).toHaveLength(2);
    expect((await call(blair, 'POST', '/api/recurring/suggestions/confirm', { key: found[1]!.key })).statusCode).toBe(404);

    const confirmed = await call(alex, 'POST', '/api/recurring/suggestions/confirm', { key: found[1]!.key, asOf: TODAY });
    expect(confirmed.statusCode).toBe(201);
    expect(confirmed.json()).toMatchObject({
      payee: 'SPOTIFY USA', source: 'detected', expectedAmountCents: 1_209, amountToleranceCents: 100, lastPaidDate: '2026-11-17', nextDueDate: '2026-12-17',
      paymentStatus: 'due', daysUntilDue: 0, occurrences: 3,
    });
    const dismissed = await call(alex, 'POST', '/api/recurring/suggestions/dismiss', { key: found[0]!.key });
    expect(dismissed.json()).toMatchObject({ payee: 'IRONWORKS GYM', status: 'dismissed', nextDueDate: null, paymentStatus: null });
    // Neither is offered again, and the dismissal isn't a bill.
    expect(await suggestionsOf(alex)).toEqual([]);
    expect((await billsOf(alex)).map((b) => b.payee)).toEqual(['SPOTIFY USA']);
    expect((await billsOf(alex, '?includeDismissed=true')).map((b) => [b.payee, b.status])).toEqual([['SPOTIFY USA', 'active'], ['IRONWORKS GYM', 'dismissed']]);
    expect((await call(alex, 'POST', '/api/recurring/suggestions/confirm', { key: found[0]!.key })).statusCode).toBe(404);

    // The next charges arrive: Spotify's pays the bill and moves its due date; the gym stays dismissed.
    bank.txns.push(card('sp4', 'SPOTIFY USA', 1_209, TODAY), card('gym4', 'IRONWORKS GYM', 4_900, '2026-12-17', { category: 'PERSONAL_CARE' }));
    expect((await call(alex, 'POST', `/api/connections/${connectionId}/sync`)).json()).toMatchObject({ ok: true, billsPaid: 1 });
    expect(await billsOf(alex, `?asOf=${TODAY}`)).toMatchObject([
      { payee: 'SPOTIFY USA', lastPaidDate: TODAY, lastPaidCents: 1_209, nextDueDate: '2027-01-17', paymentStatus: 'paid', occurrences: 4 },
    ]);
    expect(await suggestionsOf(alex)).toEqual([]);

    // The bank takes that charge back: the bill is due again.
    bank.removed = ['sp4'];
    await call(alex, 'POST', `/api/connections/${connectionId}/sync`);
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: '2026-11-17', nextDueDate: '2026-12-17', paymentStatus: 'due', occurrences: 3 }]);

    // Deleting the dismissal lets the gym be suggested again.
    await call(alex, 'DELETE', `/api/recurring/${dismissed.json().id}`);
    expect((await suggestionsOf(alex)).map((s) => s.payee)).toEqual(['IRONWORKS GYM']);
  });

  it('suggests, dismisses and confirms two merchants billed through PayPal separately', async () => {
    for (const [i, month] of ['09', '10', '11'].entries()) {
      bank.txns.push(
        card(`nf${i}`, 'PAYPAL *NETFLIX', 1_549, `2026-${month}-20`),
        card(`sp${i}`, 'PAYPAL *SPOTIFY', 1_199, `2026-${month}-22`),
      );
    }
    // Dismissed before merchants were told apart: it names no merchant, so it hides neither of them.
    await db.recurringSeries.create({
      data: { userId: alex.id, payee: 'PAYPAL', payeeKey: 'paypal', cadence: 'monthly', expectedAmountCents: 1_549, amountToleranceCents: 100, source: 'detected', status: 'dismissed' },
    });
    await services.sync.syncConnection(await linkBank(alex.id));

    const found = await suggestionsOf(alex);
    expect(found.map((s) => s.payee)).toEqual(['PAYPAL *NETFLIX', 'PAYPAL *SPOTIFY']);
    expect((await call(alex, 'POST', '/api/recurring/suggestions/dismiss', { key: found[0]!.key })).statusCode).toBe(201);
    expect((await suggestionsOf(alex)).map((s) => s.payee)).toEqual(['PAYPAL *SPOTIFY']);
    expect((await call(alex, 'POST', '/api/recurring/suggestions/confirm', { key: found[1]!.key })).statusCode).toBe(201);
    expect(await suggestionsOf(alex)).toEqual([]);
    expect(await billsOf(alex)).toMatchObject([{ payee: 'PAYPAL *SPOTIFY', occurrences: 3 }]);
  });

  it('keeps paying a bill tracked as "PAYPAL" and does not suggest its payments again', async () => {
    const res = await call(alex, 'POST', '/api/recurring', { payee: 'PAYPAL', cadence: 'monthly', expectedAmountCents: 1_549 });
    bank.txns.push(...['09', '10', '11'].map((month) => card(`nf${month}`, 'PAYPAL *NETFLIX', 1_549, `2026-${month}-20`)));
    await services.sync.syncConnection(await linkBank(alex.id));
    expect(await billsOf(alex)).toMatchObject([{ id: res.json().id, payee: 'PAYPAL', occurrences: 3, lastPaidDate: '2026-11-20' }]);
    expect(await suggestionsOf(alex)).toEqual([]);
  });

  it('does not link pending charges, other members’ charges or debt payments', async () => {
    seedHistory();
    const connectionId = await linkBank(alex.id);
    await call(alex, 'POST', `/api/connections/${connectionId}/sync`);
    const [, spotify] = await suggestionsOf(alex);
    await call(alex, 'POST', '/api/recurring/suggestions/confirm', { key: spotify!.key });

    bank.txns.push(card('sp4p', 'SPOTIFY USA', 1_209, TODAY, { pending: true }));
    expect((await call(alex, 'POST', `/api/connections/${connectionId}/sync`)).json()).toMatchObject({ billsPaid: 0 });
    expect(await billsOf(alex)).toMatchObject([{ lastPaidDate: '2026-11-17', paymentStatus: 'due' }]);
    // Blair's own Spotify never pays Alex's bill.
    await purchase(blair, 'SPOTIFY USA', 1_209);
    expect(await billsOf(alex)).toMatchObject([{ occurrences: 3 }]);

    // A run of loan payments is tracked on Debt Payoff, not suggested as a bill.
    bank.txns.push(
      card('ln1', 'AUTO LOAN PMT', 30_000, '2026-10-05', { category: 'LOAN_PAYMENTS' }),
      card('ln2', 'AUTO LOAN PMT', 30_000, '2026-11-05', { category: 'LOAN_PAYMENTS' }),
      card('ln3', 'AUTO LOAN PMT', 30_000, '2026-12-05', { category: 'LOAN_PAYMENTS' }),
    );
    await call(alex, 'POST', `/api/connections/${connectionId}/sync`);
    expect((await suggestionsOf(alex)).map((s) => s.payee)).toEqual(['IRONWORKS GYM']);
  });
});
