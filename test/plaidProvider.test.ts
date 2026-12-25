import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Plaid, type PlaidClient } from 'plaid';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Env, loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import { PlaidProvider } from '../src/providers/plaid/provider.js';
import type { Providers } from '../src/providers/registry.js';
import { ConnectionService } from '../src/services/connectionService.js';
import { SyncService } from '../src/services/syncService.js';

const db = new PrismaClient();
const cipher = new TokenCipher(Buffer.alloc(32, 1).toString('base64'));
const silent = { info() {}, warn() {}, error() {} };

/** An error like the ones the Plaid client throws. */
const plaidError = (error_type: string, error_code: string) =>
  new Plaid.BadRequestError({ error_type, error_code, error_message: error_code } as Plaid.PlaidError);

/** A Plaid client that never leaves the process: a bank with no accounts. Override a call to change what it answers. */
function fakeClient(over: Record<string, () => Promise<unknown>> = {}): PlaidClient {
  const calls = {
    linkTokenCreate: async () => ({ link_token: 'link-1' }),
    itemPublicTokenExchange: async () => ({ access_token: 'access-1', item_id: 'item-1' }),
    itemGet: async () => ({ item: { item_id: 'item-1', institution_id: 'ins_1', institution_name: 'Item Bank' } }),
    institutionsGetById: async () => ({ institution: { institution_id: 'ins_1', name: 'Looked Up Bank' } }),
    accountsGet: async () => ({ accounts: [] }),
    transactionsSync: async () => ({ added: [], modified: [], removed: [], next_cursor: 'c1', has_more: false }),
    liabilitiesGet: async () => ({ liabilities: { credit: null, mortgage: null, student: null } }),
    ...over,
  };
  return {
    link: { createToken: calls.linkTokenCreate },
    item: { exchangePublicToken: calls.itemPublicTokenExchange, get: calls.itemGet },
    institutions: { getById: calls.institutionsGetById },
    accounts: { get: calls.accountsGet },
    transactions: { sync: calls.transactionsSync },
    liabilities: { get: calls.liabilitiesGet },
  } as unknown as PlaidClient;
}

function connectionService(client: PlaidClient) {
  const plaid = new PlaidProvider(client, {} as Env);
  const providers = { plaid, get: () => plaid } as Providers;
  return new ConnectionService(db, providers, cipher, new SyncService(db, providers, cipher, silent));
}

beforeEach(async () => {
  await db.user.deleteMany();
  await db.connection.deleteMany();
});
afterAll(async () => {
  await db.$disconnect();
});

describe('linking a bank through Plaid', () => {
  const link = async (client: PlaidClient) => {
    const user = await db.user.create({ data: { displayName: 'Test User' } });
    return connectionService(client).plaidExchange(user.id, 'public-1');
  };
  const down = async () => {
    throw plaidError('INSTITUTION_ERROR', 'INSTITUTION_DOWN');
  };

  it('stores the connection under the name the institution lookup gives', async () => {
    const res = await link(fakeClient());

    expect(res).toMatchObject({ institutionName: 'Looked Up Bank', sync: { ok: true } });
    expect(await db.connection.findFirstOrThrow()).toMatchObject({ externalId: 'item-1', institutionId: 'ins_1', institutionName: 'Looked Up Bank' });
  });

  it("stores the connection under the Item's own bank name when the institution lookup fails", async () => {
    const res = await link(fakeClient({ institutionsGetById: down }));

    expect(res).toMatchObject({ institutionName: 'Item Bank', sync: { ok: true } });
    const conn = await db.connection.findFirstOrThrow();
    expect(conn).toMatchObject({ externalId: 'item-1', institutionId: 'ins_1', institutionName: 'Item Bank', status: 'active' });
    expect(cipher.decrypt(conn.accessTokenCiphertext!, connectionAad('plaid', 'item-1'))).toBe('access-1');
  });

  it('stores the connection under a placeholder name when the item lookup fails', async () => {
    const res = await link(fakeClient({ itemGet: down }));

    expect(res).toMatchObject({ institutionName: 'Unknown institution', sync: { ok: true } });
    const conn = await db.connection.findFirstOrThrow();
    expect(conn).toMatchObject({ externalId: 'item-1', institutionId: null, institutionName: 'Unknown institution', status: 'active' });
    expect(cipher.decrypt(conn.accessTokenCiphertext!, connectionAad('plaid', 'item-1'))).toBe('access-1');
  });

  it('keeps the bank name it already had when a re-linked Item cannot be looked up', async () => {
    await link(fakeClient());

    const res = await link(fakeClient({ itemGet: down }));

    expect(res.institutionName).toBe('Looked Up Bank');
    expect(await db.connection.findFirstOrThrow()).toMatchObject({ institutionId: 'ins_1', institutionName: 'Looked Up Bank' });
  });

  it('reports a failed token exchange and stores nothing', async () => {
    const itemPublicTokenExchange = async () => {
      throw plaidError('INVALID_INPUT', 'INVALID_PUBLIC_TOKEN');
    };

    await expect(link(fakeClient({ itemPublicTokenExchange }))).rejects.toMatchObject({ name: 'ProviderError', code: 'INVALID_PUBLIC_TOKEN' });
    expect(await db.connection.count()).toBe(0);
  });
});

describe('a bank whose name could not be looked up while linking', () => {
  const PLACEHOLDER = { institutionId: null, institutionName: 'Unknown institution' };
  const down = async (): Promise<never> => {
    throw plaidError('INSTITUTION_ERROR', 'INSTITUTION_DOWN');
  };

  /** Links a bank while Plaid can't say which one it is. `itemGet` then answers what the test sets. */
  async function linkUnnamed() {
    const itemGet = vi.fn(down as () => Promise<unknown>);
    const service = connectionService(fakeClient({ itemGet }));
    const user = await db.user.create({ data: { displayName: 'Test User' } });
    const { connectionId } = await service.plaidExchange(user.id, 'public-1');
    expect(await stored()).toMatchObject(PLACEHOLDER);
    itemGet.mockClear();
    return { itemGet, connectionId, reconnect: () => service.reauthComplete(user.id, connectionId) };
  }
  const stored = () => db.connection.findFirstOrThrow();
  const sync = (client: PlaidClient, connectionId: string) => {
    const plaid = new PlaidProvider(client, {} as Env);
    return new SyncService(db, { plaid, get: () => plaid } as Providers, cipher, silent).syncConnection(connectionId);
  };

  it('gets its real name and ID from a later sync', async () => {
    const { connectionId } = await linkUnnamed();

    expect(await sync(fakeClient(), connectionId)).toMatchObject({ ok: true });

    expect(await stored()).toMatchObject({ institutionId: 'ins_1', institutionName: 'Looked Up Bank' });
  });

  it('gets its real name and ID from Reconnect', async () => {
    const { itemGet, reconnect } = await linkUnnamed();
    itemGet.mockResolvedValue({ item: { item_id: 'item-1', institution_id: 'ins_1', institution_name: 'Item Bank' } });

    expect(await reconnect()).toMatchObject({ ok: true });

    expect(await stored()).toMatchObject({ institutionId: 'ins_1', institutionName: 'Looked Up Bank' });
  });

  it('is linked under its real name when the first sync can look it up', async () => {
    const itemGet = vi.fn(async (): Promise<unknown> => ({ item: { item_id: 'item-1', institution_id: 'ins_1', institution_name: 'Item Bank' } }));
    itemGet.mockImplementationOnce(down);
    const user = await db.user.create({ data: { displayName: 'Test User' } });

    const res = await connectionService(fakeClient({ itemGet })).plaidExchange(user.id, 'public-1');

    expect(res.institutionName).toBe('Looked Up Bank');
  });

  it('keeps the placeholder, and the synced data, when the lookup fails again', async () => {
    const { connectionId } = await linkUnnamed();
    const itemGet = vi.fn(down);
    const transactionsSync = async () => ({ added: [], modified: [], removed: [], next_cursor: 'c2', has_more: false });

    expect(await sync(fakeClient({ itemGet, transactionsSync }), connectionId)).toMatchObject({ ok: true, status: 'active' });

    expect(itemGet).toHaveBeenCalledTimes(1);
    expect(await stored()).toMatchObject({ ...PLACEHOLDER, status: 'active', lastSyncError: null, transactionsCursor: 'c2' });
  });

  it('is looked up only after the synced data is stored, and without a long wait', async () => {
    const { connectionId } = await linkUnnamed();
    let cursorAtLookup: string | null = null;
    const itemGet = vi.fn(async (_request?: unknown, _options?: { timeoutInSeconds?: number }) => {
      cursorAtLookup = (await stored()).transactionsCursor;
      return down();
    });
    const transactionsSync = async () => ({ added: [], modified: [], removed: [], next_cursor: 'c2', has_more: false });

    await sync(fakeClient({ itemGet, transactionsSync }), connectionId);

    expect(cursorAtLookup).toBe('c2');
    expect(itemGet.mock.calls[0]![1]?.timeoutInSeconds).toBeLessThanOrEqual(5);
  });

  it('is not looked up again once it has a name', async () => {
    const { connectionId } = await linkUnnamed();
    await sync(fakeClient(), connectionId);
    const itemGet = vi.fn(down);
    const institutionsGetById = vi.fn(down);

    expect(await sync(fakeClient({ itemGet, institutionsGetById }), connectionId)).toMatchObject({ ok: true });

    expect(itemGet).not.toHaveBeenCalled();
    expect(institutionsGetById).not.toHaveBeenCalled();
    expect(await stored()).toMatchObject({ institutionId: 'ins_1', institutionName: 'Looked Up Bank' });
  });
});

describe('the webhook address given to Plaid', () => {
  const webhookFor = async (PUBLIC_BASE_URL: string) => {
    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: process.env.DATABASE_URL,
      APP_API_KEY: 'k'.repeat(32),
      TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
      PUBLIC_BASE_URL,
    });
    const linkTokenCreate = vi.fn(async (_request: { webhook?: string }) => ({ link_token: 'link-1' }));
    await new PlaidProvider(fakeClient({ linkTokenCreate } as never), env).createLinkToken({ userId: 'user-1' });
    return linkTokenCreate.mock.calls[0]![0].webhook;
  };

  it.each(['https://money.example', 'https://money.example/'])('is the webhook route under %s', async (base) => {
    expect(await webhookFor(base)).toBe('https://money.example/webhooks/plaid');
  });

  it('is left out when PUBLIC_BASE_URL is blank', async () => {
    expect(await webhookFor('')).toBeUndefined();
  });
});

describe('Plaid webhooks about revoked access', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: process.env.DATABASE_URL,
    APP_API_KEY: 'k'.repeat(32),
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  });
  const bankAccount = (account_id: string, current: number) => ({
    account_id, name: account_id, type: 'depository', subtype: 'checking', balances: { current, available: current, limit: null, iso_currency_code: 'USD' },
  });

  let app: FastifyInstance;
  let services: ReturnType<typeof createServices>;
  /** What the bank answers when asked for its accounts; a test changes it to change the bank. */
  let accountsGet: () => Promise<unknown>;
  const bankReturns = (...accounts: unknown[]) => {
    accountsGet = async () => ({ accounts });
  };

  beforeEach(async () => {
    const plaid = new PlaidProvider(fakeClient({ accountsGet: () => accountsGet() }), env);
    // Signatures have their own check; here every webhook counts as signed.
    const providers = { plaid, plaidWebhooks: { verify: async () => true }, get: () => plaid } as unknown as Providers;
    services = createServices(env, silent, { providers });
    app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web') });

    bankReturns(bankAccount('kept', 100), bankAccount('revoked', 50));
    const user = await db.user.create({ data: { displayName: 'Test User' } });
    await services.connections.plaidExchange(user.id, 'public-1');
  });
  afterEach(async () => {
    await app.close();
  });

  const webhook = async (payload: Record<string, unknown>) => {
    const res = await app.inject({ method: 'POST', url: '/webhooks/plaid', payload: { webhook_type: 'ITEM', item_id: 'item-1', ...payload } });
    expect(res.statusCode).toBe(200);
  };
  const connection = () => db.connection.findFirstOrThrow({ select: { status: true, statusReason: true, lastSyncError: true } });
  const accounts = () => db.account.findMany({ orderBy: { externalId: 'asc' }, select: { externalId: true, isClosed: true, currentBalanceCents: true } });
  /** The work happens after the reply, so wait for it. */
  const eventually = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 4000, interval: 20 });

  it('closes only the revoked account and keeps syncing the others', async () => {
    bankReturns(bankAccount('kept', 175));

    await webhook({ webhook_code: 'USER_ACCOUNT_REVOKED', account_id: 'revoked' });

    await eventually(async () => {
      expect(await accounts()).toEqual([
        { externalId: 'kept', isClosed: false, currentBalanceCents: 17_500 },
        { externalId: 'revoked', isClosed: true, currentBalanceCents: 5_000 },
      ]);
    });
    expect(await connection()).toMatchObject({ status: 'active', statusReason: null });
    expect(await services.sync.syncAll()).toMatchObject([{ ok: true, accounts: 1 }]);
  });

  it('closes the revoked account even when the bank cannot be reached', async () => {
    accountsGet = async () => {
      throw plaidError('INSTITUTION_ERROR', 'INSTITUTION_DOWN');
    };

    await webhook({ webhook_code: 'USER_ACCOUNT_REVOKED', account_id: 'revoked' });

    await eventually(async () => {
      expect(await accounts()).toMatchObject([{ externalId: 'kept', isClosed: false }, { externalId: 'revoked', isClosed: true }]);
      expect(await connection()).toMatchObject({ status: 'active', lastSyncError: expect.any(String) });
    });
  });

  it('leaves the revoked account closed when a sync that started before the webhook still saw it', async () => {
    const before = [bankAccount('kept', 100), bankAccount('revoked', 50)];
    let calls = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    accountsGet = async () => {
      if (++calls > 1) return { accounts: [bankAccount('kept', 100)] };
      await held;
      return { accounts: before };
    };
    const running = services.sync.syncByExternalId('plaid', 'item-1');
    await eventually(async () => expect(calls).toBe(1));

    await webhook({ webhook_code: 'USER_ACCOUNT_REVOKED', account_id: 'revoked' });
    await eventually(async () => expect(await accounts()).toMatchObject([{ isClosed: false }, { isClosed: true }]));
    release();
    await running;

    await eventually(async () => {
      expect(calls).toBe(2);
      expect(await accounts()).toMatchObject([{ isClosed: false }, { isClosed: true }]);
    });
  });

  it('disconnects the whole bank when access to all of it is revoked', async () => {
    await webhook({ webhook_code: 'USER_PERMISSION_REVOKED' });

    await eventually(async () => expect(await connection()).toMatchObject({ status: 'disconnected', statusReason: 'USER_PERMISSION_REVOKED' }));
    expect(await services.sync.syncAll()).toEqual([]);
  });
});
