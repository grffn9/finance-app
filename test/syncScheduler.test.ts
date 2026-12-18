import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedAccount, TransactionSyncResult } from '../src/domain/types.js';
import { startSyncScheduler, type SyncAllRunner, type SyncScheduler } from '../src/jobs/syncScheduler.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import type { DataProvider } from '../src/providers/types.js';
import { type SyncOutcome, SyncService } from '../src/services/syncService.js';

const db = new PrismaClient();
const cipher = new TokenCipher(Buffer.alloc(32, 1).toString('base64'));
const silent = { info() {}, warn() {}, error() {} };
const MINUTE = 60_000;

/** A promise the test resolves by hand, to hold a sync "in flight". */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

let scheduler: SyncScheduler | undefined;
const start = (intervalMinutes: number, sync: SyncAllRunner, log = silent) =>
  (scheduler = startSyncScheduler({ intervalMinutes, sync, log }));

afterEach(async () => {
  await scheduler?.stop();
  scheduler = undefined;
  vi.useRealTimers();
});

describe('sync scheduler (fake runner)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('runs syncAll once per interval', async () => {
    const sync = { syncAll: vi.fn(async (): Promise<SyncOutcome[]> => []) };
    expect(start(15, sync).enabled).toBe(true);

    await vi.advanceTimersByTimeAsync(15 * MINUTE - 1);
    expect(sync.syncAll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sync.syncAll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(sync.syncAll).toHaveBeenCalledTimes(3);
  });

  it('honors intervals longer than the longest delay Node timers allow', async () => {
    const DAY = 24 * 60 * MINUTE;
    const sync = { syncAll: vi.fn(async (): Promise<SyncOutcome[]> => []) };
    start(30 * 24 * 60, sync); // 30 days: over 2^31 - 1 ms, which Node would turn into 1 ms

    await vi.advanceTimersByTimeAsync(30 * DAY - 1);
    expect(sync.syncAll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sync.syncAll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30 * DAY - 1);
    expect(sync.syncAll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync.syncAll).toHaveBeenCalledTimes(2);
  });

  it('does nothing when the interval is 0', async () => {
    const sync = { syncAll: vi.fn(async (): Promise<SyncOutcome[]> => []) };
    const s = start(0, sync);
    expect(s.enabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(sync.syncAll).not.toHaveBeenCalled();
  });

  it('skips a tick while the previous run is still going', async () => {
    const gate = deferred<SyncOutcome[]>();
    let running = 0;
    let maxRunning = 0;
    const sync = {
      syncAll: vi.fn(async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        try {
          return await gate.promise;
        } finally {
          running--;
        }
      }),
    };
    start(1, sync);

    await vi.advanceTimersByTimeAsync(MINUTE); // first run starts and hangs
    await vi.advanceTimersByTimeAsync(5 * MINUTE); // five more ticks, all skipped
    expect(sync.syncAll).toHaveBeenCalledTimes(1);

    gate.resolve([]);
    await vi.advanceTimersByTimeAsync(MINUTE); // next tick after it finished runs again
    expect(sync.syncAll).toHaveBeenCalledTimes(2);
    expect(maxRunning).toBe(1);
  });

  it('keeps ticking after a run throws', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const sync = {
      syncAll: vi
        .fn<() => Promise<SyncOutcome[]>>()
        .mockRejectedValueOnce(new Error('database is locked'))
        .mockResolvedValue([]),
    };
    start(10, sync, log);

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(log.error).toHaveBeenCalledWith({ err: 'database is locked' }, 'scheduled sync failed');
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(sync.syncAll).toHaveBeenCalledTimes(2);
  });

  it('keeps ticking after the runner throws synchronously', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const syncAll = vi
      .fn<() => Promise<SyncOutcome[]>>()
      .mockImplementationOnce(() => {
        throw new Error('sync boom');
      })
      .mockImplementation(() => Promise.resolve([]));
    start(10, { syncAll }, log);

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(log.error).toHaveBeenCalledWith({ err: 'sync boom' }, 'scheduled sync failed');
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(syncAll).toHaveBeenCalledTimes(3);
  });

  it('stop() clears the timer and waits for the run in progress', async () => {
    const gate = deferred<SyncOutcome[]>();
    const sync = { syncAll: vi.fn(() => gate.promise) };
    const s = start(5, sync);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    let stopped = false;
    const stopping = s.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false); // still waiting for the in-flight run
    gate.resolve([]);
    await stopping;
    expect(stopped).toBe(true);

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(sync.syncAll).toHaveBeenCalledTimes(1);
    await s.stop(); // idempotent
  });
});

// ─── With the real SyncService on the throwaway test database ───────────────────

const account: NormalizedAccount = {
  externalId: 'acc_chk',
  name: 'Checking',
  officialName: null,
  mask: '0001',
  type: 'depository',
  subtype: 'checking',
  currency: 'USD',
  isClosed: false,
  currentBalanceCents: 50_000,
  availableBalanceCents: 50_000,
  creditLimitCents: null,
  apyBps: null,
  supportsTransactions: true,
};

/** Per-connection behaviour, keyed by the item's externalId. */
class FakeProvider implements DataProvider {
  readonly name = 'plaid' as const;
  failing = new Set<string>();
  /** When set, syncTransactions waits on it (to hold a sync in flight). */
  gate?: Promise<void>;
  seenCursors: Array<{ item: string; cursor: string | null }> = [];
  inFlight = 0;
  maxInFlight = 0;

  async fetchAccounts(c: { externalId: string }) {
    if (this.failing.has(c.externalId)) throw new Error('bank exploded');
    return [account];
  }
  async syncTransactions(c: { externalId: string }, cursor: string | null): Promise<TransactionSyncResult> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      this.seenCursors.push({ item: c.externalId, cursor });
      if (this.gate) await this.gate;
      const n = cursor ? Number(cursor.slice(1)) + 1 : 1;
      return {
        upserted: [
          {
            externalId: `${c.externalId}_t${n}`,
            accountExternalId: account.externalId,
            amountCents: 1000,
            currency: 'USD',
            date: '2026-12-01',
            description: 'Coffee',
            merchantName: null,
            category: null,
            categoryDetailed: null,
            pending: false,
          },
        ],
        removedExternalIds: [],
        nextCursor: `c${n}`,
      };
    } finally {
      this.inFlight--;
    }
  }
  async fetchDebtProfiles() {
    return [];
  }
  async revoke() {}
}

async function connection(provider: FakeProvider, externalId: string) {
  const user = await db.user.create({ data: { displayName: externalId } });
  return db.connection.create({
    data: {
      userId: user.id,
      provider: provider.name,
      externalId,
      institutionName: 'Test Bank',
      accessTokenCiphertext: cipher.encrypt('tok', connectionAad(provider.name, externalId)),
    },
  });
}

describe('sync scheduler (real SyncService)', () => {
  beforeEach(async () => {
    await db.user.deleteMany();
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  it("syncs every user's connections; one failing connection doesn't stop the others", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const p = new FakeProvider();
    const a = await connection(p, 'item_a');
    const b = await connection(p, 'item_b');
    const c = await connection(p, 'item_c');
    p.failing.add('item_b');
    const sync = new SyncService(db, { get: () => p } as unknown as Providers, cipher, silent);
    const syncAll = vi.spyOn(sync, 'syncAll');

    start(60, sync);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    await vi.waitFor(() => expect(syncAll).toHaveBeenCalledTimes(1));
    const results = await syncAll.mock.results[0]!.value;

    expect(results).toHaveLength(3);
    const byId = new Map(results.map((r: SyncOutcome) => [r.connectionId, r]));
    expect(byId.get(a.id)).toMatchObject({ ok: true });
    expect(byId.get(b.id)).toMatchObject({ ok: false, error: 'bank exploded' });
    expect(byId.get(c.id)).toMatchObject({ ok: true });
    expect((await db.connection.findUniqueOrThrow({ where: { id: c.id } })).transactionsCursor).toBe('c1');
  });

  it('keeps going when a connection throws outside the provider call', async () => {
    const p = new FakeProvider();
    const a = await connection(p, 'item_a');
    const b = await connection(p, 'item_b');
    const sync = new SyncService(db, { get: () => p } as unknown as Providers, cipher, silent);
    const real = sync.syncConnection.bind(sync);
    vi.spyOn(sync, 'syncConnection').mockImplementation(async (id) => {
      if (id === a.id) throw new Error('database is locked');
      return real(id);
    });

    const results = await sync.syncAll();
    expect(results.find((r) => r.connectionId === a.id)).toMatchObject({ ok: false, error: 'database is locked' });
    expect(results.find((r) => r.connectionId === b.id)).toMatchObject({ ok: true });
  });

  it('never runs a connection twice at once with a webhook, and the cursor and snapshots stay correct', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const p = new FakeProvider();
    const conn = await connection(p, 'item_a');
    const sync = new SyncService(db, { get: () => p } as unknown as Providers, cipher, silent);
    const gate = deferred<void>();
    p.gate = gate.promise;

    start(1, sync);
    await vi.advanceTimersByTimeAsync(MINUTE); // scheduled run starts and holds the connection
    await vi.waitFor(() => expect(p.seenCursors).toHaveLength(1));
    // A webhook burst and more ticks arrive while it's running.
    const webhooks = [sync.syncByExternalId('plaid', 'item_a'), sync.syncByExternalId('plaid', 'item_a')];
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(p.inFlight).toBe(1);

    p.gate = undefined;
    gate.resolve();
    await Promise.all(webhooks);
    await scheduler!.stop();

    expect(p.maxInFlight).toBe(1);
    // The scheduled run, then one coalesced follow-up for both webhooks, each from the last cursor.
    expect(p.seenCursors.map((s) => s.cursor)).toEqual([null, 'c1']);
    expect((await db.connection.findUniqueOrThrow({ where: { id: conn.id } })).transactionsCursor).toBe('c2');
    const txns = await db.transaction.findMany({ where: { account: { connectionId: conn.id } }, orderBy: { externalId: 'asc' } });
    expect(txns.map((t) => t.externalId)).toEqual(['item_a_t1', 'item_a_t2']);
    // Each run appended a balance snapshot rather than overwriting one.
    expect(await db.balanceSnapshot.count({ where: { account: { connectionId: conn.id } } })).toBe(2);
  });
});
