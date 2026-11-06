import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { deferred, fakeServer, reply } from './test/fakeServer';
import { account, connection, debt, debtsResponse } from './test/fixtures';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 5, 12, 0));
});

const signedIn = () => localStorage.setItem('financeApp.apiKey', 'good-key');

describe('API key screen', () => {
  it('asks for the key, then loads the dashboard with it', async () => {
    const server = fakeServer();
    render(<App />);

    await userEvent.type(screen.getByLabelText(/api key/i), 'good-key');
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));

    expect(await screen.findByRole('heading', { name: /debts/i })).toBeInTheDocument();
    expect(server.requests.every((r) => r.authorization === 'Bearer good-key')).toBe(true);
    expect(localStorage.getItem('financeApp.apiKey')).toBe('good-key');
  });

  it('goes back to the key screen with a message when the key is rejected', async () => {
    localStorage.setItem('financeApp.apiKey', 'stale-key');
    fakeServer({ 'GET /api/config': reply(401, { error: 'Unauthorized' }) });
    render(<App />);

    expect(await screen.findByText(/not accepted/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/api key/i)).toBeInTheDocument();
    expect(localStorage.getItem('financeApp.apiKey')).toBeNull();
  });
});

describe('user selection', () => {
  it('loads the remembered user and switches when another is picked', async () => {
    signedIn();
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
    signedIn();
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
    signedIn();
    fakeServer({ 'GET /api/users': [] });
    render(<App />);
    expect(await screen.findByText(/npm run user:create/)).toBeInTheDocument();
  });

  it('shows a banner when loading fails', async () => {
    signedIn();
    fakeServer({ 'GET /api/users/u_alex/debts': reply(500, { error: 'Internal error' }) });
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal error');
  });
});

describe('summary cards', () => {
  it('shows totals, minimum payments, cash and the next payment', async () => {
    signedIn();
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
