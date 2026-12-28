import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { reply } from '../test/fakeServer';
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

  it('labels a debt in another currency', async () => {
    await renderApp({ 'GET /api/users/u_alex/debts': debtsResponse([debt(), debt({ accountId: 'cad', name: 'Maple Card', currency: 'CAD', balanceOwedCents: 90000 })]) });
    expect(row(/maple card/i)).toHaveTextContent('CAD, not in totals');
    expect(row(/maple card/i)).toHaveTextContent('900.00 CAD');
    expect(row(/maple card/i)).toHaveTextContent('40.00 CAD');
    expect(row(/venture/i)).not.toHaveTextContent('not in totals');
    expect(screen.getByRole('group', { name: 'Total owed' })).toHaveTextContent('$1,200.00');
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
        body: { userId: 'u_alex', aprBps: 649, minimumPaymentCents: 123450, paymentDueDay: 15, paymentMatch: null },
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
    expect(server.mutations()[0]!.body).toEqual({ userId: 'u_alex', aprBps: null, minimumPaymentCents: null, paymentDueDay: 31, paymentMatch: null });
  });

  it("saves the text payments show under in the bank, so they aren't counted as spending too", async () => {
    const server = await renderApp({
      'PUT /api/accounts/acc_venture/debt-terms': {},
      'GET /api/users/u_alex/debts': debtsResponse([debt({ paymentMatch: 'OLD TEXT' })]),
    });

    await userEvent.click(within(row(/venture/i)).getByRole('button', { name: /edit/i }));
    const form = screen.getByRole('form', { name: /venture/i });
    const match = within(form).getByLabelText(/payments show in the bank as/i);
    expect(match).toHaveValue('OLD TEXT');
    await userEvent.clear(match);
    await userEvent.type(match, '  IRS USATAXPYMT ');
    await userEvent.click(within(form).getByRole('button', { name: /save/i }));

    await waitFor(() => expect(server.mutations()).toHaveLength(1));
    expect(server.mutations()[0]!.body).toMatchObject({ paymentMatch: 'IRS USATAXPYMT' });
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

describe('debts added by hand', () => {
  const irs = (over = {}) =>
    debt({
      accountId: 'acc_irs', connectionId: 'conn_manual', institutionName: 'Added by hand', name: 'IRS installment agreement', mask: null, type: 'loan',
      balanceOwedCents: 1_500_000, creditLimitCents: null, aprSource: 'manual', minimumPaymentSource: 'manual', dueDateSource: 'manual', isManual: true, ...over,
    });

  it('adds a debt no bank reports, then refreshes', async () => {
    let added = false;
    const server = await renderApp({
      'POST /api/users/u_alex/manual-debts': () => {
        added = true;
        return reply(201, irs());
      },
      'GET /api/users/u_alex/debts': () => debtsResponse(added ? [irs(), debt()] : [debt()]),
    });

    await userEvent.click(within(debtsSection()).getByRole('button', { name: /add a debt/i }));
    const form = screen.getByRole('form', { name: /add a debt/i });
    await userEvent.type(within(form).getByLabelText(/^name/i), 'IRS installment agreement');
    await userEvent.selectOptions(within(form).getByLabelText(/^kind/i), 'other');
    await userEvent.type(within(form).getByLabelText(/balance owed/i), '15,000');
    await userEvent.type(within(form).getByLabelText(/apr/i), '10');
    await userEvent.type(within(form).getByLabelText(/minimum payment/i), '1100');
    await userEvent.type(within(form).getByLabelText(/due day/i), '28');
    await userEvent.type(within(form).getByLabelText(/payments show in the bank as/i), 'IRS USATAXPYMT');
    await userEvent.click(within(form).getByRole('button', { name: /add debt/i }));

    await waitFor(() => expect(row(/irs installment/i)).toHaveTextContent('$15,000.00'));
    expect(screen.queryByRole('form', { name: /add a debt/i })).not.toBeInTheDocument();
    expect(server.mutations()).toEqual([
      expect.objectContaining({
        method: 'POST',
        body: {
          name: 'IRS installment agreement', type: 'loan', subtype: 'other', balanceCents: 1_500_000, creditLimitCents: null,
          aprBps: 1000, minimumPaymentCents: 110_000, paymentDueDay: 28, paymentMatch: 'IRS USATAXPYMT',
        },
      }),
    ]);
  });

  it('asks for a credit limit on a card, and needs a name and a balance', async () => {
    const server = await renderApp({ 'POST /api/users/u_alex/manual-debts': reply(201, irs()) });
    await userEvent.click(within(debtsSection()).getByRole('button', { name: /add a debt/i }));
    const form = screen.getByRole('form', { name: /add a debt/i });

    expect(within(form).queryByLabelText(/credit limit/i)).not.toBeInTheDocument();
    await userEvent.selectOptions(within(form).getByLabelText(/^kind/i), 'credit card');
    expect(within(form).getByLabelText(/credit limit/i)).toBeInTheDocument();

    await userEvent.click(within(form).getByRole('button', { name: /add debt/i }));
    expect(within(form).getByText(/give the debt a name/i)).toBeInTheDocument();
    expect(within(form).getByText(/enter the balance owed/i)).toBeInTheDocument();
    expect(server.mutations()).toEqual([]);

    await userEvent.click(within(form).getByRole('button', { name: /cancel/i }));
    expect(screen.queryByRole('form', { name: /add a debt/i })).not.toBeInTheDocument();
  });

  it('updates the balance of a debt added by hand', async () => {
    let updated = false;
    const server = await renderApp({
      'PATCH /api/accounts/acc_irs/manual-debt': () => {
        updated = true;
        return irs({ balanceOwedCents: 1_400_000 });
      },
      'GET /api/users/u_alex/debts': () => debtsResponse([irs({ balanceOwedCents: updated ? 1_400_000 : 1_500_000 }), debt()]),
    });

    expect(within(row(/venture/i)).queryByRole('button', { name: /update balance/i })).not.toBeInTheDocument();
    await userEvent.click(within(row(/irs installment/i)).getByRole('button', { name: /update balance/i }));
    const form = screen.getByRole('form', { name: /balance of irs installment/i });
    const input = within(form).getByLabelText(/balance owed/i);
    expect(input).toHaveValue('15000');
    await userEvent.clear(input);
    await userEvent.type(input, '14000');
    await userEvent.click(within(form).getByRole('button', { name: /save/i }));

    await waitFor(() => expect(row(/irs installment/i)).toHaveTextContent('$14,000.00'));
    expect(server.mutations()).toEqual([expect.objectContaining({ method: 'PATCH', body: { userId: 'u_alex', balanceCents: 1_400_000 } })]);
  });

  it('refuses a new balance it would misread, without sending it', async () => {
    const server = await renderApp({ 'GET /api/users/u_alex/debts': debtsResponse([irs()]) });
    await userEvent.click(within(row(/irs installment/i)).getByRole('button', { name: /update balance/i }));
    const form = screen.getByRole('form', { name: /balance of irs installment/i });
    const input = within(form).getByLabelText(/balance owed/i);
    for (const text of ['1e5', '12,50', '2%']) {
      await userEvent.clear(input);
      await userEvent.type(input, text);
      await userEvent.click(within(form).getByRole('button', { name: /save/i }));
      expect(within(form).getByText(/enter the balance owed as a dollar amount/i)).toBeInTheDocument();
    }
    expect(server.mutations()).toEqual([]);
  });

  it('deletes a debt added by hand after asking; bank debts have no delete', async () => {
    let deleted = false;
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const server = await renderApp({
      'DELETE /api/accounts/acc_irs': () => {
        deleted = true;
        return reply(204);
      },
      'GET /api/users/u_alex/debts': () => debtsResponse(deleted ? [debt()] : [irs(), debt()]),
    });

    expect(within(row(/venture/i)).queryByRole('button', { name: /delete/i })).not.toBeInTheDocument();
    await userEvent.click(within(row(/irs installment/i)).getByRole('button', { name: /delete/i }));

    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/delete irs installment agreement/i));
    await waitFor(() => expect(within(debtsSection()).queryByRole('listitem', { name: /irs installment/i })).not.toBeInTheDocument());
    expect(server.mutations()).toEqual([expect.objectContaining({ method: 'DELETE', url: '/api/accounts/acc_irs?userId=u_alex' })]);
  });
});

describe('adding a debt when the refresh afterwards fails', () => {
  it('closes the form once the debt is saved, reports the refresh error, and never sends it twice', async () => {
    let added = false;
    const server = await renderApp({
      'POST /api/users/u_alex/manual-debts': () => {
        added = true;
        return reply(201, debt({ accountId: 'acc_new', name: 'Dentist plan', isManual: true }));
      },
      'GET /api/users/u_alex/debts': () => (added ? reply(500, { error: 'Database is busy' }) : debtsResponse([debt()])),
    });

    await userEvent.click(within(debtsSection()).getByRole('button', { name: /add a debt/i }));
    const form = screen.getByRole('form', { name: /add a debt/i });
    await userEvent.type(within(form).getByLabelText(/^name/i), 'Dentist plan');
    await userEvent.type(within(form).getByLabelText(/balance owed/i), '2500');
    await userEvent.click(within(form).getByRole('button', { name: /add debt/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Database is busy');
    expect(screen.queryByRole('form', { name: /add a debt/i })).not.toBeInTheDocument();
    expect(server.mutations().filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it('rejects a balance larger than the app can store, without sending it', async () => {
    const server = await renderApp();
    await userEvent.click(within(debtsSection()).getByRole('button', { name: /add a debt/i }));
    const form = screen.getByRole('form', { name: /add a debt/i });
    await userEvent.type(within(form).getByLabelText(/^name/i), 'Huge loan');
    await userEvent.type(within(form).getByLabelText(/balance owed/i), '30,000,000');
    await userEvent.click(within(form).getByRole('button', { name: /add debt/i }));

    expect(within(form).getByText(/at most \$21,474,836\.47/i)).toBeInTheDocument();
    expect(server.mutations()).toEqual([]);
  });
});

describe('cosigned debts somebody else pays', () => {
  const summary = () => screen.getByRole('region', { name: 'Summary' });
  const stat = (name: string) => within(summary()).getByRole('group', { name });
  const debts = () => debtsResponse([debt(), debt({ accountId: 'acc_student', name: 'Student loan', balanceOwedCents: 900000, minimumPaymentCents: 30000, nextPaymentDueDate: '2026-11-10' })]);
  const edit = async () => {
    await userEvent.click(within(row(/student loan/i)).getByRole('button', { name: /edit/i }));
    return screen.getByRole('form', { name: /student loan/i });
  };

  it('tags the debt and takes it out of the summary, and unticking puts it back', async () => {
    const server = await renderApp({
      'PUT /api/accounts/acc_student/debt-terms': {},
      'GET /api/users/u_alex/debts': debts(),
    });
    expect(stat('Total owed')).toHaveTextContent('$10,200.00');
    expect(stat('Total owed')).not.toHaveTextContent(/cosigned/);

    let form = await edit();
    expect(within(form).queryByLabelText('Name of who pays')).not.toBeInTheDocument();
    await userEvent.click(within(form).getByRole('checkbox', { name: 'Someone else pays this' }));
    await userEvent.type(within(form).getByLabelText(/name of who pays/i), ' Sam ');
    await userEvent.click(within(form).getByRole('button', { name: /save/i }));

    await waitFor(() => expect(row(/student loan/i)).toHaveTextContent('Cosigned, paid by Sam'));
    expect(server.mutations().at(-1)).toMatchObject({ method: 'PUT', path: '/api/accounts/acc_student/responsibility', body: { userId: 'u_alex', paidBy: 'Sam' } });
    expect(stat('Total owed')).toHaveTextContent('$1,200.00');
    expect(stat('Total owed')).toHaveTextContent('1 debt, plus $9,000.00 cosigned');
    expect(stat('Minimum payments')).toHaveTextContent('$40.00');
    expect(stat('Next payment')).toHaveTextContent('Nov 20');

    form = await edit();
    expect(within(form).getByLabelText(/name of who pays/i)).toHaveValue('Sam');
    await userEvent.click(within(form).getByRole('checkbox', { name: 'Someone else pays this' }));
    await userEvent.click(within(form).getByRole('button', { name: /save/i }));

    await waitFor(() => expect(row(/student loan/i)).not.toHaveTextContent(/cosigned/i));
    expect(server.mutations().at(-1)!.body).toEqual({ userId: 'u_alex', paidBy: null });
    expect(stat('Total owed')).toHaveTextContent('$10,200.00');
    expect(stat('Next payment')).toHaveTextContent('Nov 10');
  });

  it('asks for a name before saving', async () => {
    const server = await renderApp({ 'GET /api/users/u_alex/debts': debts() });
    const form = await edit();
    await userEvent.click(within(form).getByRole('checkbox', { name: 'Someone else pays this' }));
    await userEvent.click(within(form).getByRole('button', { name: /save/i }));
    expect(within(form).getByText('Enter who pays it.')).toBeInTheDocument();
    expect(server.mutations()).toEqual([]);
  });
});
