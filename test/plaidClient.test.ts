import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Env, loadEnv } from '../src/config/env.js';
import { createPlaidClient } from '../src/providers/plaid/client.js';
import { PlaidProvider } from '../src/providers/plaid/provider.js';
import { PlaidWebhookVerifier } from '../src/providers/plaid/webhook.js';
import { webhookKey } from './plaidWebhookFixtures.js';

// The real Plaid SDK, with `fetch` replaced so that nothing leaves the process.

const settings = (over: Partial<Env> = {}): Env => ({
  ...loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: process.env.DATABASE_URL,
    APP_API_KEY: 'k'.repeat(32),
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    PLAID_CLIENT_ID: 'test-client',
    PLAID_SECRET: 'test-secret',
  }),
  ...over,
});
const creds = { accessToken: 'access-1', externalId: 'item-1' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Plaid answers each call with what `answer` returns for its path. */
function plaid(answer: (path: string, init: RequestInit) => Response | Promise<Response>, env = settings()) {
  const calls: { url: string; headers: Headers; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, headers: new Headers(init.headers as Record<string, string>), body: JSON.parse(init.body as string) });
    return answer(new URL(url).pathname, init);
  });
  const client = createPlaidClient(env);
  return { client, provider: new PlaidProvider(client, env), calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('requests to Plaid', () => {
  it.each([
    ['sandbox', 'https://sandbox.plaid.com/accounts/get'],
    ['production', 'https://production.plaid.com/accounts/get'],
  ] as const)('go to the %s environment with the keys and the pinned API version', async (PLAID_ENV, url) => {
    vi.stubEnv('PLAID_VERSION', '2019-05-29');
    const { provider, calls } = plaid(() => json({ accounts: [] }), settings({ PLAID_ENV }));

    await provider.fetchAccounts(creds);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url, body: { access_token: 'access-1' } });
    expect(calls[0]!.headers.get('PLAID-CLIENT-ID')).toBe('test-client');
    expect(calls[0]!.headers.get('PLAID-SECRET')).toBe('test-secret');
    expect(calls[0]!.headers.get('Plaid-Version')).toBe('2020-09-14');
  });

  it('ask for a link token with the products for a new bank, and without them for a reconnect', async () => {
    const { provider, calls } = plaid(() => json({ link_token: 'link-1' }));
    const common = { client_name: 'Household Finance', language: 'en', country_codes: ['US'], user: { client_user_id: 'u1' } };

    expect(await provider.createLinkToken({ userId: 'u1' })).toBe('link-1');
    await provider.createLinkToken({ userId: 'u1', accessToken: 'access-1' });

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/link/token/create', '/link/token/create']);
    expect(calls[0]!.body).toEqual({ ...common, products: ['transactions'], required_if_supported_products: [], transactions: { days_requested: 730 } });
    expect(calls[1]!.body).toEqual({ ...common, access_token: 'access-1' });
  });

  it('exchange a public token and look the bank up', async () => {
    const { provider, calls } = plaid((path) =>
      json({
        '/item/public_token/exchange': { access_token: 'access-1', item_id: 'item-1' },
        '/item/get': { item: { item_id: 'item-1', institution_id: 'ins_1', institution_name: 'Item Bank' } },
        '/institutions/get_by_id': { institution: { institution_id: 'ins_1', name: 'Looked Up Bank' } },
      }[path]),
    );

    expect(await provider.exchangePublicToken('public-1')).toEqual({
      accessToken: 'access-1', itemId: 'item-1', institutionId: 'ins_1', institutionName: 'Looked Up Bank',
    });
    expect(calls.map((c) => c.body)).toEqual([
      { public_token: 'public-1' },
      { access_token: 'access-1' },
      { institution_id: 'ins_1', country_codes: ['US'] },
    ]);
  });

  it('page through transactions, sending no cursor the first time', async () => {
    const pages = [
      { added: [{ transaction_id: 't1', account_id: 'a1', amount: 12.34, iso_currency_code: 'USD', date: '2026-10-01', name: 'Shop', pending: false }], modified: [], removed: [], next_cursor: 'c1', has_more: true },
      { added: [], modified: [], removed: [{ transaction_id: 'gone' }], next_cursor: 'c2', has_more: false },
    ];
    const { provider, calls } = plaid(() => json(pages.shift()));

    expect(await provider.syncTransactions(creds, null)).toMatchObject({
      upserted: [{ externalId: 't1', amountCents: 1234, date: '2026-10-01' }], removedExternalIds: ['gone'], nextCursor: 'c2',
    });
    expect(calls.map((c) => [new URL(c.url).pathname, c.body])).toEqual([
      ['/transactions/sync', { access_token: 'access-1', count: 500 }],
      ['/transactions/sync', { access_token: 'access-1', cursor: 'c1', count: 500 }],
    ]);
  });

  it('fetch debts, remove an Item and fetch a webhook key', async () => {
    const key = await webhookKey('key-1');
    const { client, provider, calls } = plaid((path) =>
      json({
        '/liabilities/get': { liabilities: { credit: [{ account_id: 'card' }], mortgage: null, student: null } },
        '/item/remove': { request_id: 'r1' },
        '/webhook_verification_key/get': { key: key.jwk },
      }[path]),
    );

    expect(await provider.fetchDebtProfiles(creds)).toMatchObject([{ accountExternalId: 'card' }]);
    await provider.revoke(creds);
    expect(await new PlaidWebhookVerifier(client).verify('{}', await key.sign('{}'))).toBe(true);

    expect(calls.map((c) => c.body)).toEqual([{ access_token: 'access-1' }, { access_token: 'access-1' }, { key_id: 'key-1' }]);
  });
});

describe('failures from Plaid', () => {
  const failure = (answer: () => Response | Promise<Response>) => {
    const { provider, calls } = plaid(answer);
    return { calls, error: provider.fetchAccounts(creds).then(() => null, (e: unknown) => e) };
  };

  it.each([
    [400, 'ITEM_ERROR', 'ITEM_LOGIN_REQUIRED', 'reauth_required'],
    [400, 'INVALID_INPUT', 'INVALID_ACCESS_TOKEN', 'disconnected'],
    [429, 'RATE_LIMIT_EXCEEDED', 'ACCOUNTS_LIMIT', 'rate_limited'],
    [500, 'API_ERROR', 'INTERNAL_SERVER_ERROR', 'transient'],
    [503, 'API_ERROR', 'PLANNED_MAINTENANCE', 'transient'],
  ])('keep their code with status %i, and are not retried (%s %s)', async (status, error_type, error_code, kind) => {
    const { calls, error } = failure(() => json({ error_type, error_code, error_message: 'why' }, status));

    expect(await error).toMatchObject({ name: 'ProviderError', kind, code: error_code });
    expect(calls).toHaveLength(1);
  });

  it('restart a sync whose data changed while paging', async () => {
    const answers = [
      json({ error_type: 'TRANSACTIONS_ERROR', error_code: 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION', error_message: 'why' }, 400),
      json({ added: [], modified: [], removed: [], next_cursor: 'c1', has_more: false }),
    ];

    expect(await plaid(() => answers.shift()!).provider.syncTransactions(creds, 'c0')).toMatchObject({ nextCursor: 'c1' });
  });

  it('are temporary, without the page in the message, when the answer is not from Plaid', async () => {
    const { error } = failure(() => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }));

    expect(await error).toMatchObject({ kind: 'transient', code: 'NETWORK', message: expect.stringContaining('502') });
    expect(String(await error)).not.toContain('html');
  });

  it('are temporary when Plaid cannot be reached', async () => {
    const { error } = failure(async () => {
      throw new TypeError('fetch failed');
    });

    expect(await error).toMatchObject({ kind: 'transient', code: 'NETWORK', message: expect.stringContaining('fetch failed') });
  });

  it.each([
    ['30 seconds', 30_000, (p: PlaidProvider) => p.fetchAccounts(creds).then(() => null, (e: unknown) => e), { kind: 'transient', code: 'NETWORK' }],
    ['5 seconds for a bank name', 5_000, (p: PlaidProvider) => p.lookUpInstitution(creds), { institutionId: null, institutionName: null }],
  ])('stop a call that takes longer than %s', async (_name, limit, call, outcome) => {
    vi.useFakeTimers();
    const { provider } = plaid((_path, { signal }) => new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason))));
    let result: unknown;
    void call(provider).then((r) => (result = r));

    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toMatchObject(outcome);
  });
});
