import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateMonthlyAfterTaxCents } from '../../../src/simulation/tax';
import { App } from '../App';
import { formatCents } from '../format';
import { SAM, deferred, fakeServer, reply, ALEX, type FakeRequest } from '../test/fakeServer';
import { debt, debtsResponse } from '../test/fixtures';
import { addTarget, intercept, setMomIncome, target } from '../test/spending';
import type { Debt } from '../types';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0)); // Thu Dec 17, 2026
});

const high = () => debt({ accountId: 'acc_high', name: 'High Rate Card', balanceOwedCents: 100_000, aprBps: 2500, minimumPaymentCents: 5_000 });
const small = () => debt({ accountId: 'acc_small', name: 'Small Store Card', balanceOwedCents: 50_000, aprBps: 1000, minimumPaymentCents: 2_500 });
const samShared = () =>
  debt({ accountId: 'acc_sam', userId: SAM.id, ownerDisplayName: 'Sam', name: 'Sam Truck Loan', type: 'loan', isShared: true, balanceOwedCents: 300_000, aprBps: 600, minimumPaymentCents: 20_000 });

/** Alex's income, a $200 monthly target, and their two cards; Sam shared a loan with the household. */
function setup() {
  const mine: Debt[] = [high(), small()];
  const server = fakeServer({
    'GET /api/users/u_alex/debts': () => debtsResponse(mine),
    'GET /api/debts': () => debtsResponse([...mine, samShared()]),
  });
  setMomIncome(server, 600_000);
  server.targets.push(target({ id: 'ct_groceries', name: 'Groceries', amountCents: 20_000 }));
  return { server, mine };
}

const takeHome = estimateMonthlyAfterTaxCents(600_000, 0, '2026-12-17').monthlyNetCents;
const derived = takeHome - 20_000 - 7_500;

async function openPayoff() {
  render(<App />);
  await userEvent.click(await screen.findByRole('tab', { name: 'Debt Payoff' }));
  return screen.findByRole('table');
}

/** The figure shown under a label in one of the page's stat lists. */
const figure = (label: RegExp) => screen.getByText(label, { selector: 'dt' }).parentElement!.querySelector('dd')!.textContent;
const rowOf = (name: string) => screen.getByRole('row', { name: new RegExp(name) });
const recommendedIn = (name: string) => within(rowOf(name)).getByText(/recommended payment/i).parentElement!.textContent!.replace(/recommended payment/i, '').trim();
const strategy = (label: string) => screen.getByRole('listitem', { name: label });

describe('DebtPayoffPage', () => {
  it('is in the app nav and compares the strategies with what each would achieve', async () => {
    setup();
    await openPayoff();
    expect(screen.getByRole('heading', { name: 'Debt Payoff' })).toBeInTheDocument();
    for (const label of ['Avalanche', 'Snowball', 'Minimums only']) {
      const card = strategy(label);
      expect(within(card).getByText(/debt-free in \d+ months?/i)).toBeInTheDocument();
      expect(within(card).getByText(/total interest/i)).toBeInTheDocument();
      expect(within(card).getByRole('button', { name: 'Activate' })).toBeInTheDocument();
    }
    // Avalanche is used until one is chosen.
    expect(within(strategy('Avalanche')).getByText(/used until you activate/i)).toBeInTheDocument();
    expect(figure(/^total owed$/i)).toBe('$1,500.00');
  });

  it('derives the extra from profile income minus targets and minimums and recommends a payment per debt', async () => {
    setup();
    await openPayoff();
    expect(figure(/^extra each month$/i)).toBe(formatCents(derived));
    expect(figure(/^from your profile$/i)).toBe(formatCents(derived));
    expect(figure(/income after tax/i)).toBe(formatCents(takeHome));
    expect(figure(/category targets/i)).toBe(`−${formatCents(20_000)}`);
    expect(figure(/your minimum payments/i)).toBe(`−${formatCents(7_500)}`);

    // Avalanche: the 25% card gets its minimum plus all of the extra (it owes less than that, so all of it).
    expect(recommendedIn('High Rate Card')).toBe('$1,000.00');
    expect(recommendedIn('Small Store Card')).toBe(formatCents(Math.min(50_000, 2_500 + derived - 95_000)));
  });

  it('activates a strategy and honours an override, then clears it', async () => {
    const { server } = setup();
    await openPayoff();

    await userEvent.type(screen.getByLabelText(/override extra/i), '300');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(figure(/^extra each month$/i)).toContain('$300.00'));
    expect(screen.getByText('Override')).toBeInTheDocument();
    expect(server.mutations().at(-1)).toMatchObject({ method: 'PUT', path: '/api/payoff-plan/extra', body: { extraOverrideCents: 30_000 } });
    expect(recommendedIn('High Rate Card')).toBe('$350.00');
    expect(recommendedIn('Small Store Card')).toBe('$25.00');

    await userEvent.click(within(strategy('Snowball')).getByRole('button', { name: 'Activate' }));
    await waitFor(() => expect(recommendedIn('Small Store Card')).toBe('$325.00'));
    expect(recommendedIn('High Rate Card')).toBe('$50.00');
    expect(server.mutations().at(-1)).toMatchObject({ method: 'PUT', path: '/api/payoff-plan/strategy', body: { strategyId: 'snowball' } });
    expect(within(strategy('Snowball')).getByText('Active')).toBeInTheDocument();
    expect(within(strategy('Snowball')).queryByRole('button', { name: 'Activate' })).toBeNull();
    expect(server.payoffPlans.get(ALEX.id)).toEqual({ activeStrategyId: 'snowball', extraOverrideCents: 30_000 });

    await userEvent.click(screen.getByRole('button', { name: /clear override/i }));
    await waitFor(() => expect(figure(/^extra each month$/i)).toBe(formatCents(derived)));
    expect(server.mutations().at(-1)).toMatchObject({ path: '/api/payoff-plan/extra', body: { extraOverrideCents: null } });
    expect(screen.getByLabelText(/override extra/i)).toHaveValue('');
  });

  it('shows only the minimums as the monthly total when minimums-only is active, with text that fits', async () => {
    setup();
    await openPayoff();
    await userEvent.type(screen.getByLabelText(/override extra/i), '300');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(figure(/^paid toward debt each month$/i)).toBe('$375.00'));
    expect(screen.getByText(/avalanche and snowball use \$375\.00 a month in total/i)).toBeInTheDocument();

    await userEvent.click(within(strategy('Minimums only')).getByRole('button', { name: 'Activate' }));
    await waitFor(() => expect(figure(/^paid toward debt each month$/i)).toBe('$75.00'));
    expect(screen.getByText(/just the minimums, \$75\.00 a month in total\. when a debt is paid off, its payment stops/i)).toBeInTheDocument();
  });

  it('refuses an override that is not a dollar amount without sending it', async () => {
    const { server } = setup();
    await openPayoff();
    await userEvent.type(screen.getByLabelText(/override extra/i), 'lots');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText(/enter a dollar amount/i)).toBeInTheDocument();
    expect(server.mutations()).toEqual([]);
  });

  it('updates the recommended payments when a balance changes, without re-entering anything', async () => {
    const { mine } = setup();
    await openPayoff();
    await userEvent.type(screen.getByLabelText(/override extra/i), '300');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(within(strategy('Snowball')).getByRole('button', { name: 'Activate' }));
    await waitFor(() => expect(recommendedIn('Small Store Card')).toBe('$325.00'));

    // A sync (or an edit elsewhere) lowers the balance; the page re-reads the plan when the window is back in focus.
    mine[1] = { ...small(), balanceOwedCents: 20_000 };
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(recommendedIn('Small Store Card')).toBe('$200.00'));
    expect(recommendedIn('High Rate Card')).toBe('$175.00');
  });

  it("shows other members' shared debts only in the household view", async () => {
    setup();
    await openPayoff();
    expect(screen.queryByText('Sam Truck Loan')).toBeNull();

    await userEvent.click(screen.getByRole('tab', { name: 'Household' }));
    await waitFor(() => expect(screen.getByText('Sam Truck Loan')).toBeInTheDocument());
    expect(within(rowOf('Sam Truck Loan')).getByText('Shared by Sam')).toBeInTheDocument();
    expect(within(rowOf('Sam Truck Loan')).queryByRole('checkbox')).toBeNull();
    expect(within(rowOf('High Rate Card')).getByRole('checkbox', { name: /share high rate card/i })).toBeInTheDocument();
    expect(figure(/^total owed$/i)).toBe('$4,500.00');

    await userEvent.click(screen.getByRole('tab', { name: 'Personal' }));
    await waitFor(() => expect(screen.queryByText('Sam Truck Loan')).toBeNull());
  });

  it('shares one of your debts with the household from its row', async () => {
    const { server } = setup();
    server.routes['PATCH /api/accounts/acc_high/sharing'] = { id: 'acc_high', kind: 'account', userId: ALEX.id, isShared: true };
    await openPayoff();
    await userEvent.click(within(rowOf('High Rate Card')).getByRole('checkbox', { name: /share high rate card/i }));
    await waitFor(() => expect(server.mutations().at(-1)).toMatchObject({ method: 'PATCH', path: '/api/accounts/acc_high/sharing', body: { isShared: true } }));
  });

  it('shows the new sharing state in Accounts after a debt is shared, and again after it is unshared', async () => {
    const { server, mine } = setup();
    server.routes['PATCH /api/accounts/acc_high/sharing'] = (req: FakeRequest) => {
      const isShared = req.body?.isShared === true;
      mine[0] = { ...mine[0]!, isShared };
      return { id: 'acc_high', kind: 'account', userId: ALEX.id, isShared };
    };
    const shareSwitch = () => within(rowOf('High Rate Card')).getByRole('checkbox', { name: /share high rate card/i });
    const accountsSwitch = async () => {
      await userEvent.click(screen.getByRole('tab', { name: 'Accounts' }));
      const debts = await screen.findByRole('region', { name: /debts/i });
      return () => within(debts).getByRole('checkbox', { name: /share high rate card/i });
    };
    await openPayoff();

    await userEvent.click(shareSwitch());
    await waitFor(() => expect(shareSwitch()).toBeChecked());
    const afterSharing = await accountsSwitch();
    await waitFor(() => expect(afterSharing()).toBeChecked());

    await userEvent.click(screen.getByRole('tab', { name: 'Debt Payoff' }));
    await userEvent.click(shareSwitch());
    await waitFor(() => expect(shareSwitch()).not.toBeChecked());
    const afterUnsharing = await accountsSwitch();
    await waitFor(() => expect(afterUnsharing()).not.toBeChecked());
  });

  it('opens with the plan already updated by a change made on another page', async () => {
    setup();
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Spending' }));
    await addTarget('Dining Out', '100', 'monthly');
    await screen.findByRole('listitem', { name: 'Dining Out' });

    // No waiting: the new target's $100 is already off the extra when the page opens.
    await userEvent.click(screen.getByRole('tab', { name: 'Debt Payoff' }));
    expect(figure(/^extra each month$/i)).toBe(formatCents(derived - 10_000));
  });

  it('keeps Debt Payoff closed until its plans have loaded', async () => {
    const { server } = setup();
    const hold = deferred();
    intercept(server, 'GET /api/payoff-plan', async (_req, next) => {
      await hold.promise;
      return next();
    });
    render(<App />);
    const tab = await screen.findByRole('tab', { name: 'Debt Payoff' });
    expect(tab).toBeDisabled();
    await act(async () => hold.resolve());
    await waitFor(() => expect(tab).toBeEnabled());
    await userEvent.click(tab);
    expect(figure(/^extra each month$/i)).toBe(formatCents(derived));
  });

  it('asks for income when the profile has none', async () => {
    const { server } = setup();
    server.profiles.get(ALEX.id)!.profile.incomeCents = null;
    await openPayoff();
    expect(figure(/^extra each month$/i)).toBe('$0.00');
    expect(figure(/^from your profile$/i)).toBe('Add income in Profile');
    expect(recommendedIn('High Rate Card')).toBe('$50.00');
  });

  /** Comes back to the window, which re-reads the plan. */
  const refocus = () => act(async () => void window.dispatchEvent(new Event('focus')));

  it('keeps the figures under a notice with Retry when a refresh fails, until one works', async () => {
    const { server, mine } = setup();
    let down = false;
    intercept(server, 'GET /api/payoff-plan', (_req, next) => (down ? reply(500, { error: 'Database is busy' }) : next()));
    await openPayoff();
    expect(screen.queryByRole('alert')).toBeNull();

    down = true;
    await refocus();
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(/couldn't refresh your payment plan.*out of date.*database is busy/i);
    expect(figure(/^total owed$/i)).toBe('$1,500.00');
    expect(notice.compareDocumentPosition(screen.getByText('Total owed')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    down = false;
    mine[1] = { ...small(), balanceOwedCents: 20_000 };
    await userEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(figure(/^total owed$/i)).toBe('$1,200.00'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('offers Retry when the plan has never loaded', async () => {
    const { server } = setup();
    let down = true;
    intercept(server, 'GET /api/payoff-plan', (_req, next) => (down ? reply(500, { error: 'Database is busy' }) : next()));
    render(<App />);
    const tab = await screen.findByRole('tab', { name: 'Debt Payoff' });
    await waitFor(() => expect(tab).toBeEnabled());
    await userEvent.click(tab);
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent("Couldn't load your payment plan: Database is busy");

    down = false;
    await userEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('returns to the login form when a refresh finds the session has ended', async () => {
    const { server } = setup();
    await openPayoff();
    // Only the plan's own read answers 401, so no other request can be what signs the member out.
    server.routes['GET /api/payoff-plan'] = reply(401, { error: 'Unauthorized' });
    await refocus();
    expect(await screen.findByText(/session has ended/i)).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
