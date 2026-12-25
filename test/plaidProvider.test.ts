import { PrismaClient } from '@prisma/client';
import type { PlaidApi } from 'plaid';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/config/env.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import { PlaidProvider } from '../src/providers/plaid/provider.js';
import type { Providers } from '../src/providers/registry.js';
import { ConnectionService } from '../src/services/connectionService.js';
import { SyncService } from '../src/services/syncService.js';

const db = new PrismaClient();
const cipher = new TokenCipher(Buffer.alloc(32, 1).toString('base64'));
const silent = { info() {}, warn() {}, error() {} };

/** An error shaped like the ones the Plaid client throws. */
const plaidError = (error_type: string, error_code: string) =>
  Object.assign(new Error(error_code), { response: { data: { error_type, error_code, error_message: error_code } } });

/** A Plaid client that never leaves the process: a bank with no accounts. Override a call to change what it answers. */
function fakeClient(over: Record<string, () => Promise<unknown>> = {}): PlaidApi {
  return {
    itemPublicTokenExchange: async () => ({ data: { access_token: 'access-1', item_id: 'item-1' } }),
    itemGet: async () => ({ data: { item: { item_id: 'item-1', institution_id: 'ins_1', institution_name: 'Item Bank' } } }),
    institutionsGetById: async () => ({ data: { institution: { institution_id: 'ins_1', name: 'Looked Up Bank' } } }),
    accountsGet: async () => ({ data: { accounts: [] } }),
    transactionsSync: async () => ({ data: { added: [], modified: [], removed: [], next_cursor: 'c1', has_more: false } }),
    liabilitiesGet: async () => ({ data: { liabilities: { credit: null, mortgage: null, student: null } } }),
    ...over,
  } as unknown as PlaidApi;
}

function connectionService(client: PlaidApi) {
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
  const link = async (client: PlaidApi) => {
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
