import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { deferred, reply } from '../test/fakeServer';
import { account, connection } from '../test/fixtures';
import { renderApp } from '../test/renderApp';

const bank = (name: RegExp) => within(screen.getByRole('region', { name: /accounts/i })).getByRole('article', { name });

const twoBanks = () => [
  connection({
    accounts: [
      account(),
      account({ id: 'acc_brokerage', name: 'Brokerage', mask: '2222', type: 'investment', subtype: 'brokerage', currentBalanceCents: 1500000 }),
      account({ id: 'acc_old', name: 'Old savings', subtype: 'savings', isClosed: true, currentBalanceCents: 0 }),
    ],
  }),
  connection({
    id: 'conn_capone',
    institutionName: 'Capital One',
    status: 'reauth_required',
    lastSyncError: 'ITEM_LOGIN_REQUIRED',
    accounts: [account({ id: 'acc_venture', name: 'Venture', mask: '9999', type: 'credit', subtype: 'credit card', currentBalanceCents: 120000, availableBalanceCents: 380000, creditLimitCents: 500000 })],
  }),
];

describe('accounts by bank', () => {
  it('groups accounts under each bank with status and balances', async () => {
    await renderApp({ 'GET /api/users/u_alex/connections': twoBanks() });

    const schwab = bank(/charles schwab/i);
    expect(schwab).toHaveTextContent(/connected/i);
    expect(schwab).toHaveTextContent(/synced/i);
    expect(within(schwab).getByRole('row', { name: /checking/i })).toHaveTextContent('$2,500.00');
    expect(within(schwab).getByRole('row', { name: /brokerage/i })).toHaveTextContent('$15,000.00');
    expect(within(schwab).getByRole('row', { name: /old savings/i })).toHaveTextContent(/closed/i);

    const capone = bank(/capital one/i);
    expect(capone).toHaveTextContent(/needs sign-in/i);
    expect(within(capone).getByRole('row', { name: /venture/i })).toHaveTextContent('$1,200.00');
    expect(within(capone).getByRole('row', { name: /venture/i })).toHaveTextContent('$5,000.00');
  });

  it('labels an account in another currency and leaves it out of the cash total', async () => {
    await renderApp({
      'GET /api/users/u_alex/connections': [
        connection({ accounts: [account({ currency: 'USD' }), account({ id: 'cad', name: 'Maple savings', subtype: 'savings', currency: 'CAD', currentBalanceCents: 100000, availableBalanceCents: 90000 })] }),
      ],
    });
    const maple = within(bank(/charles schwab/i)).getByRole('row', { name: /maple savings/i });
    expect(maple).toHaveTextContent('CAD, not in totals');
    expect(maple).toHaveTextContent('1,000.00 CAD');
    expect(maple).toHaveTextContent('900.00 CAD');
    expect(maple).not.toHaveTextContent('$');
    expect(within(bank(/charles schwab/i)).getByRole('row', { name: /checking/i })).not.toHaveTextContent('not in totals');
    expect(screen.getByRole('group', { name: 'Cash in bank' })).toHaveTextContent('$2,500.00');
  });

  it('dates a balance from before the last sync, and says in the totals which are old or missing', async () => {
    await renderApp({
      'GET /api/users/u_alex/connections': [
        connection({
          lastSyncedAt: '2026-11-20T12:00:00.000Z',
          accounts: [
            account({ balanceAsOf: '2026-11-20T12:00:00.000Z' }),
            account({ id: 'old', name: 'Rainy day', subtype: 'savings', currentBalanceCents: 100000 }),
            account({ id: 'none', name: 'Brokerage', type: 'investment', subtype: 'brokerage', currentBalanceCents: null, availableBalanceCents: null, balanceAsOf: null }),
          ],
        }),
      ],
    });
    const row = (name: RegExp) => within(bank(/charles schwab/i)).getByRole('row', { name });
    expect(row(/rainy day/i)).toHaveTextContent('$1,000.00as of Nov 5, 2026');
    expect(row(/checking/i)).not.toHaveTextContent(/as of/i);
    expect(row(/brokerage/i)).toHaveTextContent(/no balance from the bank/i);
    expect(screen.getByRole('group', { name: 'Cash in bank' })).toHaveTextContent('checking and savings · 1 balance out of date');
    expect(screen.getByRole('group', { name: 'Savings and investments' })).toHaveTextContent('1 balance missing, 1 out of date');
    expect(screen.getByRole('group', { name: 'Total owed' })).not.toHaveTextContent(/missing|out of date/);
  });

  it('warns under each bank that looks linked twice', async () => {
    const copy = { accountId: 'x', userId: 'u_alex', ownerDisplayName: 'Alex', institutionName: 'Charles Schwab', name: 'Checking', mask: '1111' };
    await renderApp({
      'GET /api/users/u_alex/connections': [
        connection({ status: 'disconnected', accounts: [account({ possibleDuplicate: { ...copy, connectionId: 'conn_new', connectionStatus: 'active' } })] }),
        connection({ id: 'conn_new', accounts: [account({ id: 'x', possibleDuplicate: { ...copy, accountId: 'acc_checking', connectionId: 'conn_schwab', connectionStatus: 'disconnected' } })] }),
        connection({ id: 'conn_other', institutionName: 'Capital One', accounts: [account({ id: 'y', possibleDuplicate: null })] }),
      ],
    });
    const [old, fresh] = screen.getAllByRole('article', { name: /charles schwab/i });
    expect(old).toHaveTextContent(/checking ••1111 looks linked twice.*remove this disconnected bank/i);
    expect(fresh).toHaveTextContent(/checking ••1111 looks linked twice.*remove the disconnected bank/i);
    expect(bank(/capital one/i)).not.toHaveTextContent(/linked twice/i);
  });

  it('asks the user to reconnect a bank whose login broke', async () => {
    await renderApp({ 'GET /api/users/u_alex/connections': twoBanks() });
    const capone = bank(/capital one/i);
    expect(within(capone).getByText(/sign in to capital one again/i)).toBeInTheDocument();
    expect(within(capone).getByRole('button', { name: /reconnect/i })).toHaveClass('primary');
    expect(within(bank(/charles schwab/i)).getByRole('button', { name: /reconnect/i })).not.toHaveClass('primary');
  });

  it('shows debts added by hand as their own group, with nothing to sync or reconnect', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    await renderApp({
      'GET /api/users/u_alex/connections': [
        connection(),
        connection({
          id: 'conn_manual', provider: 'manual', institutionName: 'Added by hand', lastSyncedAt: null,
          accounts: [account({ id: 'acc_irs', name: 'IRS installment agreement', mask: null, type: 'loan', subtype: 'other', currentBalanceCents: 1_500_000 })],
        }),
      ],
    });

    const manual = bank(/added by hand/i);
    expect(within(manual).getByRole('row', { name: /irs installment/i })).toHaveTextContent('$15,000.00');
    expect(manual).not.toHaveTextContent(/never synced|connected/i);
    expect(within(manual).queryByRole('button', { name: /sync now/i })).not.toBeInTheDocument();
    expect(within(manual).queryByRole('button', { name: /reconnect/i })).not.toBeInTheDocument();

    await userEvent.click(within(manual).getByRole('button', { name: /remove/i }));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/delete every debt you added by hand/i));
    expect(within(bank(/charles schwab/i)).getByRole('button', { name: /sync now/i })).toBeInTheDocument();
  });

  it('shows an empty state when no bank is connected', async () => {
    await renderApp({ 'GET /api/users/u_alex/connections': [] });
    expect(within(screen.getByRole('region', { name: /accounts/i })).getByText(/no banks connected/i)).toBeInTheDocument();
  });
});

describe('bank actions', () => {
  it('Sync now syncs the bank, then refreshes', async () => {
    let synced = false;
    const server = await renderApp({
      'POST /api/connections/conn_schwab/sync': () => {
        synced = true;
        return { ok: true };
      },
      'GET /api/users/u_alex/connections': () => [connection({ accounts: [account({ currentBalanceCents: synced ? 300000 : 250000 })] })],
    });

    await userEvent.click(within(bank(/charles schwab/i)).getByRole('button', { name: /sync now/i }));

    await waitFor(() => expect(within(bank(/charles schwab/i)).getByRole('row', { name: /checking/i })).toHaveTextContent('$3,000.00'));
    expect(server.mutations()).toEqual([expect.objectContaining({ method: 'POST', body: { userId: 'u_alex' } })]);
  });

  it('shows the error when a sync fails', async () => {
    await renderApp({ 'POST /api/connections/conn_schwab/sync': reply(502, { error: 'Institution is down' }) });
    await userEvent.click(within(bank(/charles schwab/i)).getByRole('button', { name: /sync now/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Institution is down');
  });

  it('Remove asks first, then deletes and refreshes', async () => {
    let removed = false;
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const server = await renderApp({
      'DELETE /api/connections/conn_schwab': () => {
        removed = true;
        return reply(204);
      },
      'GET /api/users/u_alex/connections': () => (removed ? [] : [connection()]),
    });

    await userEvent.click(within(bank(/charles schwab/i)).getByRole('button', { name: /remove/i }));

    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/charles schwab.*does not free/i));
    expect(await screen.findByText(/no banks connected/i)).toBeInTheDocument();
    expect(server.mutations()).toEqual([expect.objectContaining({ method: 'DELETE', url: '/api/connections/conn_schwab?userId=u_alex' })]);
  });

  it('cancelling Remove sends nothing', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const server = await renderApp();
    await userEvent.click(within(bank(/charles schwab/i)).getByRole('button', { name: /remove/i }));
    expect(server.mutations()).toEqual([]);
    expect(bank(/charles schwab/i)).toBeInTheDocument();
  });
});

describe('pending bank actions', () => {
  it('keeps each bank busy until its own action finishes', async () => {
    const slow = deferred<{ ok: boolean }>();
    await renderApp({
      'GET /api/users/u_alex/connections': twoBanks(),
      'POST /api/connections/conn_schwab/sync': () => slow.promise,
      'POST /api/connections/conn_capone/sync': { ok: true },
    });
    const syncButton = (name: RegExp) => within(bank(name)).getAllByRole('button')[0]!;

    await userEvent.click(syncButton(/charles schwab/i));
    expect(syncButton(/charles schwab/i)).toBeDisabled();

    await userEvent.click(syncButton(/capital one/i));
    await waitFor(() => expect(syncButton(/capital one/i)).toBeEnabled());
    expect(syncButton(/charles schwab/i)).toBeDisabled(); // still waiting on its own sync

    await act(async () => slow.resolve({ ok: true }));
    await waitFor(() => expect(syncButton(/charles schwab/i)).toBeEnabled());
  });
});

describe('refresh after sync', () => {
  it('shows an error when the refresh fails after a successful sync', async () => {
    let synced = false;
    await renderApp({
      'POST /api/connections/conn_schwab/sync': () => {
        synced = true;
        return { ok: true };
      },
      'GET /api/users/u_alex/connections': () => (synced ? reply(500, { error: 'Database is locked' }) : [connection()]),
    });
    await userEvent.click(within(bank(/charles schwab/i)).getByRole('button', { name: /sync now/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Database is locked');
  });

  it('returns to the login form when the refresh is unauthorized', async () => {
    let synced = false;
    await renderApp({
      'POST /api/connections/conn_schwab/sync': () => {
        synced = true;
        return { ok: true };
      },
      'GET /api/users/u_alex/connections': () => (synced ? reply(401, { error: 'Unauthorized' }) : [connection()]),
    });
    await userEvent.click(within(bank(/charles schwab/i)).getByRole('button', { name: /sync now/i }));
    expect(await screen.findByLabelText('Username')).toBeInTheDocument();
  });

  it('keeps the sync error when both the sync and the refresh fail', async () => {
    let synced = false;
    await renderApp({
      'POST /api/connections/conn_schwab/sync': () => {
        synced = true;
        return reply(502, { error: 'Institution is down' });
      },
      'GET /api/users/u_alex/connections': () => (synced ? reply(500, { error: 'Database is locked' }) : [connection()]),
    });
    await userEvent.click(within(bank(/charles schwab/i)).getByRole('button', { name: /sync now/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Institution is down');
  });
});
