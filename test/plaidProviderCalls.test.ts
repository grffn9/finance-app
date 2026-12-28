import { Plaid, type PlaidClient } from 'plaid';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/config/env.js';
import { PlaidProvider } from '../src/providers/plaid/provider.js';

const creds = { accessToken: 'access-1', externalId: 'item-1' };

/** An error like the ones the Plaid client throws. */
const plaidError = (error_type: string, error_code: string) =>
  new Plaid.BadRequestError({ error_type, error_code, error_message: error_code } as Plaid.PlaidError);

/** A provider whose Plaid client has only this one call, and never leaves the process. */
const providerWith = (product: string, call: string, answer: (request: never) => Promise<unknown>) =>
  new PlaidProvider({ [product]: { [call]: answer } } as unknown as PlaidClient, {} as Env);

describe('PlaidProvider.syncTransactions', () => {
  const MUTATION = plaidError('TRANSACTIONS_ERROR', 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION');
  const txn = (transaction_id: string) => ({
    transaction_id, account_id: 'a1', amount: 10, iso_currency_code: 'USD', date: '2026-10-01', name: transaction_id, pending: false,
  });
  const page = (next_cursor: string, has_more: boolean, changes: { added?: string[]; modified?: string[]; removed?: string[] } = {}) => ({
    added: (changes.added ?? []).map(txn),
    modified: (changes.modified ?? []).map(txn),
    removed: (changes.removed ?? []).map((transaction_id) => ({ transaction_id })),
    next_cursor,
    has_more,
  });

  /** Plaid answers each call with the next of these, and fails the test's sync if it is asked for more. */
  function scripted(...answers: (ReturnType<typeof page> | Error)[]) {
    const cursors: (string | undefined)[] = [];
    const provider = providerWith('transactions', 'sync', async ({ cursor }: { cursor?: string }) => {
      cursors.push(cursor);
      const next = answers.shift() ?? new Error('asked for too many pages');
      if (next instanceof Error) throw next;
      return next;
    });
    const sync = async (cursor: string | null) => {
      const { upserted, ...rest } = await provider.syncTransactions(creds, cursor);
      return { upserted: upserted.map((t) => t.externalId), ...rest };
    };
    return { sync, cursors };
  }

  it('collects every page and returns the last cursor', async () => {
    const { sync, cursors } = scripted(
      page('c1', true, { added: ['t1'], removed: ['gone-1'] }),
      page('c2', true, { added: ['t2'], modified: ['t3'] }),
      page('c3', false, { modified: ['t4'], removed: ['gone-2'] }),
    );

    expect(await sync('c0')).toEqual({ upserted: ['t1', 't2', 't3', 't4'], removedExternalIds: ['gone-1', 'gone-2'], nextCursor: 'c3' });
    expect(cursors).toEqual(['c0', 'c1', 'c2']);
  });

  it('sends no cursor on the first sync', async () => {
    const { sync, cursors } = scripted(page('c1', false));

    await sync(null);

    expect(cursors).toEqual([undefined]);
  });

  it('starts over from the first cursor, without the pages it had, when the data changes while paging', async () => {
    const { sync, cursors } = scripted(
      page('c1', true, { added: ['stale'], modified: ['stale'], removed: ['stale'] }),
      MUTATION,
      page('d1', true, { added: ['t1'] }),
      page('d2', false, { added: ['t2'] }),
    );

    expect(await sync('c0')).toEqual({ upserted: ['t1', 't2'], removedExternalIds: [], nextCursor: 'd2' });
    expect(cursors).toEqual(['c0', 'c1', 'c0', 'd1']);
  });

  it('gives up after three restarts', async () => {
    const { sync, cursors } = scripted(MUTATION, MUTATION, MUTATION, MUTATION, page('c1', false));

    await expect(sync('c0')).rejects.toMatchObject({ name: 'ProviderError', code: 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' });
    expect(cursors).toHaveLength(4);
  });

  it('reports any other error at once, even halfway through the pages', async () => {
    const { sync, cursors } = scripted(page('c1', true, { added: ['t1'] }), plaidError('ITEM_ERROR', 'ITEM_LOGIN_REQUIRED'), page('c2', false));

    await expect(sync('c0')).rejects.toMatchObject({ name: 'ProviderError', kind: 'reauth_required', code: 'ITEM_LOGIN_REQUIRED' });
    expect(cursors).toEqual(['c0', 'c1']);
  });
});

describe('PlaidProvider.fetchDebtProfiles', () => {
  const failing = (type: string, code: string) =>
    providerWith('liabilities', 'get', async () => {
      throw plaidError(type, code);
    }).fetchDebtProfiles(creds);

  it('returns the cards, mortgages and student loans together', async () => {
    const liabilities = { credit: [{ account_id: 'card' }], mortgage: [{ account_id: 'home' }], student: [{ account_id: 'school' }] };
    const provider = providerWith('liabilities', 'get', async () => ({ liabilities }));

    expect((await provider.fetchDebtProfiles(creds)).map((d) => d.accountExternalId)).toEqual(['card', 'home', 'school']);
  });

  it.each(['PRODUCTS_NOT_SUPPORTED', 'NO_LIABILITY_ACCOUNTS', 'PRODUCT_NOT_ENABLED', 'ADDITIONAL_CONSENT_REQUIRED'])(
    'finds no debts when the bank has none to report (%s)',
    async (code) => {
      expect(await failing('ITEM_ERROR', code)).toEqual([]);
    },
  );

  it('reports any other error', async () => {
    await expect(failing('INSTITUTION_ERROR', 'INSTITUTION_DOWN')).rejects.toMatchObject({ name: 'ProviderError', kind: 'transient', code: 'INSTITUTION_DOWN' });
  });
});

describe('PlaidProvider.fetchAccounts', () => {
  it("reports Plaid's error as a provider error", async () => {
    const provider = providerWith('accounts', 'get', async () => {
      throw plaidError('ITEM_ERROR', 'ITEM_LOGIN_REQUIRED');
    });

    await expect(provider.fetchAccounts(creds)).rejects.toMatchObject({ name: 'ProviderError', kind: 'reauth_required', code: 'ITEM_LOGIN_REQUIRED' });
  });
});

describe('PlaidProvider, when an amount is beyond what a number can hold', () => {
  const beyond = JSON.parse('1e999') as number;

  it('still returns the other accounts, transactions and debts', async () => {
    const accounts = [beyond, 12.34].map((current, i) => ({ account_id: `a${i}`, name: 'Account', type: 'depository', balances: { current } }));
    const banks = providerWith('accounts', 'get', async () => ({ accounts }));
    expect((await banks.fetchAccounts(creds)).map((a) => a.currentBalanceCents)).toEqual([Infinity, 1_234]);

    const added = [-beyond, 12.34].map((amount, i) => ({ transaction_id: `t${i}`, account_id: 'a1', amount, date: '2026-10-01', name: 'Purchase', pending: false }));
    const changes = providerWith('transactions', 'sync', async () => ({ added, modified: [], removed: [], next_cursor: 'c1', has_more: false }));
    expect((await changes.syncTransactions(creds, null)).upserted.map((t) => t.amountCents)).toEqual([-Infinity, 1_234]);

    const credit = [beyond, 40].map((minimum_payment_amount, i) => ({ account_id: `a${i}`, minimum_payment_amount }));
    const debts = providerWith('liabilities', 'get', async () => ({ liabilities: { credit } }));
    expect((await debts.fetchDebtProfiles(creds)).map((d) => d.minimumPaymentCents)).toEqual([Infinity, 4_000]);
  });
});

describe('PlaidProvider.balancesReadAt', () => {
  const readAt = (answer: () => Promise<unknown>) => providerWith('item', 'get', answer).balancesReadAt(creds);

  it("is the Item's last successful transactions update", async () => {
    const status = { transactions: { last_successful_update: '2026-10-01T09:30:00Z', last_failed_update: '2026-10-01T14:00:00Z' } };

    expect(await readAt(async () => ({ item: {}, status }))).toEqual(new Date('2026-10-01T09:30:00Z'));
  });

  it.each([
    ['no status', {}],
    ['an empty status', { status: null }],
    ['no transactions', { status: { transactions: null } }],
    ['no update yet', { status: { transactions: { last_successful_update: null } } }],
    ['a time that is none', { status: { transactions: { last_successful_update: 'soon' } } }],
  ])('is unknown with %s', async (_what, answer) => {
    expect(await readAt(async () => ({ item: {}, ...answer }))).toBeNull();
  });

  it('is unknown, not an error, when Plaid fails', async () => {
    const down = async () => {
      throw plaidError('API_ERROR', 'INTERNAL_SERVER_ERROR');
    };

    expect(await readAt(down)).toBeNull();
  });
});

describe('PlaidProvider.revoke', () => {
  const failing = (type: string, code: string) =>
    providerWith('item', 'remove', async () => {
      throw plaidError(type, code);
    }).revoke(creds);

  it('removes the Item at Plaid', async () => {
    const itemRemove = vi.fn(async () => ({}));

    await providerWith('item', 'remove', itemRemove).revoke(creds);

    expect(itemRemove).toHaveBeenCalledExactlyOnceWith({ access_token: 'access-1' });
  });

  it('counts an Item that is already gone as removed', async () => {
    await expect(failing('ITEM_ERROR', 'ITEM_NOT_FOUND')).resolves.toBeUndefined();
  });

  it('reports any other error, so the Item is not forgotten while it still exists', async () => {
    await expect(failing('API_ERROR', 'INTERNAL_SERVER_ERROR')).rejects.toMatchObject({ name: 'ProviderError', kind: 'transient' });
  });
});
