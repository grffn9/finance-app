import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { emptyPlanView, paydayItem, planBonus, planView } from '../../test/fakePlan';
import { ALEX, deferred, fakeServer, type FakeServerOptions, reply, type Routes, SAM } from '../../test/fakeServer';
import { account, connection, debt, debtsResponse } from '../../test/fixtures';
import type { HouseholdPlanView } from '../../types';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 5, 12, 0));
});

/** Opens the app with this plan on the server (null: nobody has started one). */
async function open(view: HouseholdPlanView | null, { routes, phone = false, ...options }: { routes?: Routes; phone?: boolean } & FakeServerOptions = {}) {
  if (phone) vi.stubGlobal('innerWidth', 360);
  const server = fakeServer(routes, options);
  server.plan.view = view;
  render(<App />);
  await screen.findByText(/signed in as/i);
  return server;
}
const section = (name: string | RegExp) => screen.findByRole('region', { name });
const planGets = (server: ReturnType<typeof fakeServer>) => server.requests.filter((r) => r.method === 'GET' && r.path === '/api/household-plan').length;

describe('before someone is in a plan', () => {
  it('keeps the usual first page on the dashboard, and starts a plan from Our plan', async () => {
    const server = await open(null);
    expect(await screen.findByRole('tab', { name: 'Accounts', selected: true })).toBeInTheDocument();
    expect(screen.getAllByRole('tab')[0]).toHaveTextContent('Our plan');
    await userEvent.click(screen.getByRole('tab', { name: 'Our plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Start our plan' }));
    expect(await screen.findByRole('button', { name: 'Add a fund' })).toBeInTheDocument();
    expect(server.plan.view?.members).toEqual([{ userId: ALEX.id, displayName: 'Alex', status: 'active' }]);
  });

  it('asks to join a plan that exists, waits, and shows it once approved', async () => {
    const server = await open(planView(), { signedInAs: SAM, phone: true });
    await userEvent.click(await screen.findByRole('tab', { name: 'Our plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Ask to join' }));
    expect(await screen.findByRole('heading', { name: 'Waiting for a yes' })).toBeInTheDocument();
    expect(screen.queryByText(/safe to spend/i)).not.toBeInTheDocument();
    server.plan.view!.members.find((m) => m.userId === SAM.id)!.status = 'active';
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await section('Safe to spend until Nov 12')).toHaveTextContent('$640.00');
  });

  it('takes back a request to join', async () => {
    const view = planView({ members: [...planView().members, { userId: SAM.id, displayName: 'Sam', status: 'pending' }] });
    await open(view, { signedInAs: SAM, phone: true });
    await userEvent.click(await screen.findByRole('tab', { name: 'Our plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Take back my request' }));
    expect(await screen.findByRole('button', { name: 'Ask to join' })).toBeInTheDocument();
  });
});

describe('next steps in a new plan', () => {
  it('asks for a paycheck first and saves the amount that lands in the bank', async () => {
    const server = await open(emptyPlanView(), { phone: true });
    const steps = await section('Next steps');
    await userEvent.click(within(steps).getByRole('button', { name: 'Add your paycheck' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Add your paycheck' }));
    await userEvent.type(dialog.getByLabelText('Name'), 'Hospital job');
    await userEvent.type(dialog.getByLabelText('Amount that lands in the bank ($)'), '4,200');
    await userEvent.type(dialog.getByLabelText('A payday'), '2026-10-30');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(server.mutations().at(-1)).toMatchObject({
      path: '/api/household-plan/incomes', body: { label: 'Hospital job', netCents: 420000, payFrequency: 'BIWEEKLY', anchorPayday: '2026-10-30', endsOn: null },
    });
  });

  it('asks for a shared checking account and lets someone share one from the phone', async () => {
    const safeToSpend = { ...planView().safeToSpend, amountCents: null, checkingShared: false, through: null, tightestDay: null };
    const server = await open(planView({ safeToSpend, yourUnsharedAccounts: 2 }), {
      phone: true,
      routes: {
        'GET /api/users/u_alex/connections': [connection({ accounts: [account({ name: 'Family Checking' })] })],
        'GET /api/users/u_alex/debts': debtsResponse([debt({ accountId: 'irs', name: 'IRS plan', isManual: true })]),
        'PATCH /api/accounts/acc_checking/sharing': () => {
          server.plan.view!.safeToSpend = planView().safeToSpend;
          return { id: 'acc_checking', kind: 'account', userId: 'u_alex', isShared: true };
        },
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Share a checking account' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Choose what to share' }));
    expect(await dialog.findByText('IRS plan')).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('checkbox', { name: /share family checking/i }));
    expect(await section('Safe to spend until Nov 12')).toBeInTheDocument();
    expect(dialog.getByRole('checkbox', { name: /share family checking/i })).toBeChecked();
  });

  it('loads the view picked on Accounts when a share finishes after its dialog was closed', async () => {
    const share = deferred<unknown>();
    const samDebts = deferred<unknown>();
    const safeToSpend = { ...planView().safeToSpend, amountCents: null, checkingShared: false, through: null, tightestDay: null };
    const server = await open(planView({ safeToSpend, yourUnsharedAccounts: 1 }), {
      routes: {
        'GET /api/users': [{ id: 'u_alex', displayName: 'Alex' }, { id: 'u_sam', displayName: 'Sam' }],
        'GET /api/users/u_sam/connections': [],
        'GET /api/users/u_sam/debts': () => samDebts.promise,
        'PATCH /api/accounts/acc_checking/sharing': () => share.promise,
      },
    });
    const debtLoads = () => server.requests.filter((r) => r.method === 'GET' && r.path.endsWith('/debts')).length;
    await userEvent.click(await screen.findByRole('button', { name: 'Share a checking account' }));
    await userEvent.click(await screen.findByRole('checkbox', { name: /share checking/i }));
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('tab', { name: 'Accounts' }));
    await userEvent.selectOptions(await screen.findByLabelText(/viewing/i), 'Sam');
    const before = debtLoads();
    await act(async () => share.resolve({ id: 'acc_checking', kind: 'account', userId: 'u_alex', isShared: true }));
    await waitFor(() => expect(debtLoads()).toBeGreaterThan(before)); // the refresh after the share has started
    await act(async () => samDebts.resolve(debtsResponse([debt({ name: 'Sam card' })])));
    expect(await screen.findByText('Sam card')).toBeInTheDocument();
  });

  it("doesn't ask to share checking that is shared but has no balance yet", async () => {
    const safeToSpend = { ...planView().safeToSpend, amountCents: null, checkingShared: true, checkingCents: 0, tightestDay: null };
    const message = 'The bank sent no balance for Joint Checking.';
    await open(planView({ safeToSpend, warnings: [{ kind: 'missing-balance', message }] }));
    const safe = await section('Safe to spend');
    expect(safe).toHaveTextContent('once the bank sends a balance for the shared checking account');
    expect(safe).toHaveTextContent(message);
    expect(screen.queryByRole('region', { name: 'Next steps' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Share a checking account' })).not.toBeInTheDocument();
  });

  it('says in the sharing list that accounts in another currency are not in the plan', async () => {
    await open(planView({ yourUnsharedAccounts: 1 }), {
      routes: {
        'GET /api/users/u_alex/connections': [connection({ accounts: [account({ name: 'Family Checking' }), account({ id: 'cad', name: 'Maple Checking', currency: 'CAD' })] })],
        'GET /api/users/u_alex/debts': debtsResponse([debt({ accountId: 'eur', name: 'Paris loan', isManual: true, currency: 'EUR' })]),
      },
    });
    await userEvent.click(within(await section('Next steps')).getByRole('button', { name: 'Choose what to share' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Choose what to share' }));
    const row = async (name: string) => (await dialog.findByText(name)).closest('li');
    expect(await row('Family Checking')).not.toHaveTextContent('not in the plan');
    expect(await row('Maple Checking')).toHaveTextContent('CAD, not in the plan');
    expect(await row('Paris loan')).toHaveTextContent('EUR, not in the plan');
  });

  it('mentions accounts the plan leaves out', async () => {
    await open(planView({ yourUnsharedAccounts: 3 }));
    expect(await section('Next steps')).toHaveTextContent(/3 of your accounts aren't shared/i);
  });
});

describe('safe to spend', () => {
  it('shows rows that add up to the figure', async () => {
    await open(planView());
    const safe = await section('Safe to spend until Nov 12');
    await userEvent.click(within(safe).getByText('How this is worked out'));
    expect(safe).toHaveTextContent('In shared checking now$2,500.00');
    // 640 = 2500 - 1300 - 60 - 500
    expect(safe).toHaveTextContent('through Nov 12-$1,300.00');
    expect(safe).toHaveTextContent('New card purchases to pay back-$60.00');
    expect(safe).toHaveTextContent('Cushion you keep back-$500.00');
    expect(within(safe).queryByText(/savings does not cover/i)).not.toBeInTheDocument();
  });

  it('says what can wait when short, never taxes', async () => {
    await open(planView({
      safeToSpend: { ...planView().safeToSpend, amountCents: 0, shortCents: 42000 },
      payday: [...planView().payday, paydayItem({ key: 'extra', kind: 'extra', label: 'Extra to Venture', amountCents: 9000, dueDate: null })],
    }));
    expect(within(await screen.findByRole('region', { name: /safe to spend/i })).getByRole('status')).toHaveTextContent('can wait. That is $90.00 this payday.');
  });
  it('says how much it is short by and on which day', async () => {
    await open(planView({ safeToSpend: { ...planView().safeToSpend, amountCents: 0, shortCents: 42000, tightestDay: '2026-11-10' } }));
    const safe = await section(/safe to spend/i);
    expect(safe).toHaveTextContent('$0.00');
    expect(within(safe).getByRole('status')).toHaveTextContent('$420.00 short of what is coming up. The tightest day is Tuesday, Nov 10.');
  });
});

describe('payday list', () => {
  it('ticks at once, saves, and shows who did it', async () => {
    const gate = deferred();
    const server = await open(planView());
    const save = server.routes['PUT /api/household-plan/payday-checks'] as (req: unknown) => unknown;
    server.routes['PUT /api/household-plan/payday-checks'] = async (req: unknown) => {
      await gate.promise;
      return save(req);
    };
    const box = await screen.findByRole('checkbox', { name: 'Venture minimum' });
    await userEvent.click(box);
    expect(screen.getByRole('checkbox', { name: 'Venture minimum' })).toBeChecked();
    expect(screen.getByText('1 of 2 done, $460.00 to go')).toBeInTheDocument();
    await act(async () => gate.resolve());
    expect(await screen.findByText('Ticked by Alex')).toBeInTheDocument();
    expect(server.mutations().at(-1)?.body).toEqual({ periodStart: '2026-10-30', itemKey: 'debt:acc_venture', done: true });
  });

  it('puts the tick back and says so when saving fails', async () => {
    await open(planView(), { routes: { 'PUT /api/household-plan/payday-checks': reply(500, { error: 'The server had a problem.' }) } });
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Venture minimum' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Venture minimum wasn't saved.*The server had a problem/);
    expect(screen.getByRole('checkbox', { name: 'Venture minimum' })).not.toBeChecked();
  });

  it('keeps both ticks when two are made before the first is saved', async () => {
    const gate = deferred();
    const server = await open(planView());
    const save = server.routes['PUT /api/household-plan/payday-checks'] as (req: unknown) => unknown;
    server.routes['PUT /api/household-plan/payday-checks'] = async (req: unknown) => {
      await gate.promise;
      return save(req);
    };
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Venture minimum' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Taxes' }));
    act(() => void window.dispatchEvent(new Event('focus'))); // must not bring the old list back
    await act(async () => gate.resolve());
    expect(await screen.findAllByText('Ticked by Alex')).toHaveLength(2);
    expect(screen.getByText('All done for this payday.')).toBeInTheDocument();
  });

  it("can't untick what the bank shows as paid", async () => {
    await open(planView({ payday: [paydayItem({ done: true, paidByBank: true })] }));
    expect(await screen.findByRole('checkbox', { name: 'Venture minimum' })).toBeDisabled();
    expect(screen.getByText('Paid, seen in your bank')).toBeInTheDocument();
  });
});

describe('the rest of the page', () => {
  it('shows cards against the start, the month beside the average, and cosigned debt apart', async () => {
    await open(planView());
    expect(await section('Cards')).toHaveTextContent('Down $300.00');
    const month = await section('Month at a glance');
    expect(month).toHaveTextContent('Left each month$400.00');
    expect(month).toHaveTextContent('average of the last 3 full months');
    const owed = await section('Debt');
    expect(owed).toHaveTextContent('Total owed$800,000.00');
    expect(owed).toHaveTextContent('Debt-freeJun 2041');
    expect(owed).toHaveTextContent(/cosigned.*not part of the total\$350,000\.00/i);
  });

  it('adds money to a fund and takes some out', async () => {
    const server = await open(planView());
    await userEvent.click(await screen.findByRole('button', { name: 'Add money to Taxes' }));
    await userEvent.type(screen.getByLabelText('Amount ($)'), '250');
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await section('Set aside')).toHaveTextContent('$1,750.00 of $6,000.00');
    expect(server.mutations().at(-1)?.body).toEqual({ amountCents: 25000, date: '2026-11-05', note: null });

    await userEvent.click(screen.getByRole('button', { name: 'Take money out of Taxes' }));
    await userEvent.type(screen.getByLabelText('Amount ($)'), '9999');
    await userEvent.click(screen.getByRole('button', { name: 'Take out' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('There is $1,750.00 in this fund.');
    await userEvent.clear(screen.getByLabelText('Amount ($)'));
    await userEvent.type(screen.getByLabelText('Amount ($)'), '50');
    await userEvent.click(screen.getByRole('button', { name: 'Take out' }));
    await waitFor(() => expect(server.mutations().at(-1)?.body).toMatchObject({ amountCents: -5000 }));
  });

  it('compares before and after getting rid of a car, and offers only debts the plan counts', async () => {
    const server = await open(planView(), {
      routes: {
        'GET /api/debts': debtsResponse([
          debt({ accountId: 'car', name: 'Car loan', type: 'loan', isShared: true, balanceOwedCents: 6500000 }),
          debt({ accountId: 'private', name: 'Private card' }),
          debt({ accountId: 'college', name: 'College loan', isShared: true, responsibility: { paidBy: 'Jo' } }),
          debt({ accountId: 'sams', name: 'Sam card', userId: SAM.id, isShared: true }),
        ]),
      },
    });
    const whatIf = within(await section('What if'));
    await userEvent.click(await whatIf.findByRole('checkbox', { name: 'Get rid of Car loan' }));
    expect(whatIf.queryByText(/private card|college loan|sam card/i)).not.toBeInTheDocument();
    await userEvent.type(whatIf.getByLabelText(/cash it would cost/i), '5000');
    await userEvent.type(whatIf.getByLabelText(/spend less each month/i), '300');
    await userEvent.click(whatIf.getByRole('button', { name: 'See the difference' }));
    expect(await whatIf.findByText('That means $900 more left each month, and debt-free 16 months sooner.')).toBeInTheDocument();
    expect(whatIf.getByText('It takes $5,000.00 in cash.')).toBeInTheDocument();
    expect(server.mutations().at(-1)?.body).toEqual({ removeDebts: [{ accountId: 'car', cashCostCents: 500000 }], cutSpendingMonthlyCents: 30000 });
    // The answer was for other inputs.
    await userEvent.type(whatIf.getByLabelText(/spend less each month/i), '0');
    expect(whatIf.queryByText(/that means/i)).not.toBeInTheDocument();
  });

  it('divides a bonus and refuses more than it holds', async () => {
    const server = await open(planView({ bonuses: [planBonus()] }));
    expect(await section('Bonus')).toHaveTextContent('Still undecided$30,000.00');
    await userEvent.click(screen.getByRole('button', { name: 'Divide Spring bonus' }));
    const dialog = within(screen.getByRole('dialog'));
    await userEvent.click(dialog.getByRole('button', { name: 'Add a part' }));
    await userEvent.type(dialog.getAllByLabelText('Part amount ($)')[1]!, '40000');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('$10,000.00 more than the bonus');
    await userEvent.clear(dialog.getAllByLabelText('Part amount ($)')[1]!);
    await userEvent.type(dialog.getAllByLabelText('Part amount ($)')[1]!, '25000');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect(await section('Bonus')).toHaveTextContent('Still undecided$5,000.00'));
    expect(server.mutations().at(-1)?.body?.allocations).toEqual([
      { kind: 'tax', label: 'April taxes', amountCents: 2000000 }, { kind: 'debt', label: 'Debt', amountCents: 2500000 },
    ]);
  });

  it('approves someone who asked to join', async () => {
    const server = await open(planView({ members: [...planView().members, { userId: SAM.id, displayName: 'Sam', status: 'pending' }] }));
    expect(await screen.findByText('Sam asked to join.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve Sam' }));
    expect(await screen.findByText('Alex (you), Sam')).toBeInTheDocument();
    expect(screen.queryByText('Sam asked to join.')).not.toBeInTheDocument();
    expect(server.plan.view!.members.every((m) => m.status === 'active')).toBe(true);
  });
});

describe('opening and staying current', () => {
  it.each([['an active member', ALEX, 'Our plan'], ['someone outside the plan', SAM, 'Home']])('on the phone opens %s on the right tab', async (_who, signedInAs, tab) => {
    await open(planView(), { signedInAs, phone: true });
    expect(await screen.findByRole('heading', { level: 1, name: tab })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
  });

  it('opens on Home when the plan cannot be loaded', async () => {
    await open(planView(), { phone: true, routes: { 'GET /api/household-plan': reply(500, { error: 'Broken' }) } });
    expect(await screen.findByRole('heading', { level: 1, name: 'Home' })).toBeInTheDocument();
  });

  it('opens an active member on the plan on the dashboard, but a reload stays on the page they picked', async () => {
    localStorage.setItem('financeApp.tab', 'spending');
    fakeServer().plan.view = planView();
    const first = render(<App />);
    expect(await screen.findByRole('tab', { name: 'Our plan', selected: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Bills' }));
    first.unmount();
    render(<App />);
    expect(await screen.findByRole('tab', { name: 'Bills', selected: true })).toBeInTheDocument();
  });

  it('reloads on focus and when the page becomes visible, and ignores an older answer that arrives late', async () => {
    const server = await open(planView());
    await section('Safe to spend until Nov 12');
    const before = planGets(server);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(planGets(server)).toBe(before + 1));

    const slow = deferred<unknown>();
    const load = server.routes['GET /api/household-plan'] as () => unknown;
    const old = load();
    server.routes['GET /api/household-plan'] = () => slow.promise;
    act(() => void window.dispatchEvent(new Event('focus')));
    server.routes['GET /api/household-plan'] = load;
    server.plan.view!.safeToSpend.amountCents = 12300;
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(await screen.findAllByText('$123.00')).not.toHaveLength(0);
    await act(async () => slow.resolve(old));
    expect(screen.getAllByText('$123.00')).not.toHaveLength(0);
    expect(screen.queryByText('$640.00')).not.toBeInTheDocument();
  });

  it('returns to the login form when the session has ended', async () => {
    const server = await open(planView());
    await section('Safe to spend until Nov 12');
    server.session.user = null;
    await userEvent.click(screen.getByRole('checkbox', { name: 'Venture minimum' }));
    expect(await screen.findByText('Your session has ended. Please log in again.')).toBeInTheDocument();
  });
});
