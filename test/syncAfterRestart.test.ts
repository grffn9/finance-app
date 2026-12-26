import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startSyncScheduler, type SyncScheduler } from '../src/jobs/syncScheduler.js';
import { TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import { type SyncOutcome, SyncService } from '../src/services/syncService.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const silent = { info() {}, warn() {}, error() {} };

describe('the first run after a start', () => {
  let scheduler: SyncScheduler;
  const syncAll = vi.fn(async (): Promise<SyncOutcome[]> => []);
  const start = (firstRunMs: number) => (scheduler = startSyncScheduler({ intervalMinutes: 360, firstRunMs, sync: { syncAll }, log: silent }));
  beforeEach(() => {
    syncAll.mockClear();
    vi.useFakeTimers();
  });
  afterEach(async () => {
    await scheduler.stop();
    vi.useRealTimers();
  });

  it('comes when it is due, and the interval counts from there', async () => {
    start(HOUR);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(syncAll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(syncAll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6 * HOUR - 1);
    expect(syncAll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(syncAll).toHaveBeenCalledTimes(2);
  });

  it('never comes when the server stops before', async () => {
    const s = start(HOUR);
    await s.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('when the first run is due', () => {
  const db = new PrismaClient();
  const now = Date.parse('2026-12-25T22:09:00Z');
  const service = (allowed: string[] | null = null) =>
    new SyncService(db, {} as Providers, new TokenCipher(Buffer.alloc(32, 1).toString('base64')), silent, allowed && new Set(allowed));
  const bank = (name: string, hoursAgo: number | null, status = 'active') =>
    db.user.create({
      data: {
        displayName: name,
        accessEmails: { create: { email: `${name}@example.com` } },
        connections: {
          create: { provider: 'plaid', externalId: name, institutionName: name, status, lastSyncedAt: hoursAgo === null ? null : new Date(now - hoursAgo * HOUR) },
        },
      },
    });
  beforeEach(() => db.user.deleteMany());
  afterAll(() => db.$disconnect());

  it('is an interval after the bank that was synced longest ago', async () => {
    await bank('alex', 1);
    await bank('blair', 4);
    expect(await service().firstSyncDelay(360, now)).toBe(2 * HOUR);
  });

  it('is a minute after the start when a sync is overdue or a bank was never synced', async () => {
    await bank('alex', 7);
    expect(await service().firstSyncDelay(360, now)).toBe(MINUTE);
    await db.user.deleteMany();
    await bank('blair', null);
    expect(await service().firstSyncDelay(360, now)).toBe(MINUTE);
  });

  it('ignores banks that a sync would skip or that keep failing, and is never later than the interval', async () => {
    expect(await service().firstSyncDelay(360, now)).toBe(6 * HOUR);
    await bank('alex', 100, 'reauth_required');
    await bank('blair', 100, 'error');
    await bank('casey', 100);
    await bank('drew', -1);
    expect(await service(['drew@example.com']).firstSyncDelay(360, now)).toBe(6 * HOUR);
  });
});
