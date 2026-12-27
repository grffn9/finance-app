import { render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { SAM, deferred, fakeBill, type FakeRequest, fakeServer, ALEX } from '../test/fakeServer';
import { fastUser, fillPurchase, intercept, openSpending, param, savePurchase } from '../test/spending';
import type { Transaction } from '../types';

let user: ReturnType<typeof fastUser>;

beforeEach(() => {
  user = fastUser();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0)); // Thu Dec 17, 2026
});

/** A charge synced from Alex's card. */
function cardTxn(id: string, description: string, amountCents: number, date: string, over: Partial<Transaction> = {}): Transaction {
  return {
    id, userId: ALEX.id, accountId: 'acc_card', accountName: 'Everyday Card', amountCents, currency: 'USD', date, description,
    merchantName: null, category: 'ENTERTAINMENT', categoryTargetId: null, categoryTargetName: null, splits: [], categorySource: null,
    spendingExclusion: null, linkedDebtAccountId: null, linkedDebtName: null, debtLinkSource: null, recurringSeriesId: null, recurringCadence: null,
    pending: false, isShared: false, accountShared: false, isManual: false, ...over,
  };
}

/** Three monthly Spotify charges a few cents apart, a gym, and a one-off purchase. */
function history(): Transaction[] {
  return [
    cardTxn('sp1', 'SPOTIFY USA', 1_199, '2026-09-17'), cardTxn('sp2', 'SPOTIFY USA', 1_199, '2026-10-17'), cardTxn('sp3', 'SPOTIFY USA', 1_209, '2026-11-17'),
    cardTxn('gym1', 'IRONWORKS GYM', 4_500, '2026-09-24'), cardTxn('gym2', 'IRONWORKS GYM', 4_500, '2026-10-22'), cardTxn('gym3', 'IRONWORKS GYM', 4_500, '2026-11-19'),
    cardTxn('garden', 'GARDEN CENTER', 8_999, '2026-11-27'),
  ];
}

async function openBills() {
  await user.click(await screen.findByRole('tab', { name: 'Bills' }));
  return screen.findByRole('heading', { name: 'Probable bills' });
}
const bill = (payee: string) => screen.getByRole('listitem', { name: payee });
const suggestion = (payee: string) => screen.getByText(payee, { selector: 'strong' }).closest('li')!;
const probableSection = () => screen.getByRole('region', { name: 'Probable bills' });

describe('Marking a transaction recurring', () => {
  it('marks a logged purchase monthly from Spending and shows it among upcoming bills, paid, with its next due date', async () => {
    const server = fakeServer();
    await openSpending(user);
    await savePurchase(await fillPurchase('Water utility', '38.50', undefined, user), user);
    const row = await waitFor(() => screen.getByText('Water utility', { selector: 'td' }).closest('tr')!);

    await user.click(within(row).getByRole('button', { name: /mark recurring/i }));
    const dialog = screen.getByRole('dialog', { name: 'Mark recurring' });
    expect(within(dialog).getByLabelText('Payee')).toHaveValue('Water utility');
    expect(within(dialog).getByLabelText(/usual amount/i)).toHaveValue('38.5');
    expect(within(dialog).getByLabelText(/allowed difference/i)).toHaveAttribute('placeholder', '$1.93 (default)');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Next due Jan 17, 2027: one month after this payment.');
    await user.selectOptions(within(dialog).getByLabelText(/how often/i), 'weekly');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Next due Dec 24, 2026: one week after this payment.');
    await user.selectOptions(within(dialog).getByLabelText(/how often/i), 'Monthly');
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Mark recurring' })).not.toBeInTheDocument());
    expect(server.mutations().at(-1)).toMatchObject({
      method: 'POST', path: '/api/recurring',
      body: { transactionId: 'tx_1', cadence: 'monthly', payee: 'Water utility', expectedAmountCents: 3_850, amountToleranceCents: 193, isShared: false },
    });
    await waitFor(() => expect(within(screen.getByText('Water utility', { selector: 'td' }).closest('tr')!).getByText('Recurring · Monthly')).toBeInTheDocument());
    expect(within(screen.getByText('Water utility', { selector: 'td' }).closest('tr')!).queryByRole('button', { name: /mark recurring/i })).not.toBeInTheDocument();

    await openBills();
    const card = await waitFor(() => bill('Water utility'));
    expect(card).toHaveTextContent(/Monthly · \$38\.50 ± \$1\.93/);
    expect(card).toHaveTextContent('Paid');
    expect(card).toHaveTextContent('Next dueJan 17, 2027 (in 31 days)');
    expect(card).toHaveTextContent('Last paymentDec 17, 2026 · $38.50');
  });

  it('offers Mark recurring only on the member’s own payments, and shows the dialog’s refusal', async () => {
    const server = fakeServer();
    server.transactions.push(
      cardTxn('tx_pay', 'PAYROLL', -300_000, '2026-12-15', { category: 'INCOME' }),
      cardTxn('tx_sam', 'Sam gas', 4_000, '2026-12-14', { userId: SAM.id, isShared: true }),
      cardTxn('tx_water', 'CITY WATER 0423', 3_850, '2026-12-10'),
    );
    await openSpending(user);
    const rowOf = (text: string) => screen.getByText(text, { selector: 'td' }).closest('tr')!;
    await waitFor(() => rowOf('PAYROLL'));
    expect(within(rowOf('PAYROLL')).queryByRole('button', { name: /mark recurring/i })).not.toBeInTheDocument();
    expect(within(rowOf('Sam gas')).queryByRole('button', { name: /mark recurring/i })).not.toBeInTheDocument();

    await user.click(within(rowOf('CITY WATER 0423')).getByRole('button', { name: /mark recurring/i }));
    const dialog = screen.getByRole('dialog', { name: 'Mark recurring' });
    // The payee starts from the description without its reference number.
    expect(within(dialog).getByLabelText('Payee')).toHaveValue('CITY WATER');
    await user.clear(within(dialog).getByLabelText('Payee'));
    await user.type(within(dialog).getByLabelText('Payee'), 'Electric company');
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent(/must match this payment/i));
    expect(server.bills).toEqual([]);
  });
});

describe('Probable bills', () => {
  it('lists regular charges found by matching rules, confirms one, and a dismissed one never comes back', async () => {
    const server = fakeServer();
    server.transactions.push(...history());
    render(<App />);
    await openBills();
    const section = probableSection();
    await waitFor(() => expect(within(section).getByText('SPOTIFY USA')).toBeInTheDocument());
    expect(suggestion('SPOTIFY USA')).toHaveTextContent('Monthly · $12.09 · 3 payments since Sep 17, 2026 · next due Dec 17, 2026');
    expect(suggestion('IRONWORKS GYM')).toHaveTextContent('Monthly · $45.00');
    expect(section).not.toHaveTextContent('GARDEN CENTER');
    expect(screen.getByText(/no bills tracked yet/i)).toBeInTheDocument();

    await user.click(within(suggestion('SPOTIFY USA')).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(bill('SPOTIFY USA')).toHaveTextContent('Due today'));
    expect(server.mutations().at(-1)).toMatchObject({ method: 'POST', path: '/api/recurring/suggestions/confirm', body: { key: 'monthly:1209:spotify usa', asOf: '2026-12-17' } });
    expect(bill('SPOTIFY USA')).toHaveTextContent('Next dueDec 17, 2026 (today)');
    expect(bill('SPOTIFY USA')).toHaveTextContent('Payments matched3');
    expect(within(probableSection()).queryByText('SPOTIFY USA')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Due in the next 30 days: $12.09 across 1 bill.');

    // A successful dismissal takes effect even while the following list request is still pending.
    const suggestionsRoute = 'GET /api/recurring/suggestions';
    const getSuggestions = server.routes[suggestionsRoute] as (req: FakeRequest) => unknown;
    let finishRefresh!: () => void;
    const pending = new Promise<void>((resolve) => { finishRefresh = resolve; });
    server.routes[suggestionsRoute] = async (req: FakeRequest) => {
      await pending;
      return getSuggestions(req);
    };
    await user.click(within(suggestion('IRONWORKS GYM')).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByText('IRONWORKS GYM')).not.toBeInTheDocument());
    expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/recurring/suggestions/dismiss', expect.objectContaining({ keepalive: true }));
    finishRefresh();
    expect(server.mutations().at(-1)).toMatchObject({ path: '/api/recurring/suggestions/dismiss', body: { key: 'monthly:4500:ironworks gym' } });
    expect(screen.getByText(/no probable bills right now/i)).toBeInTheDocument();

    // A reload, and a new gym charge at a new price: still not suggested.
    server.transactions.push(cardTxn('gym4', 'IRONWORKS GYM', 4_900, '2026-12-17'));
    await user.click(screen.getByRole('tab', { name: 'Spending' }));
    await openBills();
    await waitFor(() => expect(bill('SPOTIFY USA')).toBeInTheDocument());
    expect(screen.queryByText('IRONWORKS GYM')).not.toBeInTheDocument();

    // Until the dismissal is undone.
    await user.click(screen.getByRole('button', { name: 'Show dismissed (1)' }));
    expect(screen.getByText(/IRONWORKS GYM · Monthly · \$45\.00/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Suggest again' }));
    await waitFor(() => expect(within(probableSection()).getByText('IRONWORKS GYM')).toBeInTheDocument());
  });

  it('marks a bill paid when its payment syncs, and due again when it is overdue', async () => {
    const server = fakeServer();
    server.transactions.push(...history());
    render(<App />);
    await openBills();
    await waitFor(() => suggestion('SPOTIFY USA'));
    await user.click(within(suggestion('SPOTIFY USA')).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(bill('SPOTIFY USA')).toHaveTextContent('Due today'));

    server.transactions.push(cardTxn('sp4', 'SPOTIFY USA', 1_209, '2026-12-17'));
    expect(server.syncBills()).toBe(1);
    await user.click(screen.getByRole('tab', { name: 'Spending' }));
    await openBills();
    await waitFor(() => expect(bill('SPOTIFY USA')).toHaveTextContent('Paid'));
    expect(bill('SPOTIFY USA')).toHaveTextContent('Next dueJan 17, 2027 (in 31 days)');
    expect(bill('SPOTIFY USA')).toHaveTextContent('Last paymentDec 17, 2026 · $12.09');
    expect(screen.getByRole('status')).toHaveTextContent('Nothing due in the next 30 days.');

    // Five weeks on with no payment: overdue.
    vi.setSystemTime(new Date(2027, 0, 21, 12, 0, 0));
    await user.click(screen.getByRole('tab', { name: 'Spending' }));
    await openBills();
    await waitFor(() => expect(bill('SPOTIFY USA')).toHaveTextContent('Overdue'));
    expect(bill('SPOTIFY USA')).toHaveTextContent('Jan 17, 2027 (4 days ago)');
  });
});

describe('Due in the next 30 days', () => {
  /** Opens Bills on Christmas Day with these bills, and returns the line that totals them. */
  async function totalOf(...bills: ReturnType<typeof fakeBill>[]) {
    vi.setSystemTime(new Date(2026, 11, 25, 12, 0, 0));
    fakeServer().bills.push(...bills);
    render(<App />);
    await openBills();
    await waitFor(() => expect(bill(bills[0]!.payee)).toBeInTheDocument());
    return screen.getByRole('status');
  }
  const rent = fakeBill({ id: 'bill_rent', payee: 'Oak Street Rent', expectedAmountCents: 150_000, lastPaidDate: '2026-12-01', lastPaidCents: 150_000, nextDueDate: '2027-01-01' });
  const cleaner = fakeBill({ id: 'bill_cleaner', payee: 'Cleaner', cadence: 'weekly', expectedAmountCents: 5_000, nextDueDate: '2026-12-26' });

  it('counts a bill whose last cycle was paid when it is due again in 7 days', async () => {
    expect(await totalOf(rent)).toHaveTextContent('Due in the next 30 days: $1,500.00 across 1 bill.');
    expect(bill('Oak Street Rent')).toHaveTextContent('Paid');
    expect(bill('Oak Street Rent')).toHaveTextContent('Next dueJan 1, 2027 (in 7 days)');
  });

  it('counts a weekly bill once for each due date', async () => {
    // Dec 26, Jan 2, 9, 16 and 23.
    expect(await totalOf(cleaner)).toHaveTextContent('Due in the next 30 days: $250.00 across 1 bill.');
  });

  it('adds up several bills, leaving out one due after the 30 days', async () => {
    const insurance = fakeBill({ id: 'bill_insurance', payee: 'Insurance', cadence: 'annual', expectedAmountCents: 90_000, nextDueDate: '2027-01-25' });
    expect(await totalOf(rent, cleaner, insurance)).toHaveTextContent('Due in the next 30 days: $1,750.00 across 2 bills.');
  });
});

describe('Tracking and sharing bills', () => {
  it('adds a bill for a payee, edits it, and stops tracking it', async () => {
    const server = fakeServer();
    render(<App />);
    await openBills();
    await user.click(screen.getByRole('button', { name: 'Add bill' }));
    const dialog = screen.getByRole('dialog', { name: 'New bill' });
    await user.type(within(dialog).getByLabelText('Payee'), 'Oak Street Rent');
    await user.type(within(dialog).getByLabelText(/usual amount/i), '1500');
    await user.clear(within(dialog).getByLabelText(/next due/i));
    await user.type(within(dialog).getByLabelText(/next due/i), '2027-01-01');
    await user.click(within(dialog).getByRole('button', { name: 'Save bill' }));

    await waitFor(() => expect(bill('Oak Street Rent')).toHaveTextContent('Upcoming'));
    expect(server.mutations().at(-1)).toMatchObject({
      method: 'POST', path: '/api/recurring',
      body: { payee: 'Oak Street Rent', cadence: 'monthly', expectedAmountCents: 150_000, amountToleranceCents: 7_500, nextDueDate: '2027-01-01', isShared: false },
    });
    expect(bill('Oak Street Rent')).toHaveTextContent('Next dueJan 1, 2027 (in 15 days)');
    expect(bill('Oak Street Rent')).toHaveTextContent('Last paymentNone yet');

    await user.click(within(bill('Oak Street Rent')).getByRole('button', { name: 'Edit' }));
    const edit = screen.getByRole('dialog', { name: 'Edit bill' });
    expect(within(edit).getByLabelText(/allowed difference/i)).toHaveValue('75');
    await user.selectOptions(within(edit).getByLabelText(/how often/i), 'annual');
    await user.click(within(edit).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bill('Oak Street Rent')).toHaveTextContent('Annually · $1,500.00'));
    expect(server.mutations().at(-1)).toMatchObject({ method: 'PATCH', path: `/api/recurring/${server.bills[0]!.id}`, body: { cadence: 'annual' } });

    await user.click(within(bill('Oak Street Rent')).getByRole('button', { name: 'Stop tracking' }));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'Oak Street Rent' })).not.toBeInTheDocument());
    expect(server.bills).toEqual([]);
  });

  it('keeps bills private until shared; others see a shared bill in the household view, read only', async () => {
    const server = fakeServer();
    server.bills.push(
      fakeBill({ id: 'bill_mine', payee: 'Water utility', expectedAmountCents: 3_850, nextDueDate: '2027-01-15', lastPaidDate: '2026-12-15', lastPaidCents: 3_850 }),
      fakeBill({ id: 'bill_sam', userId: SAM.id, payee: 'Internet', expectedAmountCents: 6_000, nextDueDate: '2026-12-20', isShared: true }),
      fakeBill({ id: 'bill_sam_private', userId: SAM.id, payee: 'Sam gym', expectedAmountCents: 3_000 }),
    );
    render(<App />);
    await openBills();
    await waitFor(() => expect(bill('Internet')).toHaveTextContent('Shared by Sam'));
    expect(screen.queryByText('Sam gym')).not.toBeInTheDocument();
    expect(within(bill('Internet')).queryByRole('button')).not.toBeInTheDocument();
    expect(within(bill('Internet')).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(bill('Internet')).toHaveTextContent('Upcoming');

    await user.click(within(bill('Water utility')).getByRole('checkbox', { name: 'Share Water utility with the household' }));
    await waitFor(() => expect(server.bills[0]!.isShared).toBe(true));
    expect(server.mutations().at(-1)).toMatchObject({ method: 'PATCH', path: '/api/recurring/bill_mine/sharing', body: { isShared: true } });

    await user.click(screen.getByRole('tab', { name: 'Personal' }));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'Internet' })).not.toBeInTheDocument());
    expect(bill('Water utility')).toBeInTheDocument();
  });

  /** Bills with one of Alex's and one Sam shares; records the view each list request asks for. */
  async function openTwoViews() {
    const server = fakeServer();
    server.bills.push(
      fakeBill({ id: 'bill_mine', payee: 'Water utility', expectedAmountCents: 3_850, nextDueDate: '2027-01-15' }),
      fakeBill({ id: 'bill_sam', userId: SAM.id, payee: 'Internet', expectedAmountCents: 6_000, nextDueDate: '2026-12-20', isShared: true }),
    );
    const scopes: Array<string | null> = [];
    intercept(server, 'GET /api/recurring', (req, next) => (scopes.push(param(req, 'scope')), next()));
    render(<App />);
    await openBills();
    await waitFor(() => expect(bill('Internet')).toBeInTheDocument());
    return { server, scopes };
  }

  /** Switches to Personal and waits for its bills, which leave out Sam's. */
  async function switchToPersonal() {
    await user.click(screen.getByRole('tab', { name: 'Personal' }));
    await waitFor(() => expect(bill('Water utility')).toBeInTheDocument());
    expect(screen.queryByRole('listitem', { name: 'Internet' })).not.toBeInTheDocument();
  }

  it('reloads the view on screen when a change started in another view finishes late', async () => {
    const { server, scopes } = await openTwoViews();
    const gate = deferred();
    intercept(server, 'PATCH /api/recurring/:id/sharing', async (_req, next) => (await gate.promise, next()));
    await user.click(within(bill('Water utility')).getByRole('checkbox', { name: /share water utility/i }));
    await switchToPersonal();

    scopes.length = 0;
    gate.resolve();
    await waitFor(() => expect(scopes).toEqual(['personal']));
    await waitFor(() => expect(within(bill('Water utility')).getByRole('checkbox', { name: /share water utility/i })).toBeChecked());
    expect(screen.queryByText(/loading your bills/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'Internet' })).not.toBeInTheDocument();
  });

  it('reloads the view on screen when a bill dialog saved in another view finishes late', async () => {
    const { server, scopes } = await openTwoViews();
    const gate = deferred();
    intercept(server, 'POST /api/recurring', async (_req, next) => (await gate.promise, next()));
    await user.click(screen.getByRole('button', { name: 'Add bill' }));
    const dialog = screen.getByRole('dialog', { name: 'New bill' });
    await user.type(within(dialog).getByLabelText('Payee'), 'Oak Street Rent');
    await user.type(within(dialog).getByLabelText(/usual amount/i), '1500');
    await user.click(within(dialog).getByRole('button', { name: 'Save bill' }));
    await switchToPersonal();

    scopes.length = 0;
    gate.resolve();
    await waitFor(() => expect(scopes).toEqual(['personal']));
    await waitFor(() => expect(bill('Oak Street Rent')).toBeInTheDocument());
    expect(screen.queryByRole('dialog', { name: 'New bill' })).not.toBeInTheDocument();
    expect(screen.queryByText(/loading your bills/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'Internet' })).not.toBeInTheDocument();
  });
});
