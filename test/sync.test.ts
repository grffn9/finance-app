import { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { NormalizedAccount, NormalizedDebtProfile, NormalizedTransaction, TransactionSyncResult } from '../src/domain/types.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import type { TellerClient, TellerTransaction } from '../src/providers/teller/client.js';
import { TellerProvider } from '../src/providers/teller/provider.js';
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
  subtype: 'credit_card',
  currency: 'USD',
  isClosed: false,
  currentBalanceCents: 120000,
  availableBalanceCents: 380000,
  creditLimitCents: null,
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
  pending,
});

/** Scriptable fake: each sync pops the next scripted result. */
class FakeProvider implements DataProvider {
  accounts: NormalizedAccount[] = [card()];
  debts: NormalizedDebtProfile[] = [];
  script: Array<TransactionSyncResult | Error> = [];
  seenCursors: Array<string | null> = [];
  constructor(readonly name: 'plaid' | 'teller') {}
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
  const externalId = `${provider.name}_ext_${Math.random().toString(36).slice(2)}`;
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

describe('SyncService — delta (Plaid-style)', () => {
  it('applies adds, modifies, removes and advances the cursor', async () => {
    const p = new FakeProvider('plaid');
    p.script = [
      { kind: 'delta', upserted: [txn('a', '2026-10-01'), txn('b', '2026-10-02', 500, true)], removedExternalIds: [], nextCursor: 'c1' },
      { kind: 'delta', upserted: [txn('b', '2026-10-02', 550, false)], removedExternalIds: ['a'], nextCursor: 'c2' },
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
    const p = new FakeProvider('plaid');
    p.script = [
      { kind: 'delta', upserted: [txn('a', '2026-10-01')], removedExternalIds: [], nextCursor: 'c1' },
      new ProviderError('plaid', 'transient', 'INSTITUTION_DOWN', 'down'),
      { kind: 'delta', upserted: [], removedExternalIds: [], nextCursor: 'c2' },
    ];
    const { conn, sync } = await setup(p);
    await sync.syncConnection(conn.id);
    const failed = await sync.syncConnection(conn.id);
    expect(failed).toMatchObject({ ok: false, status: 'active' }); // transient: status untouched
    await sync.syncConnection(conn.id);
    expect(p.seenCursors).toEqual([null, 'c1', 'c1']);
  });

  it('flags re-auth and stops syncing until the user reconnects', async () => {
    const p = new FakeProvider('plaid');
    p.script = [new ProviderError('plaid', 'reauth_required', 'ITEM_LOGIN_REQUIRED', 'login')];
    const { conn, sync } = await setup(p);
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: false, status: 'reauth_required' });
    expect(await sync.syncConnection(conn.id)).toMatchObject({ ok: false, status: 'reauth_required' });
    expect(p.seenCursors).toHaveLength(1);
  });

  it('marks accounts the provider stops returning as closed', async () => {
    const p = new FakeProvider('plaid');
    p.accounts = [card(), card({ externalId: 'acc_old', name: 'Old card' })];
    p.script = [
      { kind: 'delta', upserted: [], removedExternalIds: [], nextCursor: 'c1' },
      { kind: 'delta', upserted: [], removedExternalIds: [], nextCursor: 'c2' },
    ];
    const { conn, sync } = await setup(p);
    await sync.syncConnection(conn.id);
    p.accounts = [card()];
    await sync.syncConnection(conn.id);
    expect((await db.account.findFirstOrThrow({ where: { connectionId: conn.id, externalId: 'acc_old' } })).isClosed).toBe(true);
  });
});

describe('SyncService — window (Teller-style)', () => {
  it('deletes local transactions in the window that the provider no longer returns', async () => {
    const p = new FakeProvider('teller');
    p.script = [
      {
        kind: 'window',
        upserted: [txn('old', '2026-08-01'), txn('pend', '2026-10-30', 900, true), txn('keep', '2026-10-20')],
        windowStart: '1970-01-01',
        accountExternalIds: ['acc_card'],
        nextCursor: '2026-11-01',
      },
      {
        // pending "pend" posted under a new id; "old" is outside the window and must survive
        kind: 'window',
        upserted: [txn('keep', '2026-10-20'), txn('posted', '2026-10-31', 900)],
        windowStart: '2026-10-02',
        accountExternalIds: ['acc_card'],
        nextCursor: '2026-11-05',
      },
    ];
    const { conn, sync } = await setup(p);
    await sync.syncConnection(conn.id);
    const second = await sync.syncConnection(conn.id);
    expect(second).toMatchObject({ ok: true, removed: 1 });
    expect(await txIds(conn.id)).toEqual(['keep', 'old', 'posted']);
  });
});

describe('TellerProvider pagination', () => {
  it('pages until an empty page and filters to the window', async () => {
    const t = (id: string, date: string): TellerTransaction => ({
      id, account_id: 'acc_card', amount: '-1.00', date, description: id, status: 'posted', type: 'card_payment', running_balance: null,
    });
    const pages: TellerTransaction[][] = [[t('t3', '2026-11-04'), t('t2', '2026-10-15')], [t('t1', '2026-09-01')], []];
    const calls: Array<string | undefined> = [];
    const client = {
      listTransactions: async (_tok: string, _acc: string, q: { from_id?: string }) => {
        calls.push(q.from_id);
        return pages.shift() ?? [];
      },
    } as unknown as TellerClient;
    const provider = new TellerProvider(client, () => new Date('2026-11-05T10:00:00Z'));
    const res = await provider.syncTransactions({ accessToken: 'tok', externalId: 'enr' }, '2026-11-01', [card()]);
    expect(calls).toEqual([undefined, 't2', 't1']);
    expect(res).toMatchObject({ kind: 'window', windowStart: '2026-10-02', nextCursor: '2026-11-05' });
    expect(res.upserted.map((x) => x.externalId)).toEqual(['t3', 't2']); // t1 is before the window
  });
});

describe('DebtService', () => {
  it('merges provider terms with manual overrides and reports gaps', async () => {
    const p = new FakeProvider('plaid');
    p.accounts = [card(), card({ externalId: 'acc_teller_like', name: 'Quicksilver', currentBalanceCents: 50000 })];
    p.debts = [
      {
        accountExternalId: 'acc_card', aprBps: 2499, aprs: [], minimumPaymentCents: 4000, nextPaymentDueDate: '2026-11-20',
        lastStatementBalanceCents: 110000, lastStatementDate: '2026-10-25', lastPaymentCents: null, lastPaymentDate: null, isOverdue: false,
      },
    ];
    p.script = [{ kind: 'delta', upserted: [], removedExternalIds: [], nextCursor: 'c1' }];
    const { user, conn, sync } = await setup(p);
    await sync.syncConnection(conn.id);

    const debts = new DebtService(db);
    const bare = await db.account.findFirstOrThrow({ where: { connectionId: conn.id, externalId: 'acc_teller_like' } });
    await debts.setManualTerms(user.id, bare.id, { aprBps: 2799, paymentDueDay: 15 });

    const view = await debts.listDebts(user.id, new Date('2026-11-05T12:00:00Z'));
    expect(view.map((d) => d.name)).toEqual(['Venture', 'Quicksilver']); // largest balance first
    expect(view[0]).toMatchObject({ aprBps: 2499, aprSource: 'provider', missing: [] });
    expect(view[1]).toMatchObject({
      aprBps: 2799, aprSource: 'manual', nextPaymentDueDate: '2026-11-15', dueDateSource: 'manual', missing: ['minimumPayment'],
    });
    expect(await debts.setManualTerms('someone-else', bare.id, { aprBps: 1 })).toBeNull();
  });
});
