import { createDb } from '../src/db.js';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { NormalizedAccount, NormalizedDebtProfile, NormalizedTransaction, TransactionSyncResult } from '../src/domain/types.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import { mapPlaidLoan } from '../src/providers/plaid/mappers.js';
import { type DataProvider, ProviderError } from '../src/providers/types.js';
import { DebtService } from '../src/services/debtService.js';
import { SyncService } from '../src/services/syncService.js';

const db = createDb();
const cipher = new TokenCipher(Buffer.alloc(32, 1).toString('base64'));
const silent = { info() {}, warn() {}, error() {} };

const card = (over: Partial<NormalizedAccount> = {}): NormalizedAccount => ({
  externalId: 'acc_card',
  name: 'Venture',
  officialName: null,
  mask: '9999',
  type: 'credit',
  subtype: 'credit card',
  currency: 'USD',
  isClosed: false,
  currentBalanceCents: 120000,
  availableBalanceCents: 380000,
  creditLimitCents: 500000,
  apyBps: null,
  supportsTransactions: true,
  ...over,
});

const txn = (id: string, date: string, amountCents = 1000, pending = false): NormalizedTransaction => ({
  externalId: id,
  accountExternalId: 'acc_card',
  amountCents,
  currency: 'USD',
  date,
  description: id,
  merchantName: null,
  category: null,
  categoryDetailed: null,
  pending,
});

const delta = (upserted: NormalizedTransaction[], removedExternalIds: string[], nextCursor: string): TransactionSyncResult => ({
  upserted,
  removedExternalIds,
  nextCursor,
});

/** Scriptable fake: each sync pops the next scripted result. */
class FakeProvider implements DataProvider {
  readonly name = 'plaid' as const;
  accounts: NormalizedAccount[] = [card()];
  debts: NormalizedDebtProfile[] = [];
  script: Array<TransactionSyncResult | Error> = [];
  seenCursors: Array<string | null> = [];
  async fetchAccounts() {
    return this.accounts;
  }
  async syncTransactions(_c: unknown, cursor: string | null) {
    this.seenCursors.push(cursor);
    const next = this.script.shift();
    if (!next) throw new Error('script exhausted');
    if (next instanceof Error) throw next;
    return next;
  }
  async fetchDebtProfiles() {
    return this.debts;
  }
  async revoke() {}
}

async function setup(provider: FakeProvider) {
  const user = await db.user.create({ data: { displayName: 'Test User' } });
  const externalId = `item_${Math.random().toString(36).slice(2)}`;
  const conn = await db.connection.create({
    data: {
      userId: user.id,
      provider: provider.name,
      externalId,
      institutionName: 'Test Bank',
      accessTokenCiphertext: cipher.encrypt('tok', connectionAad(provider.name, externalId)),
    },
  });
  const providers = { get: () => provider } as unknown as Providers;
  return { user, conn, sync: new SyncService(db, providers, cipher, silent) };
}

const txIds = async (connectionId: string) =>
  (await db.transaction.findMany({ where: { account: { connectionId } }, orderBy: { externalId: 'asc' } })).map((t) => t.externalId);

beforeEach(async () => {
  await db.user.deleteMany();
});
afterAll(async () => {
  await db.$disconnect();
});

describe('SyncService', () => {
  it('applies adds, modifies, removes and advances the cursor', async () => {
    const p = new FakeProvider();
    p.script = [
      delta([txn('a', '2026-10-01'), txn('b', '2026-10-02', 500, true)], [], 'c1'),
      delta([txn('b', '2026-10-02', 550, false)], ['a'], 'c2'),
    ];
    const { conn, sync } = await setup(p);

    expect((await sync.syncConnection(conn.id)).ok).toBe(true);
    expect(await txIds(conn.id)).toEqual(['a', 'b']);

    expect((await sync.syncConnection(conn.id)).ok).toBe(true);
    expect(await txIds(conn.id)).toEqual(['b']);
    const b = await db.transaction.findFirstOrThrow({ where: { externalId: 'b' } });
    expect(b).toMatchObject({ amountCents: 550, pending: false });

    expect(p.seenCursors).toEqual([null, 'c1']);
    expect((await db.connection.findUniqueOrThrow({ where: { id: conn.id } })).transactionsCursor).toBe('c2');
    expect(await db.balanceSnapshot.count({ where: { account: { connectionId: conn.id } } })).toBe(2);
  });

  it('does not advance the cursor when the provider fails', async () => {
    const p = new FakeProvider();
    p.script = [
      delta([txn('a', '2026-10-01')], [], 'c1'),
      new ProviderError('plaid', 'transient', 'INSTITUTION_DOWN', 'down'),
      delta([], [], 'c2'),
    ];
    const { conn, sync } = await setup(p);
    await sync.syncConnection(conn.id);
    const failed = await sync.syncConnection(conn.id);
    expect(failed).toMatchObject({ ok: false, status: 'active' }); // transient: status untouched
    await sync.syncConnection(conn.id);
    expect(p.seenCursors).toEqual([null, 'c1', 'c1']);
  });

  it('writes nothing and keeps the cursor when a write fails partway, then applies the same page once', async () => {
    const p = new FakeProvider();
    const page = delta([txn('kept', '2026-10-02', 2_500), txn('IRS USATAXPYMT', '2026-10-03', 10_000)], ['gone'], 'c2');
    p.script = [delta([txn('kept', '2026-10-01', 2_000), txn('gone', '2026-10-01')], [], 'c1'), page, page];
    const { user, conn, sync } = await setup(p);
    const irs = (await new DebtService(db).addManualDebt(user.id, { name: 'IRS plan', type: 'loan', balanceCents: 90_000 }, new Date('2026-09-01T12:00:00Z')))!;
    await db.debtLinkRule.create({ data: { userId: user.id, debtAccountId: irs.accountId, pattern: 'IRS', patternKey: 'irs' } });
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true });

    const stored = async () => ({
      accounts: await db.account.findMany({ orderBy: { id: 'asc' } }),
      transactions: await db.transaction.findMany({ orderBy: { id: 'asc' } }),
      snapshots: await db.balanceSnapshot.findMany({ orderBy: { id: 'asc' } }),
      debtProfiles: await db.debtProfile.findMany({ orderBy: { accountId: 'asc' } }),
      connection: await db.connection.findUniqueOrThrow({ where: { id: conn.id }, select: { transactionsCursor: true, lastSyncedAt: true } }),
    });
    const before = await stored();
    expect(before.connection.transactionsCursor).toBe('c1');

    // Debt terms are written after the balances, transactions and links. Prisma refuses an amount that is not a number.
    const terms = (minimumPaymentCents: unknown): NormalizedDebtProfile => ({
      accountExternalId: 'acc_card', aprBps: 2_450, aprs: [], minimumPaymentCents: minimumPaymentCents as number, nextPaymentDueDate: '2026-11-20', lastStatementBalanceCents: null,
      lastStatementDate: null, lastPaymentCents: null, lastPaymentDate: null, isOverdue: false, loanDetails: null,
    });
    p.accounts = [card({ currentBalanceCents: 110_000 }), card({ externalId: 'acc_new', name: 'New card' })];
    p.debts = [terms('40.00')];
    const failed = await sync.syncConnection(conn.id);
    expect(failed).toMatchObject({ ok: false, status: 'error' });
    expect(failed.error).toContain('minimumPaymentCents'); // it failed at that write, not before
    expect(await stored()).toEqual(before);

    p.debts = [terms(4_000)];
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, upserted: 2, removed: 1, linked: 1 });
    expect(p.seenCursors).toEqual([null, 'c1', 'c1']);
    expect(await txIds(conn.id)).toEqual(['IRS USATAXPYMT', 'kept']);
    expect((await stored()).connection.transactionsCursor).toBe('c2');
    const balances = async (where: object) =>
      (await db.balanceSnapshot.findMany({ where: { account: where }, orderBy: [{ capturedAt: 'asc' }, { id: 'asc' }] })).map((s) => s.currentCents);
    expect(await balances({ externalId: 'acc_card' })).toEqual([120_000, 110_000]);
    expect(await balances({ id: irs.accountId })).toEqual([90_000, 80_000]); // the payment came off once
  });

  it('marks a synced debt paid off when its balance reaches 0, and unmarks it when it owes again', async () => {
    const p = new FakeProvider();
    const { user, conn, sync } = await setup(p);
    const syncOwing = async (currentBalanceCents: number) => {
      p.accounts = [card({ currentBalanceCents })];
      p.script.push(delta([], [], 'c'));
      expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true });
      const [debt] = await new DebtService(db).listDebts(user.id);
      // The debt list ignores a mark while money is owed, so check the stored one too.
      return { paidOff: debt!.paidOff, mark: (await db.account.findFirstOrThrow({ where: { connectionId: conn.id } })).paidOffAt };
    };
    expect(await syncOwing(120_000)).toEqual({ paidOff: false, mark: null });
    const paid = await syncOwing(0);
    expect(paid).toEqual({ paidOff: true, mark: expect.any(Date) });
    expect(await syncOwing(0)).toEqual(paid); // keeps the first time
    expect(await syncOwing(3_000)).toEqual({ paidOff: false, mark: null });
  });

  it('keeps the last known balance and its date when the bank sends none', async () => {
    const p = new FakeProvider();
    const { user, conn, sync } = await setup(p);
    const syncWith = async (...accounts: NormalizedAccount[]) => {
      p.accounts = accounts;
      p.script.push(delta([], [], 'c'));
      expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true });
      const { lastSyncedAt } = await db.connection.findUniqueOrThrow({ where: { id: conn.id } });
      const stored = await db.account.findMany({ where: { connectionId: conn.id } });
      return { lastSyncedAt: lastSyncedAt!, of: (externalId: string) => stored.find((a) => a.externalId === externalId)! };
    };
    const none = { currentBalanceCents: null, availableBalanceCents: null };
    const fresh = card({ externalId: 'acc_new', name: 'New card' });
    const brokerage = card({ externalId: 'acc_brk', name: 'Brokerage', type: 'investment', subtype: 'brokerage', currentBalanceCents: 900_000, availableBalanceCents: 1_000 });

    const first = await syncWith(card(), brokerage, { ...fresh, ...none });
    expect(first.of('acc_card').balanceAsOf).toEqual(first.lastSyncedAt);
    expect(first.of('acc_new')).toMatchObject({ currentBalanceCents: null, balanceAsOf: null }); // never known, so there is nothing to keep

    // What is available on a card or in a brokerage account isn't its balance.
    const second = await syncWith(card({ ...none, availableBalanceCents: 400_000, name: 'Renamed' }), { ...brokerage, currentBalanceCents: null, availableBalanceCents: 2_000 }, fresh);
    expect(second.lastSyncedAt > first.lastSyncedAt).toBe(true);
    expect(second.of('acc_card')).toMatchObject({ name: 'Renamed', currentBalanceCents: 120_000, availableBalanceCents: 380_000, balanceAsOf: first.lastSyncedAt });
    expect(second.of('acc_brk')).toMatchObject({ currentBalanceCents: 900_000, availableBalanceCents: 1_000, balanceAsOf: first.lastSyncedAt });
    expect(second.of('acc_new')).toMatchObject({ currentBalanceCents: 120_000, balanceAsOf: second.lastSyncedAt });
    const history = await db.balanceSnapshot.findMany({ where: { account: { externalId: 'acc_card', connectionId: conn.id } }, orderBy: { capturedAt: 'asc' } });
    expect(history.map((s) => s.currentCents)).toEqual([120_000, null]);

    // A payoff the next reading shows still counts as one.
    const third = await syncWith(card({ currentBalanceCents: 0 }), brokerage, fresh);
    expect(third.of('acc_card')).toMatchObject({ currentBalanceCents: 0, balanceAsOf: third.lastSyncedAt, paidOffAt: third.lastSyncedAt });
    expect((await new DebtService(db).listDebts(user.id)).find((d) => d.name === 'Venture')).toMatchObject({ paidOff: true });
  });

  it('takes what is available as the balance of a checking account that sends nothing else, but not of a CD', async () => {
    const p = new FakeProvider();
    const { conn, sync } = await setup(p);
    const bank = (currentBalanceCents: number | null, availableBalanceCents: number) =>
      ['checking', 'cd'].map((subtype) => card({ externalId: subtype, name: subtype, type: 'depository', subtype, creditLimitCents: null, currentBalanceCents, availableBalanceCents }));
    p.script = [delta([], [], 'c1'), delta([], [], 'c2')];
    p.accounts = bank(50_000, 45_000);
    await sync.syncConnection(conn.id);
    p.accounts = bank(null, 30_000);
    await sync.syncConnection(conn.id);
    const { lastSyncedAt } = await db.connection.findUniqueOrThrow({ where: { id: conn.id } });
    const [cd, checking] = await db.account.findMany({ where: { connectionId: conn.id }, orderBy: { externalId: 'asc' } });
    expect(checking).toMatchObject({ currentBalanceCents: 30_000, availableBalanceCents: 30_000, balanceAsOf: lastSyncedAt });
    expect(cd).toMatchObject({ currentBalanceCents: 50_000, availableBalanceCents: 45_000 });
    expect(cd!.balanceAsOf! < lastSyncedAt!).toBe(true);
  });

  it('flags re-auth and stops syncing until the user reconnects', async () => {
    const p = new FakeProvider();
    p.script = [new ProviderError('plaid', 'reauth_required', 'ITEM_LOGIN_REQUIRED', 'login')];
    const { conn, sync } = await setup(p);
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: false, status: 'reauth_required' });
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: false, status: 'reauth_required' });
    expect(p.seenCursors).toHaveLength(1);
  });

  it('reports a failed sync, rather than throwing, when the connection is removed while it runs', async () => {
    const p = new FakeProvider();
    p.script = [delta([], [], 'c1')]; // transactions are asked for before accounts
    const { conn, sync } = await setup(p);
    // Removing the bank mid-sync revokes the token, so the provider call fails.
    p.fetchAccounts = async () => {
      await db.connection.delete({ where: { id: conn.id } });
      throw new ProviderError('plaid', 'disconnected', 'ITEM_NOT_FOUND', 'item not found');
    };
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: false, status: 'disconnected' });
  });

  it('marks accounts the provider stops returning as closed', async () => {
    const p = new FakeProvider();
    p.accounts = [card(), card({ externalId: 'acc_old', name: 'Old card' })];
    p.script = [delta([], [], 'c1'), delta([], [], 'c2')];
    const { conn, sync } = await setup(p);
    await sync.syncConnection(conn.id);
    p.accounts = [card()];
    await sync.syncConnection(conn.id);
    expect((await db.account.findFirstOrThrow({ where: { connectionId: conn.id, externalId: 'acc_old' } })).isClosed).toBe(true);
  });

  it('stores APY, detailed categories and installment-loan details', async () => {
    const p = new FakeProvider();
    p.accounts = [
      card({ externalId: 'acc_sav', name: 'Savings', type: 'depository', subtype: 'savings', creditLimitCents: null, apyBps: 425 }),
      card({ externalId: 'acc_mtg', name: 'Mortgage', type: 'loan', subtype: 'mortgage', creditLimitCents: null }),
    ];
    const details = {
      kind: 'mortgage', rateType: 'fixed', loanTerm: '30 year', loanTypeDescription: null, originationDate: '2021-06-01',
      originationPrincipalCents: 40000000, maturityDate: '2051-06-01', hasPmi: true, hasPrepaymentPenalty: false,
      escrowBalanceCents: 320050, currentLateFeeCents: 0, ytdInterestPaidCents: null,
    } as const;
    p.debts = [{
      accountExternalId: 'acc_mtg', aprBps: 612, aprs: [], minimumPaymentCents: 290000, nextPaymentDueDate: '2026-12-01',
      lastStatementBalanceCents: null, lastStatementDate: null, lastPaymentCents: null, lastPaymentDate: null, isOverdue: false,
      loanDetails: details,
    }];
    p.script = [delta([{ ...txn('pay', '2026-10-15', -210000), accountExternalId: 'acc_sav', category: 'INCOME', categoryDetailed: 'INCOME_WAGES' }], [], 'c1')];
    const { conn, sync } = await setup(p);
    expect((await sync.syncConnection(conn.id)).ok).toBe(true);

    expect((await db.account.findFirstOrThrow({ where: { connectionId: conn.id, externalId: 'acc_sav' } })).apyBps).toBe(425);
    expect((await db.transaction.findFirstOrThrow({ where: { externalId: 'pay' } })).categoryDetailed).toBe('INCOME_WAGES');
    const mtg = await db.account.findFirstOrThrow({ where: { connectionId: conn.id, externalId: 'acc_mtg' }, include: { debtProfile: true } });
    expect(JSON.parse(mtg.debtProfile!.loanDetailsJson!)).toEqual(details);
  });

  it('records a connection whose token cannot be read as failed, and still syncs the others', async () => {
    const p = new FakeProvider();
    p.script = [delta([], [], 'c1')];
    const { conn: good, sync } = await setup(p);
    const { conn: bad } = await setup(new FakeProvider());
    await db.connection.update({ where: { id: bad.id }, data: { accessTokenCiphertext: 'not-a-token' } });

    const outcomes = await sync.syncAll();
    expect(outcomes.find((o) => o.connectionId === good.id)).toMatchObject({ ok: true });
    expect(outcomes.find((o) => o.connectionId === bad.id)).toMatchObject({ ok: false, status: 'error' });
    expect(await db.connection.findUniqueOrThrow({ where: { id: bad.id } })).toMatchObject({ status: 'error', lastSyncError: 'Unrecognized token envelope' });
  });

  /** A bank whose card holds two payments: each paid a debt added by hand (which owes $20 after them) and a monthly bill. */
  async function bankWithLinkedPayments() {
    const p = new FakeProvider();
    const { user, conn, sync } = await setup(p);
    const debt = (await new DebtService(db).addManualDebt(user.id, { name: 'IRS plan', type: 'loan', balanceCents: 18_000 }, new Date('2026-09-01T12:00:00Z')))!;
    await db.debtLinkRule.create({ data: { userId: user.id, debtAccountId: debt.accountId, pattern: 'IRS', patternKey: 'irs' } });
    const bill = await db.recurringSeries.create({
      data: { userId: user.id, payee: 'IRS', payeeKey: 'irs', cadence: 'monthly', expectedAmountCents: 8_000 },
    });
    const payment = (id: string, date: string, accountExternalId = 'acc_card') => ({ ...txn(id, date, 8_000), description: 'IRS USATAXPYMT', accountExternalId });
    p.script = [delta([payment('sep', '2026-09-15'), payment('oct', '2026-10-15')], [], 'c1')];
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, upserted: 2, linked: 2, billsPaid: 2 });
    const state = async () => ({
      stored: await txIds(conn.id),
      owed: (await db.account.findUniqueOrThrow({ where: { id: debt.accountId } })).currentBalanceCents,
      bill: await db.recurringSeries.findUniqueOrThrow({ where: { id: bill.id }, select: { lastPaidDate: true, nextDueDate: true } }),
    });
    expect(await state()).toEqual({ stored: ['oct', 'sep'], owed: 2_000, bill: { lastPaidDate: '2026-10-15', nextDueDate: '2026-11-15' } });
    return { p, conn, sync, payment, state };
  }

  it('applies removals to an account the provider no longer returns, with its debt and bill, and to no other bank', async () => {
    const { p, conn, sync, state } = await bankWithLinkedPayments();
    const other = await bankWithLinkedPayments(); // the same ids at another bank
    const othersBefore = await other.state();

    p.accounts = [card({ externalId: 'acc_other', name: 'Other card' })];
    p.script = [delta([], ['oct'], 'c2'), delta([], ['sep'], 'c3')];
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, removed: 1 }); // the account closes in this sync
    expect(await state()).toEqual({ stored: ['sep'], owed: 10_000, bill: { lastPaidDate: '2026-09-15', nextDueDate: '2026-10-15' } });
    expect((await db.account.findFirstOrThrow({ where: { connectionId: conn.id, externalId: 'acc_card' } })).isClosed).toBe(true);

    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, removed: 1 }); // it was closed before this one
    expect(await state()).toMatchObject({ stored: [], owed: 18_000, bill: { lastPaidDate: null } });
    expect(await other.state()).toEqual(othersBefore);
  });

  it('counts payments once when their account comes back under a new id', async () => {
    const { p, conn, sync, payment, state } = await bankWithLinkedPayments();
    p.accounts = [card({ externalId: 'acc_card2' })];
    p.script = [delta([payment('sep2', '2026-09-15', 'acc_card2'), payment('oct2', '2026-10-15', 'acc_card2')], ['sep', 'oct'], 'c2')];
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, upserted: 2, removed: 2, linked: 2, billsPaid: 2 });
    // The debt still owes $20: the old payments went back on before the new ones came off.
    expect(await state()).toEqual({ stored: ['oct2', 'sep2'], owed: 2_000, bill: { lastPaidDate: '2026-10-15', nextDueDate: '2026-11-15' } });
  });

  it('keeps a transaction whose account is missing from one sync, and fills the account in once it is listed', async () => {
    const p = new FakeProvider();
    const { user, conn, sync } = await setup(p);
    const onB = (id: string, date: string, amountCents: number) => ({ ...txn(id, date, amountCents), accountExternalId: 'acc_b' });
    const accountB = () => db.account.findFirstOrThrow({ where: { connectionId: conn.id, externalId: 'acc_b' }, include: { transactions: { orderBy: { externalId: 'asc' } } } });
    p.script = [delta([txn('a1', '2026-10-01'), onB('b1', '2026-10-01', 7_500)], [], 'c1'), delta([onB('b2', '2026-10-02', 500)], [], 'c2'), delta([], [], 'c3')];

    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, accounts: 1, upserted: 2 });
    const held = await accountB();
    expect(held).toMatchObject({ isClosed: true, currentBalanceCents: null, userId: user.id, transactions: [{ externalId: 'b1', amountCents: 7_500, userId: user.id }] });

    p.accounts = [card(), card({ externalId: 'acc_b', name: 'Second card' })];
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, upserted: 1 });
    expect(await accountB()).toMatchObject({
      id: held.id, name: 'Second card', type: 'credit', isClosed: false, currentBalanceCents: 120_000,
      transactions: [{ externalId: 'b1', amountCents: 7_500 }, { externalId: 'b2', amountCents: 500 }],
    });
    await sync.syncConnection(conn.id);
    expect(await txIds(conn.id)).toEqual(['a1', 'b1', 'b2']);
    expect(p.seenCursors).toEqual([null, 'c1', 'c2']);
  });

  it('keeps syncing the rest of the bank when an account never comes back, logging only how many transactions it had', async () => {
    const p = new FakeProvider();
    const { conn } = await setup(p);
    const warnings: unknown[][] = [];
    const providers = { get: () => p } as unknown as Providers;
    const sync = new SyncService(db, providers, cipher, { ...silent, warn: (...args) => void warnings.push(args) });
    const lost = (id: string) => ({ ...txn(id, '2026-10-01', 7_500), accountExternalId: 'acc_lost' });
    p.script = [
      delta([lost('x1'), lost('x2'), txn('a1', '2026-10-01')], [], 'c1'),
      delta([txn('a2', '2026-10-02')], [], 'c2'),
      delta([lost('x3'), txn('a3', '2026-10-03')], ['x1'], 'c3'),
    ];
    for (let i = 0; i < 3; i++) expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, status: 'active' });

    expect(p.seenCursors).toEqual([null, 'c1', 'c2']);
    expect(await txIds(conn.id)).toEqual(['a1', 'a2', 'a3', 'x2', 'x3']);
    expect(await db.account.count({ where: { connectionId: conn.id } })).toBe(2);
    const message = 'saved transactions on accounts the bank did not list';
    expect(warnings).toEqual([[{ connectionId: conn.id, transactions: 2 }, message], [{ connectionId: conn.id, transactions: 1 }, message]]);
  });

  it('saves new, changed and posted transactions on a known account the sync does not list', async () => {
    const p = new FakeProvider();
    const { conn, sync } = await setup(p);
    p.script = [
      delta([txn('changed', '2026-10-01', 1_000), txn('hold', '2026-10-02', 2_000, true)], [], 'c1'),
      delta([txn('changed', '2026-10-01', 1_250), { ...txn('posted', '2026-10-03', 2_100), pendingExternalId: 'hold' }, txn('new', '2026-10-04')], ['hold'], 'c2'),
    ];
    await sync.syncConnection(conn.id);
    const hold = await db.transaction.findFirstOrThrow({ where: { externalId: 'hold' } });

    p.accounts = [];
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, upserted: 3, removed: 0 });
    expect(await txIds(conn.id)).toEqual(['changed', 'new', 'posted']);
    expect(await db.transaction.findFirstOrThrow({ where: { externalId: 'changed' } })).toMatchObject({ amountCents: 1_250 });
    // The same row under its new id, so what the owner did to it stays.
    expect(await db.transaction.findFirstOrThrow({ where: { externalId: 'posted' } })).toMatchObject({ id: hold.id, amountCents: 2_100, pending: false });
    expect(await db.account.findFirstOrThrow({ where: { connectionId: conn.id } })).toMatchObject({ name: 'Venture', isClosed: true, currentBalanceCents: 120_000 });
  });

  it('lists an account opened while the sync runs', async () => {
    const p = new FakeProvider();
    const { conn, sync } = await setup(p);
    p.syncTransactions = async () => {
      p.accounts = [card(), card({ externalId: 'acc_new', name: 'New card' })];
      return delta([{ ...txn('n1', '2026-10-01'), accountExternalId: 'acc_new' }], [], 'c1');
    };
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, accounts: 2, upserted: 1 });
    expect(await db.account.findFirstOrThrow({ where: { connectionId: conn.id, externalId: 'acc_new' } })).toMatchObject({ name: 'New card', isClosed: false });
  });

  it('ignores removals for transactions it never stored', async () => {
    const p = new FakeProvider();
    p.script = [delta([txn('a', '2026-10-01')], ['never-seen'], 'c1')];
    const { conn, sync } = await setup(p);
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, upserted: 1, removed: 0 });
  });

  it("files new purchases by the owner's saved rules, never transfers, debt payments or ones already categorized", async () => {
    const p = new FakeProvider();
    const named = (id: string, description: string, over: Partial<NormalizedTransaction> = {}) => ({ ...txn(id, '2026-10-01'), description, ...over });
    p.script = [
      delta(
        [
          named('tj', 'TRADER JOES #123'),
          named('tj-pharm', 'TRADER JOES PHARMACY'),
          named('costco', 'POS 4411', { merchantName: 'Costco' }),
          named('xfer', 'TRANSFER TO TRADER JOES SAVINGS', { category: 'TRANSFER_OUT' }),
          named('pay', 'TRADER JOES CARD PAYMENT', { category: 'LOAN_PAYMENTS' }),
          named('other', 'SHELL OIL'),
        ],
        [],
        'c1',
      ),
      // Modified: amounts change, and a later rule exists; categories already set stay.
      delta([named('tj', 'TRADER JOES #123', { amountCents: 1200 }), named('other', 'SHELL OIL', { amountCents: 900 })], [], 'c2'),
    ];
    const { user, conn, sync } = await setup(p);
    const other = await db.user.create({ data: { displayName: 'Someone else' } });
    const target = (userId: string, name: string, isArchived = false) =>
      db.categoryTarget.create({ data: { userId, name, cadence: 'monthly', amountCents: 10_000, isArchived, activeNameKey: isArchived ? null : name.toLowerCase() } });
    const groceries = await target(user.id, 'Groceries');
    const pharmacy = await target(user.id, 'Pharmacy');
    const bulk = await target(user.id, 'Bulk');
    const archived = await target(user.id, 'Old gas', true);
    const theirs = await target(other.id, 'Theirs');
    const rule = (userId: string, pattern: string, categoryTargetId: string, field = 'any') =>
      db.categorizationRule.create({ data: { userId, pattern, patternKey: pattern.toLowerCase(), categoryTargetId, field } });
    const tjRule = await rule(user.id, 'Trader Joes', groceries.id);
    const pharmRule = await rule(user.id, 'trader joes pharmacy', pharmacy.id);
    await rule(user.id, 'costco', bulk.id, 'merchant');
    await rule(user.id, 'shell', archived.id);
    await rule(other.id, 'shell', theirs.id); // another member's rule never files this user's purchases

    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, upserted: 6, categorized: 3 });
    const byId = async () =>
      Object.fromEntries(
        (await db.transaction.findMany({ where: { account: { connectionId: conn.id } } })).map((t) => [t.externalId, [t.categoryTargetId, t.categorySource, t.categoryRuleId]]),
      );
    expect(await byId()).toEqual({
      tj: [groceries.id, 'rule', tjRule.id],
      'tj-pharm': [pharmacy.id, 'rule', pharmRule.id], // the longer, more specific text wins
      costco: [bulk.id, 'rule', expect.any(String)],
      xfer: [null, null, null],
      pay: [null, null, null],
      other: [null, null, null],
    });

    // The user re-files the Trader Joe's purchase by hand; a new rule would now match SHELL.
    await db.transaction.updateMany({ where: { externalId: 'tj' }, data: { categoryTargetId: bulk.id, categorySource: 'user', categoryRuleId: null } });
    const shellRule = await rule(user.id, 'SHELL OIL', bulk.id);
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, upserted: 2, categorized: 1 });
    const after = await byId();
    expect(after.tj).toEqual([bulk.id, 'user', null]);
    expect(after.other).toEqual([bulk.id, 'rule', shellRule.id]);
  });

  it("keeps what the owner did to a pending purchase when it posts under a new id, also when the page is replayed", async () => {
    const p = new FakeProvider();
    const posted = (id: string, pendingId: string): NormalizedTransaction => ({ ...txn(id, '2026-10-03'), pendingExternalId: pendingId });
    const page = delta([posted('gift', 'p-gift'), posted('split', 'p-split'), posted('cleared', 'p-cleared')], ['p-gift', 'p-split', 'p-cleared'], 'c2');
    p.script = [delta(['p-gift', 'p-split', 'p-cleared'].map((id) => txn(id, '2026-10-01', 1000, true)), [], 'c1'), page, page];
    const { user, conn, sync } = await setup(p);
    const target = (name: string) =>
      db.categoryTarget.create({ data: { userId: user.id, name, cadence: 'monthly', amountCents: 10_000, activeNameKey: name.toLowerCase() } });
    const gifts = await target('Gifts');
    const food = await target('Food');
    await sync.syncConnection(conn.id);

    // Its owner files and shares one, splits another, and clears the category of the third.
    const row = (externalId: string) => db.transaction.findFirstOrThrow({ where: { externalId }, include: { splits: { orderBy: { position: 'asc' } } } });
    const before = { gift: await row('p-gift'), split: await row('p-split'), cleared: await row('p-cleared') };
    await db.transaction.update({ where: { id: before.gift.id }, data: { categoryTargetId: gifts.id, categorySource: 'user', isShared: true } });
    await db.transaction.update({
      where: { id: before.split.id },
      data: { categorySource: 'user', splits: { create: [{ categoryTargetId: gifts.id, amountCents: 400, position: 0 }, { categoryTargetId: food.id, amountCents: 600, position: 1 }] } },
    });
    await db.transaction.update({ where: { id: before.cleared.id }, data: { categorySource: 'user' } });
    // Would file all three if they came in as new purchases.
    for (const pattern of ['gift', 'split', 'cleared']) {
      await db.categorizationRule.create({ data: { userId: user.id, pattern, patternKey: pattern, categoryTargetId: food.id } });
    }

    for (const run of ['first', 'replayed']) {
      expect(await sync.syncConnection(conn.id), run).toMatchObject({ ok: true, upserted: 3, categorized: 0 });
      expect(await txIds(conn.id), run).toEqual(['cleared', 'gift', 'split']);
      expect(await row('gift'), run).toMatchObject({ id: before.gift.id, pending: false, date: '2026-10-03', categoryTargetId: gifts.id, categorySource: 'user', isShared: true });
      expect((await row('split')).splits.map((s) => [s.categoryTargetId, s.amountCents]), run).toEqual([[gifts.id, 400], [food.id, 600]]);
      expect(await row('cleared'), run).toMatchObject({ categoryTargetId: null, categorySource: 'user' });
    }
  });

  it('keeps a split adding up when the bank changes the amount, and clears one it cannot scale', async () => {
    const p = new FakeProvider();
    const { user, conn, sync } = await setup(p);
    const target = (name: string) =>
      db.categoryTarget.create({ data: { userId: user.id, name, cadence: 'monthly', amountCents: 10_000, activeNameKey: name.toLowerCase() } });
    const gifts = await target('Gifts');
    const food = await target('Food');
    const row = (externalId: string) => db.transaction.findFirstOrThrow({ where: { externalId }, include: { splits: { orderBy: { position: 'asc' } } } });
    const lines = async (externalId: string) => (await row(externalId)).splits.map((s) => [s.categoryTargetId, s.amountCents]);
    const sent = async (...txns: NormalizedTransaction[]) => {
      p.script.push(delta(txns, [], 'c'));
      expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true });
    };

    await sent(txn('modified', '2026-10-01', 10_000), txn('p-tip', '2026-10-01', 10_000, true), txn('refunded', '2026-10-01', 10_000));
    for (const externalId of ['modified', 'p-tip', 'refunded']) {
      await db.transaction.update({
        where: { id: (await row(externalId)).id },
        data: { categorySource: 'user', splits: { create: [{ categoryTargetId: gifts.id, amountCents: 4_000, position: 0 }, { categoryTargetId: food.id, amountCents: 6_000, position: 1 }] } },
      });
    }
    const original = await row('modified');

    // The same amount again: the very same lines.
    await sent(txn('modified', '2026-10-02', 10_000));
    expect((await row('modified')).splits).toEqual(original.splits);

    // Modified in place, and a pending one that posts under a new id with a tip.
    await sent(txn('modified', '2026-10-02', 12_000), { ...txn('tip', '2026-10-02', 12_001), pendingExternalId: 'p-tip' });
    expect(await lines('modified')).toEqual([[gifts.id, 4_800], [food.id, 7_200]]);
    expect(await lines('tip')).toEqual([[gifts.id, 4_800], [food.id, 7_201]]);
    expect(await row('modified')).toMatchObject({ categorySource: 'user', categoryTargetId: null });

    // Money out that becomes money in has no split to keep: it is uncategorized, so a rule may file it.
    await db.categorizationRule.create({ data: { userId: user.id, pattern: 'refunded', patternKey: 'refunded', categoryTargetId: food.id } });
    await sent(txn('refunded', '2026-10-02', -10_000));
    expect(await row('refunded')).toMatchObject({ splits: [], categorySource: 'rule', categoryTargetId: food.id });
  });

  it('leaves a posted purchase alone when its pending version is still stored beside it', async () => {
    const p = new FakeProvider();
    const posted = { ...txn('t1', '2026-10-03'), pendingExternalId: 'p1' };
    p.script = [delta([posted], [], 'c1'), delta([txn('p1', '2026-10-01', 1000, true), posted], ['p1'], 'c2')];
    const { conn, sync } = await setup(p);
    await sync.syncConnection(conn.id);
    await db.transaction.updateMany({ where: { externalId: 't1' }, data: { isShared: true, categorySource: 'user' } });

    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, upserted: 2, removed: 1 });
    expect(await txIds(conn.id)).toEqual(['t1']);
    expect(await db.transaction.findFirstOrThrow({ where: { externalId: 't1' } })).toMatchObject({ isShared: true, categorySource: 'user' });
  });
});

describe('DebtService', () => {
  it('fills in by hand only what the bank leaves out for a loan', async () => {
    const p = new FakeProvider();
    p.accounts = [card({ externalId: 'acc_car', name: 'Car loan', type: 'loan', subtype: 'auto' })];
    p.debts = [
      mapPlaidLoan({
        account_id: 'acc_car', interest_rate: { percentage: 6.49, type: 'fixed' }, next_payment_amount: null, next_payment_due_date: '2026-11-20',
      } as never),
    ];
    p.script = [delta([], [], 'c1')];
    const { user, conn, sync } = await setup(p);
    await sync.syncConnection(conn.id);

    const debts = new DebtService(db);
    const today = new Date('2026-11-05T12:00:00Z');
    const fromBank = { aprBps: 649, aprSource: 'provider', nextPaymentDueDate: '2026-11-20', dueDateSource: 'provider' };
    const [synced] = await debts.listDebts(user.id, today);
    expect(synced).toMatchObject({ ...fromBank, minimumPaymentCents: null, missing: ['minimumPayment'] });

    await debts.setManualTerms(user.id, synced!.accountId, { minimumPaymentCents: 52540 });
    const [merged] = await debts.listDebts(user.id, today);
    expect(merged).toMatchObject({ ...fromBank, minimumPaymentCents: 52540, minimumPaymentSource: 'manual', missing: [] });
  });

  it('merges provider terms with manual overrides and reports gaps', async () => {
    const p = new FakeProvider();
    p.accounts = [card(), card({ externalId: 'acc_no_liabilities', name: 'Quicksilver', currentBalanceCents: 50000 })];
    p.debts = [
      {
        accountExternalId: 'acc_card', aprBps: 2499, aprs: [], minimumPaymentCents: 4000, nextPaymentDueDate: '2026-11-20',
        lastStatementBalanceCents: 110000, lastStatementDate: '2026-10-25', lastPaymentCents: null, lastPaymentDate: null, isOverdue: false,
        loanDetails: null,
      },
    ];
    p.script = [delta([], [], 'c1')];
    const { user, conn, sync } = await setup(p);
    await sync.syncConnection(conn.id);

    const debts = new DebtService(db);
    const bare = await db.account.findFirstOrThrow({ where: { connectionId: conn.id, externalId: 'acc_no_liabilities' } });
    await debts.setManualTerms(user.id, bare.id, { aprBps: 2799, paymentDueDay: 15 });

    const view = await debts.listDebts(user.id, new Date('2026-11-05T12:00:00Z'));
    expect(view.map((d) => d.name)).toEqual(['Venture', 'Quicksilver']); // largest balance first
    expect(view[0]).toMatchObject({ aprBps: 2499, aprSource: 'provider', manualPaymentDueDay: null, missing: [] });

    // The recurring rule is returned as entered, even when this month clamps it (31 → Nov 30).
    await debts.setManualTerms(user.id, bare.id, { paymentDueDay: 31 });
    const clamped = (await debts.listDebts(user.id, new Date('2026-11-05T12:00:00Z')))[1];
    expect(clamped).toMatchObject({ nextPaymentDueDate: '2026-11-30', manualPaymentDueDay: 31 });
    expect(view[1]).toMatchObject({
      aprBps: 2799, aprSource: 'manual', nextPaymentDueDate: '2026-11-15', dueDateSource: 'manual', manualPaymentDueDay: 15, missing: ['minimumPayment'],
    });
    expect(await debts.setManualTerms('someone-else', bare.id, { aprBps: 1 })).toBeNull();
  });
});
