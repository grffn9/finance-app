import { createDb } from '../src/db.js';
import type { PlaidClient } from 'plaid';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { API_KEY_VIEWER, userViewer } from '../src/domain/ownership.js';
import { PlaidProvider } from '../src/providers/plaid/provider.js';
import type { Providers } from '../src/providers/registry.js';

const db = createDb();
const silent = { info() {}, warn() {}, error() {} };
const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});

let services: ReturnType<typeof createServices>;
let alex: string;
let blair: string;

beforeEach(async () => {
  await db.user.deleteMany();
  await db.connection.deleteMany();

  // Plaid, without leaving the process. The public token 'n' links the Item 'item-n', always at the same bank with the
  // same two accounts under new ids: what Plaid answers when a bank is linked again from scratch.
  const plaidAccount = (n: string, key: string, mask: string, type: string, subtype: string, name: string) => ({
    account_id: `${key}-${n}`, mask, type, subtype, name, official_name: null, balances: { current: 1000, available: null, limit: null, iso_currency_code: 'USD' },
  });
  const client = {
    item: {
      exchangePublicToken: async ({ public_token: n }: { public_token: string }) => ({ access_token: n, item_id: `item-${n}` }),
      get: async () => ({ item: { institution_id: 'ins_1', institution_name: 'Test Bank' } }),
      remove: async () => ({}),
    },
    institutions: { getById: async () => ({ institution: { institution_id: 'ins_1', name: 'Test Bank' } }) },
    accounts: {
      get: async ({ access_token: n }: { access_token: string }) => ({
        accounts: [plaidAccount(n, 'card', '1234', 'credit', 'credit card', 'Rewards Card'), plaidAccount(n, 'chk', '5678', 'depository', 'checking', 'Checking')],
      }),
    },
    transactions: { sync: async () => ({ added: [], modified: [], removed: [], next_cursor: 'c1', has_more: false }) },
    liabilities: { get: async () => ({ liabilities: { credit: null, mortgage: null, student: null } }) },
  } as unknown as PlaidClient;
  const plaid = new PlaidProvider(client, env);
  services = createServices(env, silent, { db, providers: { plaid, get: () => plaid } as Providers });

  alex = (await db.user.create({ data: { displayName: 'Alex' } })).id;
  blair = (await db.user.create({ data: { displayName: 'Blair' } })).id;
});
afterAll(async () => {
  await db.user.deleteMany();
  await db.$disconnect();
});

const link = async (userId: string, publicToken: string) => {
  const { connectionId, sync } = await services.connections.plaidExchange(userId, publicToken);
  expect(sync).toMatchObject({ ok: true, accounts: 2 });
  return connectionId;
};
/** What `viewer` is told about each account they see: [bank link, account, the link holding its copy]. */
const warnings = async (viewer: string, ownerId?: string) =>
  (await services.records.listConnections(userViewer(viewer), 'household', ownerId)).flatMap((c) =>
    // Card first: accounts made in the same millisecond come in either order.
    [...c.accounts].sort((a, b) => b.name.localeCompare(a.name)).map((a) => [c.id, a.name, a.possibleDuplicate?.connectionId ?? null]),
  );
const accountId = async (connectionId: string, name: string) => (await db.account.findFirstOrThrow({ where: { connectionId, name } })).id;

describe('a bank linked twice', () => {
  it('flags both copies of each account when two Plaid items have the same institution, mask, type and name', async () => {
    const first = await link(alex, '1');
    expect(await warnings(alex)).toEqual([[first, 'Rewards Card', null], [first, 'Checking', null]]);

    const second = await link(alex, '2');
    expect(second).not.toBe(first);
    expect(await warnings(alex, alex)).toEqual([
      [first, 'Rewards Card', second], [first, 'Checking', second], [second, 'Rewards Card', first], [second, 'Checking', first],
    ]);
    const [bank] = await services.records.listConnections(userViewer(alex), 'personal');
    expect(bank!.accounts.find((a) => a.name === 'Rewards Card')!.possibleDuplicate).toEqual({
      accountId: await accountId(second, 'Rewards Card'), connectionId: second, userId: alex, ownerDisplayName: 'Alex',
      institutionName: 'Test Bank', connectionStatus: 'active', name: 'Rewards Card', mask: '1234',
    });

    // Nothing is merged or hidden: both still count until one is removed.
    expect(await services.debts.listDebts(alex)).toHaveLength(2);
    await services.connections.remove(alex, first);
    expect(await warnings(alex)).toEqual([[second, 'Rewards Card', null], [second, 'Checking', null]]);
  });

  it('flags a disconnected bank that was linked again from scratch', async () => {
    const old = await link(alex, '1');
    await services.sync.markStatus('plaid', 'item-1', 'disconnected', 'Access was revoked');
    const fresh = await link(alex, '2');

    const banks = await services.records.listConnections(userViewer(alex), 'household', alex);
    expect(banks.map((c) => [c.id, c.status, c.accounts[0]!.possibleDuplicate?.connectionStatus])).toEqual([
      [old, 'disconnected', 'active'], [fresh, 'active', 'disconnected'],
    ]);
  });

  it('says nothing about an account that is closed, or when the same item is linked again', async () => {
    const first = await link(alex, '1');
    expect(await link(alex, '1')).toBe(first);
    expect((await warnings(alex)).every(([, , copy]) => copy === null)).toBe(true);

    const second = await link(alex, '2');
    await db.account.update({ where: { id: await accountId(first, 'Checking') }, data: { isClosed: true } });
    expect(await warnings(alex)).toEqual([
      [first, 'Rewards Card', second], [first, 'Checking', null], [second, 'Rewards Card', first], [second, 'Checking', null],
    ]);
  });
});

describe('a joint account linked by two members', () => {
  it('tells nobody while both copies are private', async () => {
    const alexBank = await link(alex, '1');
    const before = await services.records.listConnections(userViewer(alex), 'household');
    const blairBank = await link(blair, '2');

    // Exactly what Alex saw before Blair linked it: not even a hint.
    expect(await services.records.listConnections(userViewer(alex), 'household')).toEqual(before);
    expect(await warnings(alex)).toEqual([[alexBank, 'Rewards Card', null], [alexBank, 'Checking', null]]);
    expect(await warnings(blair)).toEqual([[blairBank, 'Rewards Card', null], [blairBank, 'Checking', null]]);
  });

  it('warns only the member who can see both copies, and only about the shared account', async () => {
    const alexBank = await link(alex, '1');
    const blairBank = await link(blair, '2');
    const joint = await accountId(blairBank, 'Checking');
    await services.records.setSharing(userViewer(blair), 'account', joint, true);

    const alexSees = [[alexBank, 'Rewards Card', null], [alexBank, 'Checking', blairBank], [blairBank, 'Checking', alexBank]];
    expect(await warnings(alex)).toEqual(alexSees);
    expect(await warnings(alex, blair)).toEqual(alexSees.slice(2));
    // Alex's copy is private, so sharing must not tell Blair that Alex has linked this account too.
    expect(await warnings(blair)).toEqual([[blairBank, 'Rewards Card', null], [blairBank, 'Checking', null]]);
    expect(JSON.stringify(await services.records.listConnections(userViewer(blair), 'household'))).not.toContain(alex);

    // Once both are shared, both know. Sharing the whole bank counts too.
    await services.records.setSharing(userViewer(alex), 'connection', alexBank, true);
    expect(await warnings(blair)).toEqual([
      [alexBank, 'Rewards Card', blairBank], [alexBank, 'Checking', blairBank], [blairBank, 'Rewards Card', alexBank], [blairBank, 'Checking', alexBank],
    ]);
    expect(await warnings(alex)).toEqual(alexSees); // Blair's card is still private

    // Private again: the warning goes away with it.
    await services.records.setSharing(userViewer(blair), 'account', joint, false);
    expect((await warnings(alex)).every(([, , copy]) => copy === null)).toBe(true);
  });

  it('shows APP_API_KEY, which reads every record, both copies', async () => {
    await link(alex, '1');
    await link(blair, '2');
    const banks = await services.records.listConnections(API_KEY_VIEWER, 'household');
    expect(banks.flatMap((c) => c.accounts).every((a) => a.possibleDuplicate !== null)).toBe(true);
  });
});
