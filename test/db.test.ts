// How the app opens its database: which file DATABASE_URL names, how dates are stored in it, and that
// requests running at the same time can't end up in each other's transactions.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '../src/db.js';
import { databaseUrl, isPostgresUrl } from '../src/lib/databaseUrl.js';

const prismaDir = fileURLToPath(new URL('../prisma/', import.meta.url));
const file = (path: string) => `file:${path.replace(/\\/g, '/')}`;
const testFile = process.env.DATABASE_URL!.replace(/^file:/, '');

const db = createDb();
const raw = new DatabaseSync(testFile);

beforeEach(async () => {
  await db.user.deleteMany();
});
afterAll(async () => {
  await db.user.deleteMany();
  raw.close();
  await db.$disconnect();
});

describe('DATABASE_URL', () => {
  it('names the same file as before Prisma 7: a relative path starts from prisma/, not the current folder', () => {
    expect(databaseUrl('file:./dev.db')).toBe(file(resolve(prismaDir, 'dev.db')));
    expect(databaseUrl('file:dev.db')).toBe(file(resolve(prismaDir, 'dev.db')));
    expect(databaseUrl('file:../data/dev.db')).toBe(file(resolve(prismaDir, '../data/dev.db')));
  });

  it('leaves an absolute path alone', () => {
    const absolute = file(resolve(tmpdir(), 'finance.db'));
    expect(databaseUrl(absolute)).toBe(absolute);
    if (process.platform !== 'win32') expect(databaseUrl('file:/data/finance.db')).toBe('file:/data/finance.db');
  });

  it('keeps spaces and percent signs as they are, and ignores connection options', () => {
    expect(databaseUrl('file:./my data%20.db?connection_limit=1')).toBe(file(resolve(prismaDir, 'my data%20.db')));
  });

  it('passes a Postgres address through', () => {
    const url = 'postgresql://me:pw@localhost:5432/finance?schema=public';
    expect(databaseUrl(url)).toBe(url);
    expect(isPostgresUrl(url)).toBe(true);
    expect(isPostgresUrl('file:./postgres.db')).toBe(false);
  });

  it('refuses anything else, without repeating it, since it can hold a password', () => {
    expect(() => databaseUrl('dev.db')).toThrow(/DATABASE_URL must start with file:/);
    expect(() => databaseUrl('mysql://me:hunter2@host/db')).toThrow(/^(?!.*hunter2)/);
    expect(() => databaseUrl(undefined)).toThrow(/DATABASE_URL is not set/);
  });
});

describe('dates', () => {
  it('are stored as milliseconds, like the rows Prisma 6 wrote, so old and new ones sort and filter together', async () => {
    const at = (iso: string) => new Date(iso);
    const old = raw.prepare('INSERT INTO "User" ("id", "displayName", "createdAt") VALUES (?, ?, ?)');
    old.run('old-1', 'Old one', at('2026-01-01T00:00:00.123Z').getTime());
    old.run('old-3', 'Old three', at('2026-03-01T00:00:00Z').getTime());
    await db.user.create({ data: { id: 'new-2', displayName: 'New two', createdAt: at('2026-02-01T00:00:00.456Z') } });

    expect(raw.prepare(`SELECT typeof("createdAt") AS type, "createdAt" AS value FROM "User" WHERE "id" = 'new-2'`).get()).toEqual({
      type: 'integer',
      value: at('2026-02-01T00:00:00.456Z').getTime(),
    });
    const all = await db.user.findMany({ orderBy: { createdAt: 'asc' } });
    expect(all.map((u) => [u.id, u.createdAt.toISOString()])).toEqual([
      ['old-1', '2026-01-01T00:00:00.123Z'],
      ['new-2', '2026-02-01T00:00:00.456Z'],
      ['old-3', '2026-03-01T00:00:00.000Z'],
    ]);
    expect((await db.user.findMany({ where: { createdAt: { gte: at('2026-02-01T00:00:00.456Z') } }, orderBy: { id: 'asc' } })).map((u) => u.id)).toEqual(['new-2', 'old-3']);
    expect((await db.user.findMany({ where: { createdAt: { lt: at('2026-02-01T00:00:00.456Z') } } })).map((u) => u.id)).toEqual(['old-1']);
  });
});

describe('requests at the same time', () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const names = async () => (await db.user.findMany({ orderBy: { displayName: 'asc' } })).map((u) => u.displayName);

  it("keeps a write that was made while another request's transaction failed", async () => {
    let other!: Promise<unknown>;
    await expect(
      db.$transaction(async (tx) => {
        await tx.user.create({ data: { displayName: 'Rolled back' } });
        other = db.user.create({ data: { displayName: 'Kept' } }).then(); // Prisma starts a query at `then`
        await pause(100);
        throw new Error('failed on purpose');
      }),
    ).rejects.toThrow('failed on purpose');
    await other;
    expect(await names()).toEqual(['Kept']);
  });

  it("never shows a request another one's unfinished changes", async () => {
    let seen!: Promise<number>;
    await expect(
      db.$transaction(async (tx) => {
        await tx.user.create({ data: { displayName: 'Rolled back' } });
        seen = db.user.count().then((n) => n);
        await pause(100);
        throw new Error('failed on purpose');
      }),
    ).rejects.toThrow('failed on purpose');
    expect(await seen).toBe(0);
  });

  it('runs transactions one after the other', async () => {
    const add = (name: string) =>
      db.$transaction(async (tx) => {
        const before = await tx.user.count();
        await pause(20);
        await tx.user.create({ data: { displayName: `${before} ${name}` } });
      });
    await Promise.all(['a', 'b', 'c'].map(add));
    expect((await names()).map((n) => n[0])).toEqual(['0', '1', '2']);
  });
});

it('works again after a commit failed because somebody else was reading the file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finance-app-busy-'));
  const url = file(join(dir, 'busy.db'));
  // Both use createDb: on Linux and macOS, two different copies of SQLite in one process don't see each other's locks.
  const [busy, other] = [createDb(url, { busyTimeoutMs: 50 }), createDb(url)];
  const note = (text: string) => busy.$transaction((tx) => tx.$executeRaw`INSERT INTO "Note" VALUES (${text})`);
  const notes = () => other.$queryRaw<{ text: string }[]>`SELECT "text" FROM "Note"`;
  try {
    await other.$executeRaw`CREATE TABLE "Note" ("text" TEXT)`;
    await other.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT * FROM "Note"`; // holds a read lock until this transaction ends, which blocks a commit
      await expect(note('lost')).rejects.toThrow();
    });
    await note('kept');
    expect(await notes()).toEqual([{ text: 'kept' }]);
  } finally {
    await busy.$disconnect();
    await other.$disconnect();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
