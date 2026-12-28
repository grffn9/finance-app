import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { SAM, deferred, fakeServer, reply } from './test/fakeServer';
import { account, connection, debt, debtsResponse } from './test/fixtures';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 5, 12, 0));
});


describe('login', () => {
  it('shows labelled username and password fields instead of an API key box when nobody is signed in', async () => {
    fakeServer({}, { signedInAs: null });
    render(<App />);

    expect(await screen.findByLabelText('Username')).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'password');
    expect(screen.getByRole('button', { name: 'Log in' })).toBeInTheDocument();
    expect(screen.queryByLabelText(/api key/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /spending/i })).not.toBeInTheDocument();
  });

  it('logs in with a username and password and loads the dashboard, without sending an API key', async () => {
    const server = fakeServer({}, { signedInAs: null });
    render(<App />);

    await userEvent.type(await screen.findByLabelText('Username'), 'Sam');
    await userEvent.type(screen.getByLabelText('Password'), 'sam-password');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));

    expect(await screen.findByRole('heading', { name: /debts/i })).toBeInTheDocument();
    expect(screen.getByText(/signed in as sam/i)).toBeInTheDocument();
    expect(server.requests.find((r) => r.path === '/api/auth/login')?.body).toEqual({ username: 'Sam', password: 'sam-password' });
    expect(server.requests.every((r) => r.authorization === null)).toBe(true);
    expect(localStorage.getItem('financeApp.apiKey')).toBeNull();
  });

  it('says so and stays on the form when the password is wrong', async () => {
    const server = fakeServer({}, { signedInAs: null });
    render(<App />);

    await userEvent.type(await screen.findByLabelText('Username'), 'alex');
    await userEvent.type(screen.getByLabelText('Password'), 'not-the-password');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));

    expect(await screen.findByText(/incorrect username or password/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /spending/i })).not.toBeInTheDocument();
    expect(server.session.user).toBeNull();
  });

  it('asks for a reload, and keeps the page, when a Cloudflare Access session in front of the server expires', async () => {
    fakeServer();
    render(<App />);
    await screen.findByRole('heading', { name: /debts/i });
    vi.stubGlobal('fetch', async () => new Response('<html>Sign in</html>', { status: 401 }));

    await userEvent.click(screen.getByRole('tab', { name: /spending/i }));

    expect((await screen.findAllByText(/reload the page to sign in again/i)).length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
  });

  it('stays signed in across a reload: the new page asks the server who is signed in', async () => {
    const server = fakeServer({}, { signedInAs: null });
    const first = render(<App />);
    await userEvent.type(await screen.findByLabelText('Username'), 'sam');
    await userEvent.type(screen.getByLabelText('Password'), 'sam-password');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    await screen.findByRole('heading', { name: /debts/i });

    first.unmount(); // closing the page: nothing in React state survives
    render(<App />);

    expect(await screen.findByText(/signed in as sam/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(server.requests.filter((r) => r.path === '/api/auth/login')).toHaveLength(1);
  });

  it('logs out, and a reload afterwards shows the login form again', async () => {
    const server = fakeServer();
    const first = render(<App />);
    await screen.findByText(/signed in as alex/i);

    await userEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    expect(server.session.user).toBeNull();
    expect(server.requests.some((r) => r.method === 'POST' && r.path === '/api/auth/logout')).toBe(true);

    first.unmount();
    render(<App />);
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /spending/i })).not.toBeInTheDocument();
  });

  it('forgets which person was being viewed when someone logs out, so the next person starts on their own', async () => {
    localStorage.setItem('financeApp.userId', 'u_sam');
    fakeServer();
    render(<App />);
    await screen.findByText(/signed in as alex/i);
    await userEvent.click(screen.getByRole('button', { name: 'Log out' }));
    await screen.findByLabelText('Password');
    expect(localStorage.getItem('financeApp.userId')).toBeNull();
  });

  it('returns to the login form with a message when the session ends mid-use', async () => {
    fakeServer({ 'GET /api/config': reply(401, { error: 'Unauthorized' }) });
    render(<App />);
    expect(await screen.findByText(/session has ended/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Username')).toBeInTheDocument();
  });

  it('shows the login form with an explanation when the server cannot be reached', async () => {
    fakeServer({ 'GET /api/auth/me': () => { throw new TypeError('network down'); } });
    render(<App />);
    expect(await screen.findByText(/couldn.t reach the server/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
  });

  it('removes an API key left in this browser by the old key screen', async () => {
    localStorage.setItem('financeApp.apiKey', 'old-key');
    fakeServer();
    render(<App />);
    await screen.findByText(/signed in as alex/i);
    expect(localStorage.getItem('financeApp.apiKey')).toBeNull();
  });
});

describe('household members', () => {
  it('lets an admin add a member, who then appears in the list and in the Viewing menu', async () => {
    const server = fakeServer({ 'GET /api/users': [{ id: 'u_alex', displayName: 'Alex' }] });
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Members' }));

    expect(await screen.findByText('sam')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /add a member/i }));
    await userEvent.type(screen.getByLabelText('Display name'), 'Jamie');
    await userEvent.type(screen.getByLabelText(/^username/i), 'Jamie');
    await userEvent.type(screen.getByLabelText(/^password/i), 'Jamie-pass-123!');
    server.routes['GET /api/users'] = [{ id: 'u_alex', displayName: 'Alex' }, { id: 'u_jamie', displayName: 'Jamie' }];
    await userEvent.click(screen.getByRole('button', { name: /save member/i }));

    expect(await screen.findByText('jamie')).toBeInTheDocument();
    expect(server.requests.find((r) => r.method === 'POST' && r.path === '/api/members')?.body).toEqual({
      username: 'Jamie', password: 'Jamie-pass-123!', displayName: 'Jamie', isAdmin: false,
    });
    expect(screen.queryByLabelText(/^password/i)).not.toBeInTheDocument(); // the form closed
    expect(server.accounts.map((a) => a.username)).toContain('jamie');

    await userEvent.click(screen.getByRole('tab', { name: 'Accounts' }));
    expect(await screen.findByRole('option', { name: 'Jamie' })).toBeInTheDocument();
  });

  it('shows the server\'s reason when a member cannot be added', async () => {
    fakeServer();
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Members' }));
    await userEvent.click(await screen.findByRole('button', { name: /add a member/i }));
    await userEvent.type(screen.getByLabelText(/^username/i), 'sam');
    await userEvent.type(screen.getByLabelText(/^password/i), 'Another-pass-123');
    await userEvent.click(screen.getByRole('button', { name: /save member/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/already taken/i);
    expect(screen.getByLabelText(/^password/i)).toBeInTheDocument(); // still open to fix
  });

  it('gives a member who is not an admin no Members page and no form for adding accounts', async () => {
    const sam = { ...SAM };
    const server = fakeServer({}, { signedInAs: sam });
    localStorage.setItem('financeApp.tab', 'members');
    render(<App />);

    await screen.findByText(/signed in as sam/i);
    expect(screen.queryByRole('tab', { name: 'Members' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add a member/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^password/i)).not.toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Accounts', selected: true })).toBeInTheDocument();
    expect(server.requests.some((r) => r.path === '/api/members')).toBe(false);
  });
});

describe('user selection', () => {
  it('loads the remembered user and switches when another is picked', async () => {
    localStorage.setItem('financeApp.userId', 'u_sam');
    const server = fakeServer({
      'GET /api/users': [{ id: 'u_alex', displayName: 'Alex' }, { id: 'u_sam', displayName: 'Sam' }],
      'GET /api/users/u_sam/connections': [],
      'GET /api/users/u_sam/debts': debtsResponse([debt({ name: 'Sam card' })]),
    });
    render(<App />);

    expect(await screen.findByText('Sam card')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText(/viewing/i), 'Alex');
    expect(await screen.findByText('Venture')).toBeInTheDocument();
    expect(localStorage.getItem('financeApp.userId')).toBe('u_alex');
    expect(server.requests.some((r) => r.path === '/api/users/u_alex/debts')).toBe(true);
  });

  it('ignores a slow response for the previously selected user', async () => {
    const alexDebts = deferred<unknown>();
    fakeServer({
      'GET /api/users': [{ id: 'u_alex', displayName: 'Alex' }, { id: 'u_sam', displayName: 'Sam' }],
      'GET /api/users/u_alex/debts': () => alexDebts.promise,
      'GET /api/users/u_sam/connections': [],
      'GET /api/users/u_sam/debts': debtsResponse([debt({ name: 'Sam card' })]),
    });
    render(<App />);

    await userEvent.selectOptions(await screen.findByLabelText(/viewing/i), 'Sam');
    expect(await screen.findByText('Sam card')).toBeInTheDocument();

    await act(async () => alexDebts.resolve(debtsResponse([debt({ name: 'Alex card' })])));
    expect(screen.getByText('Sam card')).toBeInTheDocument();
    expect(screen.queryByText('Alex card')).not.toBeInTheDocument();
  });

  it('explains how to create a user when there are none', async () => {
    fakeServer({ 'GET /api/users': [] });
    render(<App />);
    expect(await screen.findByText(/npm run user:create/)).toBeInTheDocument();
  });

  it('shows a banner when loading fails', async () => {
    fakeServer({ 'GET /api/users/u_alex/debts': reply(500, { error: 'Internal error' }) });
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal error');
  });
});

describe('switching the view while a change is being saved', () => {
  const click = (name: string) => userEvent.click(screen.getByRole('button', { name }));

  /** Each starts a save, which the test then holds open. `problem` is the error it ends with, if any. */
  const changes: Array<{ change: string; route: string; answer: unknown; start: () => Promise<void>; problem?: string }> = [
    {
      change: 'a debt edit',
      route: 'PATCH /api/accounts/acc_irs/manual-debt',
      answer: debt({ accountId: 'acc_irs' }),
      start: async () => {
        await click('Update balance');
        const form = within(screen.getByRole('form', { name: /balance of irs plan/i }));
        await userEvent.type(form.getByLabelText(/balance owed/i), '0');
        await userEvent.click(form.getByRole('button', { name: /save/i }));
      },
    },
    { change: 'a bank sync', route: 'POST /api/connections/conn_schwab/sync', answer: { ok: true }, start: () => click('Sync now') },
    {
      change: 'a bank sync that fails',
      route: 'POST /api/connections/conn_schwab/sync',
      answer: reply(502, { error: 'Institution is down' }),
      start: () => click('Sync now'),
      problem: 'Institution is down',
    },
    { change: 'removing a bank', route: 'DELETE /api/connections/conn_schwab', answer: reply(204), start: () => click('Remove') },
  ];

  it.each(changes)('loads the new view when $change finishes before it has loaded', async ({ route, answer, start, problem }) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const save = deferred<unknown>();
    const samDebts = deferred<unknown>();
    const server = fakeServer({
      'GET /api/users': [{ id: 'u_alex', displayName: 'Alex' }, { id: 'u_sam', displayName: 'Sam' }],
      'GET /api/users/u_alex/debts': debtsResponse([debt({ accountId: 'acc_irs', name: 'IRS plan', isManual: true })]),
      'GET /api/users/u_sam/connections': [],
      'GET /api/users/u_sam/debts': () => samDebts.promise,
      [route]: () => save.promise,
    });
    const debtLoads = () => server.requests.filter((r) => r.method === 'GET' && r.path.endsWith('/debts')).length;
    render(<App />);
    await screen.findByText('IRS plan');

    await start();
    expect(server.mutations()).toHaveLength(1);
    await userEvent.selectOptions(screen.getByLabelText(/viewing/i), 'Sam');
    const before = debtLoads();
    await act(async () => save.resolve(answer));
    await waitFor(() => expect(debtLoads()).toBeGreaterThan(before)); // the refresh after the save has started
    await act(async () => samDebts.resolve(debtsResponse([debt({ name: 'Sam card' })])));

    expect(await screen.findByText('Sam card')).toBeInTheDocument();
    expect(screen.queryByText('IRS plan')).not.toBeInTheDocument();
    if (problem) expect(screen.getByRole('alert')).toHaveTextContent(problem);
    else expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('summary cards', () => {
  it('shows totals, minimum payments, cash and the next payment', async () => {
    fakeServer({
      'GET /api/users/u_alex/connections': [
        connection({ accounts: [account({ currentBalanceCents: 250000 }), account({ id: 's', currentBalanceCents: 100050 })] }),
      ],
      'GET /api/users/u_alex/debts': debtsResponse([
        debt({ accountId: 'a', balanceOwedCents: 120000, minimumPaymentCents: 4000, nextPaymentDueDate: '2026-11-20' }),
        debt({ accountId: 'b', name: 'Quicksilver', balanceOwedCents: 50000, minimumPaymentCents: null, nextPaymentDueDate: '2026-11-15', missing: ['minimumPayment'] }),
      ]),
    });
    render(<App />);

    const summary = await screen.findByRole('region', { name: /summary/i });
    const card = (name: RegExp) => within(summary).getByRole('group', { name });
    expect(card(/total owed/i)).toHaveTextContent('$1,700.00');
    expect(card(/total owed/i)).toHaveTextContent('2 debts');
    expect(card(/minimum payments/i)).toHaveTextContent('$40.00');
    expect(card(/minimum payments/i)).toHaveTextContent('1 unknown');
    expect(card(/cash/i)).toHaveTextContent('$3,500.50');
    expect(card(/next payment/i)).toHaveTextContent('Nov 15 · in 10 days');
    expect(card(/next payment/i)).toHaveTextContent('Quicksilver');
  });
});
