import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { reply, type FakeRequest } from '../test/fakeServer';
import { account, connection, debt, debtsResponse } from '../test/fixtures';
import { renderApp } from '../test/renderApp';

const debtsSection = () => screen.getByRole('region', { name: /debts/i });
const debtRow = (name: RegExp) => within(debtsSection()).getByRole('listitem', { name });
const bank = (name: RegExp) => within(screen.getByRole('region', { name: /accounts/i })).getByRole('article', { name });
const summaryCard = (name: RegExp) => within(screen.getByRole('region', { name: /summary/i })).getByRole('group', { name });

/** A debt Sam owns and shared with the household. */
const samsSharedLoan = debt({
  accountId: 'acc_sam_loan', userId: 'u_sam', ownerDisplayName: 'Sam', isShared: true, name: 'Sam Car Loan', institutionName: 'Added by hand', isManual: true, balanceOwedCents: 10000,
});
/** Sam's bank, shown because they shared one account in it. */
const samsBank = connection({
  id: 'conn_sam', userId: 'u_sam', ownerDisplayName: 'Sam', institutionName: 'Sam Credit Union', status: 'reauth_required',
  accounts: [account({ id: 'acc_sam_savings', userId: 'u_sam', isShared: true, name: 'Sam Savings', subtype: 'savings', currentBalanceCents: 50000 })],
});

describe('sharing your own items', () => {
  it('marks your debts, banks and accounts private until you share them, and saves each switch', async () => {
    let shared = false;
    const server = await renderApp({
      'GET /api/users/u_alex/debts': () => debtsResponse([debt({ isShared: shared })]),
      'PATCH /api/accounts/acc_venture/sharing': (req: FakeRequest) => {
        shared = req.body?.isShared === true;
        return { id: 'acc_venture', kind: 'account', userId: 'u_alex', isShared: shared };
      },
      'PATCH /api/connections/conn_schwab/sharing': (req: FakeRequest) => ({ id: 'conn_schwab', kind: 'connection', userId: 'u_alex', isShared: req.body?.isShared }),
    });

    const venture = within(debtRow(/venture/i)).getByRole('checkbox', { name: /share venture with the household/i });
    expect(venture).not.toBeChecked();
    expect(within(bank(/charles schwab/i)).getByRole('checkbox', { name: /share charles schwab/i })).not.toBeChecked();
    expect(within(bank(/charles schwab/i)).getByRole('checkbox', { name: /share checking/i })).not.toBeChecked();

    await userEvent.click(venture);
    await waitFor(() => expect(within(debtRow(/venture/i)).getByRole('checkbox', { name: /share venture/i })).toBeChecked());
    expect(server.mutations().find((r) => r.path === '/api/accounts/acc_venture/sharing')?.body).toEqual({ isShared: true });
    expect(server.requests.filter((r) => r.path === '/api/users/u_alex/debts').length).toBe(2); // refreshed

    await userEvent.click(within(bank(/charles schwab/i)).getByRole('checkbox', { name: /share charles schwab/i }));
    await waitFor(() => expect(server.mutations().some((r) => r.method === 'PATCH' && r.path === '/api/connections/conn_schwab/sharing')).toBe(true));
    expect(server.mutations().find((r) => r.path === '/api/connections/conn_schwab/sharing')?.body).toEqual({ isShared: true });
  });

  it('shows accounts in a shared bank as shared through it', async () => {
    await renderApp({ 'GET /api/users/u_alex/connections': [connection({ isShared: true })] });
    const checking = within(bank(/charles schwab/i)).getByRole('checkbox', { name: /share checking/i });
    expect(checking).toBeChecked();
    expect(checking).toBeDisabled();
  });

  it('gives each debt added by hand its own switch, and no switch for the whole "Added by hand" list', async () => {
    const server = await renderApp({
      'GET /api/users/u_alex/debts': debtsResponse([debt({ accountId: 'acc_irs', name: 'IRS plan', institutionName: 'Added by hand', isManual: true, isShared: true })]),
      'GET /api/users/u_alex/connections': [
        connection({
          id: 'conn_manual', provider: 'manual', institutionName: 'Added by hand',
          accounts: [account({ id: 'acc_irs', name: 'IRS plan', type: 'loan', subtype: 'other', isShared: true })],
        }),
      ],
      'PATCH /api/accounts/acc_irs/sharing': (req: FakeRequest) => ({ id: 'acc_irs', kind: 'account', userId: 'u_alex', isShared: req.body?.isShared }),
    });

    const handAdded = bank(/added by hand/i);
    expect(within(handAdded).queryByRole('checkbox', { name: /share added by hand/i })).not.toBeInTheDocument();
    expect(within(handAdded).getByRole('checkbox', { name: /share irs plan/i })).toBeEnabled();

    const irs = within(debtRow(/irs plan/i)).getByRole('checkbox', { name: /share irs plan/i });
    expect(irs).toBeChecked();
    expect(irs).toBeEnabled();
    await userEvent.click(irs);
    await waitFor(() => expect(server.mutations().some((r) => r.path === '/api/accounts/acc_irs/sharing')).toBe(true));
    expect(server.mutations().find((r) => r.path === '/api/accounts/acc_irs/sharing')?.body).toEqual({ isShared: false });
  });

  it("reports the server's refusal and leaves the switch as it was", async () => {
    await renderApp({ 'PATCH /api/accounts/acc_venture/sharing': reply(403, { error: 'Only its owner can change this account' }) });
    await userEvent.click(within(debtRow(/venture/i)).getByRole('checkbox', { name: /share venture/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/only its owner/i);
    expect(within(debtRow(/venture/i)).getByRole('checkbox', { name: /share venture/i })).not.toBeChecked();
  });
});

describe("other members' shared items", () => {
  it('shows who shared them and offers no way to change them', async () => {
    await renderApp({
      'GET /api/users': [{ id: 'u_alex', displayName: 'Alex' }, { id: 'u_sam', displayName: 'Sam' }],
      'GET /api/users/u_sam/debts': debtsResponse([samsSharedLoan]),
      'GET /api/users/u_sam/connections': [samsBank],
    });
    await userEvent.selectOptions(screen.getByLabelText(/viewing/i), 'Sam');

    const loan = await screen.findByRole('listitem', { name: /sam car loan/i });
    expect(loan).toHaveTextContent(/shared by sam/i);
    expect(within(loan).queryByRole('button')).not.toBeInTheDocument(); // no Edit, Update balance or Delete
    expect(within(loan).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(loan).not.toHaveTextContent(/missing/i);

    const theirs = bank(/sam credit union/i);
    expect(theirs).toHaveTextContent(/shared by sam/i);
    expect(within(theirs).queryByRole('button')).not.toBeInTheDocument(); // no Sync, Reconnect or Remove
    expect(within(theirs).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(theirs).not.toHaveTextContent(/sign in to/i);
    expect(screen.getByText(/only what sam has shared/i)).toBeInTheDocument();
  });
});

describe('household view', () => {
  it('shows your items plus shared ones, with totals over only those', async () => {
    const server = await renderApp({
      'GET /api/users': [{ id: 'u_alex', displayName: 'Alex' }, { id: 'u_sam', displayName: 'Sam' }],
      'GET /api/debts': debtsResponse([debt(), samsSharedLoan]),
      'GET /api/connections': [connection(), samsBank],
    });
    expect(summaryCard(/total owed/i)).toHaveTextContent('$1,200.00');

    await userEvent.selectOptions(screen.getByLabelText(/viewing/i), 'Household');
    expect(await screen.findByRole('listitem', { name: /sam car loan/i })).toBeInTheDocument();
    expect(summaryCard(/total owed/i)).toHaveTextContent('$1,300.00');
    expect(summaryCard(/cash/i)).toHaveTextContent('$3,000.00');
    expect(within(debtRow(/venture/i)).getByRole('checkbox', { name: /share venture/i })).toBeInTheDocument(); // still yours to share
    expect(debtRow(/sam car loan/i)).toHaveTextContent(/shared by sam/i);
    expect(screen.getByText(/plus what other members have shared/i)).toBeInTheDocument();
    expect(server.requests.some((r) => r.url === '/api/debts?scope=household')).toBe(true);
    expect(server.requests.some((r) => r.url === '/api/connections?scope=household')).toBe(true);
    expect(localStorage.getItem('financeApp.userId')).toBe('household');
  });

  it('acts as the signed-in member when changing their items from the household view', async () => {
    localStorage.setItem('financeApp.userId', 'household');
    const server = await renderApp({
      'GET /api/debts': debtsResponse([debt({ isManual: true })]),
      'DELETE /api/accounts/acc_venture': reply(204),
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await userEvent.click(within(debtRow(/venture/i)).getByRole('button', { name: /delete/i }));
    await waitFor(() => expect(server.mutations().some((r) => r.method === 'DELETE')).toBe(true));
    expect(server.mutations().find((r) => r.method === 'DELETE')?.url).toBe('/api/accounts/acc_venture?userId=u_alex');
  });
});
