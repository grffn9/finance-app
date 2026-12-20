// A database from before logins existed, taken through the real steps: the schema update the app runs
// at start, the server itself, `npm run user:login`, and signing in. Every row here is made up.
import { PrismaClient } from '@prisma/client';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';
import { SyncService } from '../src/services/syncService.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'finance-app-old-database-'));
const databaseUrl = `file:${join(dir, 'old.db').replace(/\\/g, '/')}`;
const encryptionKey = Buffer.alloc(32, 7).toString('base64');
const cipher = new TokenCipher(encryptionKey);

/** Nothing inherited but what a process needs to start, so a developer's real keys can't reach the server. */
const bare = Object.fromEntries(
  ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE'].flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]])),
) as NodeJS.ProcessEnv;
const appEnv: NodeJS.ProcessEnv = {
  ...bare,
  DOTENV_CONFIG_PATH: join(dir, 'no.env'),
  NODE_ENV: 'production',
  DATABASE_URL: databaseUrl,
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: encryptionKey,
  SYNC_INTERVAL_MINUTES: '0',
};

const node = (args: string[], env: NodeJS.ProcessEnv = {}) => {
  const res = spawnSync(process.execPath, args, { cwd: repo, env: { ...appEnv, ...env }, encoding: 'utf8' });
  return { status: res.status, output: `${res.stdout}${res.stderr}` };
};
/** What `npm run user:login -- <args>` runs. */
const userLogin = (args: string[], password?: string) =>
  node(['--import', 'tsx', 'src/jobs/userLogin.ts', ...args], password === undefined ? {} : { NEW_USER_PASSWORD: password });

async function withDb<T>(body: (db: PrismaClient) => Promise<T>): Promise<T> {
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    return await body(db);
  } finally {
    await db.$disconnect();
  }
}

// ─── The old rows ─────────────────────────────────────────────────────────────

const T = Date.UTC(2026, 10, 20); // how Prisma stores a DateTime in SQLite
const tokens = { 'item-first': 'access-made-up-first', 'item-second': 'access-made-up-second' };
const connections = Object.entries(tokens).map(([externalId, token], i) => ({
  id: `conn-${i + 1}`,
  userId: 'person-1',
  provider: 'plaid',
  externalId,
  institutionId: `ins_${i + 1}`,
  institutionName: ['First Example Bank', 'Second Example Bank'][i]!,
  accessTokenCiphertext: cipher.encrypt(token, connectionAad('plaid', externalId)),
  transactionsCursor: `cursor-of-${externalId}`,
  lastSyncedAt: T,
  createdAt: T + i,
  updatedAt: T,
}));
const accounts = ['Checking', 'Savings', 'Card', 'Loan', 'Second Checking', 'Second Card'].map((name, i) => ({
  id: `acc-${i + 1}`,
  connectionId: i < 4 ? 'conn-1' : 'conn-2',
  externalId: `ext-acc-${i + 1}`,
  name,
  type: name.includes('Card') ? 'credit' : name === 'Loan' ? 'loan' : 'depository',
  currentBalanceCents: 10_000 * (i + 1) + i,
  createdAt: T + i,
  updatedAt: T,
}));
const transactions = Array.from({ length: 60 }, (_, i) => ({
  id: `txn-${String(i).padStart(2, '0')}`,
  accountId: accounts[i % accounts.length]!.id,
  externalId: `ext-txn-${i}`,
  amountCents: i % 7 === 0 ? -5_000 - i : 1_000 + i,
  date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`,
  description: `MADE UP PURCHASE ${i}`,
  updatedAt: T,
}));
const oldRows: Record<string, Record<string, string | number>[]> = {
  User: [{ id: 'person-1', displayName: 'Example Person', createdAt: T }],
  Connection: connections,
  Account: accounts,
  Transaction: transactions,
  BalanceSnapshot: accounts.map((a) => ({ id: `snap-${a.id}`, accountId: a.id, currentCents: a.currentBalanceCents, capturedAt: T })),
  DebtProfile: [{ accountId: 'acc-3', aprBps: 2499, minimumPaymentCents: 3500, updatedAt: T }],
  ManualDebtTerms: [{ accountId: 'acc-4', aprBps: 650, minimumPaymentCents: 12_000, updatedAt: T }],
  SimulationForm: [{ id: 'household', formJson: '{}', updatedAt: T }],
  SimulationRun: [{ id: 'run-1', status: 'done', formJson: '{}', inputsJson: '{}', createdAt: T }],
};

/** Every row of every old table, with the columns it had then. */
type Contents = Record<string, Record<string, unknown>[]>;
async function readContents(db: PrismaClient, columns: Record<string, string[]>): Promise<Contents> {
  const out: Contents = {};
  for (const [table, names] of Object.entries(columns)) {
    out[table] = await db.$queryRawUnsafe(`SELECT ${names.map((n) => `"${n}"`).join(', ')} FROM "${table}" ORDER BY 1`);
  }
  return out;
}

// ─── The server ───────────────────────────────────────────────────────────────

let server: ChildProcess | undefined;
let serverLog = '';
let baseUrl = '';

async function startServer() {
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => resolve(free));
    });
  });
  baseUrl = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: repo, env: { ...appEnv, HOST: '127.0.0.1', PORT: String(port) } });
  for (const stream of [server.stdout!, server.stderr!]) stream.on('data', (chunk) => (serverLog += chunk));
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && server.exitCode === null) {
    if (await fetch(`${baseUrl}/healthz`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`The server did not start:\n${serverLog}`);
}

async function stopServer() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const gone = new Promise((r) => server!.once('exit', r));
  server.kill();
  await gone;
}

const signIn = async (username: string, password: string) => {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  return { status: res.status, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! };
};
const get = (path: string, cookie: string) => fetch(`${baseUrl}${path}`, { headers: { cookie } });

// ─── The steps ────────────────────────────────────────────────────────────────

let before: Contents;
let afterPush: Contents;
let oldColumns: Record<string, string[]>;
let tooEarly: ReturnType<typeof node>;
let push: ReturnType<typeof node>;

beforeAll(async () => {
  writeFileSync(join(dir, 'old.db'), ''); // an empty file is an empty SQLite database
  before = await withDb(async (db) => {
    const schema = readFileSync(new URL('./fixtures/database-2026-11.sql', import.meta.url), 'utf8');
    for (const statement of schema.replace(/^--.*$/gm, '').split(/;\s*$/m)) if (statement.trim()) await db.$executeRawUnsafe(statement);
    await db.$transaction(
      Object.entries(oldRows).flatMap(([table, rows]) =>
        rows.map((row) => {
          const names = Object.keys(row);
          return db.$executeRawUnsafe(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, ...Object.values(row));
        }),
      ),
    );
    oldColumns = {};
    for (const table of Object.keys(oldRows)) {
      const info = await db.$queryRawUnsafe<{ name: string }[]>(`SELECT name FROM pragma_table_info('${table}')`);
      oldColumns[table] = info.map((c) => c.name);
    }
    return readContents(db, oldColumns);
  });
  tooEarly = userLogin(['--username', 'example'], 'made-up-password');
  // The same command the container runs before the server (see Dockerfile).
  push = node(['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate']);
  if (push.status !== 0) return;
  afterPush = await withDb((db) => readContents(db, oldColumns));
  await startServer();
}, 120_000);

afterAll(async () => {
  await stopServer();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

describe('a database from before logins', () => {
  it('starts out with the old tables, and the command says to update them first', () => {
    expect(oldColumns.User).toEqual(['id', 'displayName', 'createdAt']);
    expect(oldColumns.Connection).not.toContain('isShared');
    expect(tooEarly.status).toBe(1);
    expect(tooEarly.output).toContain('does not have the current tables yet');
  });

  it('gets the current tables without a data loss warning, and keeps every old value', async () => {
    expect(push.output).toContain('Your database is now in sync with your Prisma schema');
    expect(push.output).not.toMatch(/data loss|warning|reset|drop/i);
    expect(push.status).toBe(0);
    expect(before.Transaction).toHaveLength(60);
    expect(afterPush).toEqual(before);
    // At start the server fills in the new owner columns, which also moves updatedAt. Nothing else changes.
    const withoutUpdatedAt = (all: Contents) => Object.entries(all).map(([table, rows]) => [table, rows.map(({ updatedAt: _, ...row }) => row)]);
    expect(withoutUpdatedAt(await withDb((db) => readContents(db, oldColumns)))).toEqual(withoutUpdatedAt(before));
  });

  it('lets the person sign in with the command and see everything they had', async () => {
    const set = userLogin(['--username', 'Example', '--admin'], 'made-up-password');
    expect(set.output).toContain('"Example Person" (id person-1) has 2 connections, 6 accounts and 60 transactions.');
    expect(set.output).toContain('"Example Person" can now sign in as example and is an admin.');
    expect(set.output).not.toContain('made-up-password');
    expect(set.status).toBe(0);

    const { status, cookie } = await signIn('example', 'made-up-password');
    expect(status).toBe(200);
    expect(await (await get('/api/auth/me', cookie)).json()).toMatchObject({ user: { id: 'person-1', isAdmin: true } });

    const seen = (await (await get('/api/connections?scope=personal', cookie)).json()) as {
      institutionName: string;
      accounts: { id: string; name: string; currentBalanceCents: number }[];
    }[];
    expect(seen.map((c) => c.institutionName)).toEqual(['First Example Bank', 'Second Example Bank']);
    const pick = (a: { id: string; name: string; currentBalanceCents: number }) => [a.id, a.name, a.currentBalanceCents];
    expect(seen.flatMap((c) => c.accounts.map(pick))).toEqual(accounts.map(pick));

    const listed = (await (await get('/api/transactions?scope=personal&limit=200', cookie)).json()) as { id: string; accountId: string; amountCents: number }[];
    const brief = (rows: { id: string; accountId: string; amountCents: number }[]) => rows.map((t) => `${t.id} ${t.accountId} ${t.amountCents}`).sort();
    expect(brief(listed)).toEqual(brief(transactions));

    const debts = (await (await get('/api/debts?scope=personal', cookie)).json()) as { totalOwedCents: number };
    expect(debts.totalOwedCents).toBe([2, 3, 5].reduce((sum, i) => sum + accounts[i]!.currentBalanceCents, 0));
  });

  it('resets a forgotten password, which signs the person out everywhere', async () => {
    const old = await signIn('example', 'made-up-password');
    const reset = userLogin(['--person', 'example person'], 'another-password');
    expect(reset.output).toMatch(/ended \d+ sessions?/);
    expect(reset.output).toContain('is an admin'); // --admin was left out: they keep it
    expect((await get('/api/auth/me', old.cookie)).status).toBe(401);
    expect((await signIn('example', 'made-up-password')).status).toBe(401);
    expect((await signIn('example', 'another-password')).status).toBe(200);
  });

  it('keeps the bank tokens and continues the next sync from the old cursor', async () => {
    await stopServer();
    await withDb(async (db) => {
      const stored = await db.connection.findMany({ orderBy: { id: 'asc' } });
      expect(stored.map((c) => c.accessTokenCiphertext)).toEqual(connections.map((c) => c.accessTokenCiphertext));

      const asked: { accessToken: string; cursor: string | null }[] = [];
      const bank = {
        fetchAccounts: async () => [],
        syncTransactions: async (creds: { accessToken: string }, cursor: string | null) => {
          asked.push({ accessToken: creds.accessToken, cursor });
          return { upserted: [], removedExternalIds: [], nextCursor: `${cursor}-next` };
        },
        fetchDebtProfiles: async () => [],
      };
      const sync = new SyncService(db, { get: () => bank } as unknown as Providers, new TokenCipher(encryptionKey), { info() {}, warn() {}, error() {} });
      expect((await sync.syncAll()).map((r) => r.ok)).toEqual([true, true]);
      expect(asked).toEqual(Object.entries(tokens).map(([item, accessToken]) => ({ accessToken, cursor: `cursor-of-${item}` })));
      expect(await db.transaction.count()).toBe(60);
    });
  });
});
