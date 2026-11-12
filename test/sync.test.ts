import { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { NormalizedAccount, NormalizedDebtProfile, NormalizedTransaction, TransactionSyncResult } from '../src/domain/types.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import { type DataProvider, ProviderError } from '../src/providers/types.js';
import { DebtService } from '../src/services/debtService.js';
import { SyncService } from '../src/services/syncService.js';

const db = new PrismaClient();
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

  it('ignores removals for transactions it never stored', async () => {
    const p = new FakeProvider();
    p.script = [delta([txn('a', '2026-10-01')], ['never-seen'], 'c1')];
    const { conn, sync } = await setup(p);
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: true, upserted: 1, removed: 0 });
  });
});

describe('DebtService', () => {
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
