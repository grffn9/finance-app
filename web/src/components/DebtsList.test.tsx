import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { debt, debtsResponse } from '../test/fixtures';
import { renderApp } from '../test/renderApp';

const debtsSection = () => screen.getByRole('region', { name: /debts/i });
const row = (name: RegExp) => within(debtsSection()).getByRole('listitem', { name });

describe('debts list', () => {
  it('shows each debt with balance, APR, minimum payment and due date', async () => {
    await renderApp({
      'GET /api/users/u_alex/debts': debtsResponse([
        debt(),
        debt({ accountId: 'acc_qs', name: 'Quicksilver', mask: '4242', balanceOwedCents: 50000, aprBps: 2799, aprSource: 'manual', minimumPaymentCents: 2500, nextPaymentDueDate: '2026-11-15' }),
      ]),
    });

    const venture = row(/venture/i);
    expect(venture).toHaveTextContent('Capital One');
    expect(venture).toHaveTextContent('••9999');
    expect(venture).toHaveTextContent('$1,200.00');
    expect(venture).toHaveTextContent('24.99%');
    expect(venture).toHaveTextContent('$40.00');
    expect(venture).toHaveTextContent('Nov 20 · in 15 days');
    expect(row(/quicksilver/i)).toHaveTextContent('27.99%');
    expect(row(/quicksilver/i)).toHaveTextContent(/entered by you/i);
  });

  it('flags overdue debts and missing details', async () => {
    await renderApp({
      'GET /api/users/u_alex/debts': debtsResponse([
        debt({ isOverdue: true }),
        debt({ accountId: 'acc_loan', name: 'Car loan', type: 'loan', aprBps: null, aprSource: null, nextPaymentDueDate: null, dueDateSource: null, missing: ['apr', 'dueDate'] }),
      ]),
    });

    expect(row(/venture/i)).toHaveTextContent(/overdue/i);
    expect(row(/car loan/i)).toHaveTextContent(/missing: APR, due date/i);
    expect(within(row(/car loan/i)).getByRole('button', { name: /add details/i })).toBeInTheDocument();
    expect(within(row(/venture/i)).queryByText(/overdue/i)).toBeInTheDocument();
  });

  it('shows an empty state when there are no debts', async () => {
    await renderApp({ 'GET /api/users/u_alex/debts': debtsResponse([]) });
    expect(within(debtsSection()).getByText(/no credit cards or loans/i)).toBeInTheDocument();
  });
});

describe('editing debt terms', () => {
  it('saves APR, minimum payment and due day, then refreshes', async () => {
    let saved = false;
    const server = await renderApp({
      'PUT /api/accounts/acc_loan/debt-terms': () => {
        saved = true;
        return {};
      },
      'GET /api/users/u_alex/debts': () =>
        debtsResponse([
          saved
            ? debt({ accountId: 'acc_loan', name: 'Car loan', aprBps: 649, aprSource: 'manual', missing: [] })
            : debt({ accountId: 'acc_loan', name: 'Car loan', aprBps: null, aprSource: null, minimumPaymentCents: null, minimumPaymentSource: null, missing: ['apr', 'minimumPayment'] }),
        ]),
    });

    await userEvent.click(within(row(/car loan/i)).getByRole('button', { name: /add details/i }));
    const form = screen.getByRole('form', { name: /car loan/i });
    await userEvent.type(within(form).getByLabelText(/apr/i), '6.49');
    await userEvent.type(within(form).getByLabelText(/minimum payment/i), '$1,234.5');
    await userEvent.type(within(form).getByLabelText(/due day/i), '15');
    await userEvent.click(within(form).getByRole('button', { name: /save/i }));

    await waitFor(() => expect(row(/car loan/i)).toHaveTextContent('6.49%'));
    expect(screen.queryByRole('form', { name: /car loan/i })).not.toBeInTheDocument();
    expect(server.mutations()).toEqual([
      expect.objectContaining({
        method: 'PUT',
        body: { userId: 'u_alex', aprBps: 649, minimumPaymentCents: 123450, paymentDueDay: 15 },
      }),
    ]);
  });

  it('keeps existing manual values and sends null for cleared fields', async () => {
    const server = await renderApp({
      'PUT /api/accounts/acc_venture/debt-terms': {},
      'GET /api/users/u_alex/debts': debtsResponse([
        // Due on the 31st: November clamps the date to the 30th, but the rule stays 31.
        debt({ aprBps: 2799, aprSource: 'manual', minimumPaymentCents: 4000, minimumPaymentSource: 'provider', nextPaymentDueDate: '2026-11-30', dueDateSource: 'manual', manualPaymentDueDay: 31 }),
      ]),
    });

    await userEvent.click(within(row(/venture/i)).getByRole('button', { name: /edit/i }));
    const form = screen.getByRole('form', { name: /venture/i });
    expect(within(form).getByLabelText(/apr/i)).toHaveValue('27.99');
    expect(within(form).getByLabelText(/minimum payment/i)).toHaveValue(''); // bank-provided: not a manual value
    expect(within(form).getByLabelText(/due day/i)).toHaveValue('31');

    await userEvent.clear(within(form).getByLabelText(/apr/i));
    await userEvent.click(within(form).getByRole('button', { name: /save/i }));

    await waitFor(() => expect(server.mutations()).toHaveLength(1));
    expect(server.mutations()[0]!.body).toEqual({ userId: 'u_alex', aprBps: null, minimumPaymentCents: null, paymentDueDay: 31 });
  });

  it('rejects invalid values without sending anything', async () => {
    const server = await renderApp();
    await userEvent.click(within(row(/venture/i)).getByRole('button', { name: /edit/i }));
    const form = screen.getByRole('form', { name: /venture/i });

    await userEvent.type(within(form).getByLabelText(/apr/i), '250');
    await userEvent.type(within(form).getByLabelText(/due day/i), '32');
    await userEvent.click(within(form).getByRole('button', { name: /save/i }));

    expect(within(form).getByText(/APR must be between 0 and 100/i)).toBeInTheDocument();
    expect(within(form).getByText(/due day must be a whole number from 1 to 31/i)).toBeInTheDocument();
    expect(server.mutations()).toEqual([]);
  });

  it('cancel closes the form without saving', async () => {
    const server = await renderApp();
    await userEvent.click(within(row(/venture/i)).getByRole('button', { name: /edit/i }));
    await userEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
    expect(server.mutations()).toEqual([]);
  });
});
