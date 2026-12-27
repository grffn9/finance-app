import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAM, fakeServer, ALEX } from '../test/fakeServer';
import { debt, debtsResponse } from '../test/fixtures';
import { fastUser, fillPurchase, openSpending, savePurchase, setMomIncome, target } from '../test/spending';
import type { Debt, Transaction } from '../types';

let user: ReturnType<typeof fastUser>;

beforeEach(() => {
  user = fastUser();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0)); // Thu Dec 17, 2026
});

const manual = { type: 'loan' as const, isManual: true, connectionId: 'conn_manual', institutionName: 'Added by hand', mask: null, creditLimitCents: null,
  aprSource: 'manual' as const, minimumPaymentSource: 'manual' as const, nextPaymentDueDate: null, dueDateSource: null, lastStatementBalanceCents: null,
  cycleStart: '2026-12-01', cycleEnd: '2026-12-31', missing: ['dueDate' as const] };
const dental = () => debt({ ...manual, accountId: 'acc_dental', name: 'Dental Plan', balanceOwedCents: 30_000, aprBps: 0, minimumPaymentCents: 10_000 });
const car = () => debt({ ...manual, accountId: 'acc_car', name: 'Old Car Loan', balanceOwedCents: 200_000, aprBps: 500, minimumPaymentCents: 15_000 });

/** A payment synced from Alex's checking account. */
function bankTxn(id: string, description: string, amountCents: number, over: Partial<Transaction> = {}): Transaction {
  return {
    id, userId: ALEX.id, accountId: 'acc_checking', accountName: 'Everyday Checking', amountCents, currency: 'USD', date: '2026-12-16', description,
    merchantName: null, category: 'LOAN_PAYMENTS', categoryTargetId: null, categoryTargetName: null, splits: [], categorySource: null,
    spendingExclusion: 'debtPayment', linkedDebtAccountId: null, linkedDebtName: null, debtLinkSource: null, recurringSeriesId: null, recurringCadence: null, pending: false, isShared: false,
    accountShared: false, isManual: false, ...over,
  };
}

/** Alex's income, a Health target and their two debts added by hand (the fake changes these objects as payments are linked). */
function setup(debts: Debt[] = [dental(), car()]) {
  const server = fakeServer({
    'GET /api/users/u_alex/debts': () => debtsResponse(debts),
    'GET /api/debts': () => debtsResponse(debts),
  });
  setMomIncome(server);
  server.targets.push(target({ id: 'ct_health', name: 'Health', amountCents: 50_000 }));
  return { server, debts };
}

const rowOf = (text: string) => screen.getByText(text).closest('tr')!;
const cardOf = (name: string) => screen.getByRole('listitem', { name });
const spentOn = (name: string) => within(cardOf(name)).getByText(/^spent$/i).nextElementSibling!.textContent;
async function openLink(description: string) {
  await user.click(within(await waitFor(() => rowOf(description))).getByRole('button', { name: /link to debt/i }));
  return screen.getByRole('dialog', { name: 'Link payment' });
}
async function openPayoff() {
  await user.click(screen.getByRole('tab', { name: 'Debt Payoff' }));
  return screen.findByRole('table');
}
const payoffRow = (name: string) => screen.getByRole('row', { name: new RegExp(name) });

describe('Linking payments to debts', () => {
  it('links a manual payment: it stops counting as spending, and the debt shows paid this cycle with a lower balance', async () => {
    const { server, debts } = setup();
    await openSpending(user, 'Health');
    await savePurchase(await fillPurchase('Check to Dental Office', '100.00', 'ct_health', user), user);
    await waitFor(() => expect(spentOn('Health')).toBe('$100.00'));

    const dialog = await openLink('Check to Dental Office');
    const select = within(dialog).getByLabelText(/^debt$/i);
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose a debt…', 'Dental Plan · $300.00', 'Old Car Loan · $2,000.00']);
    // Nothing chosen yet: it says what is missing.
    await user.click(within(dialog).getByRole('button', { name: /^link payment$/i }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/choose the debt/i);

    await user.selectOptions(select, 'acc_dental');
    await user.click(within(dialog).getByRole('button', { name: /^link payment$/i }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Link payment' })).not.toBeInTheDocument());
    const linked = server.mutations().at(-1)!;
    expect(linked).toMatchObject({ method: 'PUT', body: { debtAccountId: 'acc_dental' } });
    expect(linked.path).toMatch(/^\/api\/transactions\/tx_\d+\/debt-link$/);
    expect(linked.body).not.toHaveProperty('rule');

    await waitFor(() => expect(rowOf('Check to Dental Office')).toHaveTextContent('Paid to Dental Plan'));
    expect(within(rowOf('Check to Dental Office')).queryByRole('button', { name: /categorize/i })).not.toBeInTheDocument();
    await waitFor(() => expect(spentOn('Health')).toBe('$0.00'));
    expect(debts[0]).toMatchObject({ balanceOwedCents: 20_000, paidThisCycle: true, paidThisCycleCents: 10_000 });

    await openPayoff();
    await waitFor(() => expect(payoffRow('Dental Plan')).toHaveTextContent(/✓ paid this cycle/i));
    expect(payoffRow('Dental Plan')).toHaveTextContent(/balance\s*\$200\.00/i);
    expect(payoffRow('Old Car Loan')).not.toHaveTextContent(/paid this cycle/i);
  });

  it('saves a rule from the link dialog so future synced payments link themselves', async () => {
    const { server } = setup();
    server.transactions.push(bankTxn('tx_pmt', 'DENTAL OFFICE PMT 0423', 5_000));
    await openSpending(user, 'Health');
    expect(screen.getByText(/no payment rules yet/i)).toBeInTheDocument();

    const dialog = await openLink('DENTAL OFFICE PMT 0423');
    await user.selectOptions(within(dialog).getByLabelText(/^debt$/i), 'acc_dental');
    expect(within(dialog).queryByLabelText(/merchant or description contains/i)).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('checkbox', { name: /link future payments like this automatically/i }));
    // Starts from the description without its reference number; any amount until one is given.
    expect(within(dialog).getByLabelText(/merchant or description contains/i)).toHaveValue('DENTAL OFFICE PMT');
    expect(within(dialog).getByLabelText(/allowed difference/i)).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/usual amount/i), '50');
    await user.type(within(dialog).getByLabelText(/allowed difference/i), '5');
    await user.selectOptions(within(dialog).getByLabelText(/look in/i), 'description');
    await user.click(within(dialog).getByRole('button', { name: /^link payment$/i }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Link payment' })).not.toBeInTheDocument());
    // One request saves the link and the rule together.
    expect(server.mutations()).toHaveLength(1);
    expect(server.mutations()[0]).toMatchObject({
      method: 'PUT', path: '/api/transactions/tx_pmt/debt-link',
      body: { debtAccountId: 'acc_dental', rule: { pattern: 'DENTAL OFFICE PMT', field: 'description', amountCents: 5_000, amountToleranceCents: 500 } },
    });
    expect(server.debtLinkRules).toMatchObject([{ debtAccountId: 'acc_dental', pattern: 'DENTAL OFFICE PMT' }]);
    expect(server.transactions[0]).toMatchObject({ linkedDebtAccountId: 'acc_dental' });

    const listed = await screen.findByText(/“DENTAL OFFICE PMT”/);
    const item = listed.closest('li')!;
    expect(item).toHaveTextContent(/description contains “DENTAL OFFICE PMT”, \$50\.00 ± \$5\.00 → Paid to Dental Plan/);
    await user.click(within(item).getByRole('button', { name: /delete/i }));
    await waitFor(() => expect(screen.getByText(/no payment rules yet/i)).toBeInTheDocument());
    expect(server.mutations().at(-1)).toMatchObject({ method: 'DELETE', path: `/api/debt-link-rules/drule_1` });
  });

  it("doesn't offer the card a purchase is on, but does offer it for a payment from another account", async () => {
    const card = debt({ accountId: 'acc_card', name: 'Apple Card', balanceOwedCents: 90_000 });
    const { server } = setup([card, dental()]);
    server.transactions.push(
      bankTxn('tx_buy', 'APPLE STORE', 99_900, { accountId: 'acc_card', accountName: 'Apple Card', category: null, spendingExclusion: null }),
      bankTxn('tx_pay', 'GSBANK PAYMENT', 5_000),
    );
    await openSpending(user, 'Health');
    const optionsFor = async (description: string) => {
      const dialog = await openLink(description);
      const names = within(within(dialog).getByLabelText(/^debt$/i)).getAllByRole('option').map((o) => o.textContent);
      await user.click(within(dialog).getByRole('button', { name: /cancel/i }));
      return names;
    };
    expect(await optionsFor('APPLE STORE')).toEqual(['Choose a debt…', 'Dental Plan · $300.00']);
    expect(await optionsFor('GSBANK PAYMENT')).toEqual(['Choose a debt…', 'Apple Card · $900.00', 'Dental Plan · $300.00']);
  });

  it('shows a refused rule in the dialog and links nothing', async () => {
    const { server } = setup();
    server.transactions.push(bankTxn('tx_pmt', 'DENTAL OFFICE PMT 0423', 5_000));
    server.debtLinkRules.push({
      id: 'drule_old', userId: ALEX.id, debtAccountId: 'acc_dental', debtName: 'Dental Plan', field: 'any', pattern: 'dental office pmt',
      amountCents: null, amountToleranceCents: 0, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    });
    await openSpending(user, 'Health');
    const dialog = await openLink('DENTAL OFFICE PMT 0423');
    await user.selectOptions(within(dialog).getByLabelText(/^debt$/i), 'acc_car');
    await user.click(within(dialog).getByRole('checkbox', { name: /automatically/i }));
    await user.click(within(dialog).getByRole('button', { name: /^link payment$/i }));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent(/already have a payment rule/i));
    // Neither the link nor a second rule was saved.
    expect(server.transactions[0]).toMatchObject({ linkedDebtAccountId: null });
    expect(server.debtLinkRules).toHaveLength(1);
  });

  it('unlinks a payment, putting the balance back', async () => {
    const { server, debts } = setup();
    server.transactions.push(bankTxn('tx_pmt', 'DENTAL OFFICE PMT 0423', 5_000));
    await openSpending(user, 'Health');
    const dialog = await openLink('DENTAL OFFICE PMT 0423');
    await user.selectOptions(within(dialog).getByLabelText(/^debt$/i), 'acc_dental');
    await user.click(within(dialog).getByRole('button', { name: /^link payment$/i }));
    await waitFor(() => expect(rowOf('DENTAL OFFICE PMT 0423')).toHaveTextContent('Paid to Dental Plan'));
    expect(debts[0]!.balanceOwedCents).toBe(25_000);

    await user.click(within(rowOf('DENTAL OFFICE PMT 0423')).getByRole('button', { name: /^unlink$/i }));
    await waitFor(() => expect(rowOf('DENTAL OFFICE PMT 0423')).toHaveTextContent(/debt payment · not spending/i));
    expect(server.mutations().at(-1)).toMatchObject({ method: 'PUT', path: '/api/transactions/tx_pmt/debt-link', body: { debtAccountId: null } });
    expect(debts[0]).toMatchObject({ balanceOwedCents: 30_000, paidThisCycleCents: 0 });
  });

  it('offers Link only on the member’s own payments, and marks ones a rule linked', async () => {
    const { server } = setup();
    server.transactions.push(
      bankTxn('tx_rule', 'DENTAL OFFICE PMT 0517', 15_000, { linkedDebtAccountId: 'acc_dental', linkedDebtName: 'Dental Plan', debtLinkSource: 'rule' }),
      bankTxn('tx_pay', 'PAYROLL', -300_000, { category: 'INCOME', spendingExclusion: null }),
      bankTxn('tx_sam', 'Sam gas', 4_000, { userId: SAM.id, isShared: true, category: 'TRANSPORTATION', spendingExclusion: null }),
    );
    await openSpending(user, 'Health');
    const ruled = await waitFor(() => rowOf('DENTAL OFFICE PMT 0517'));
    expect(ruled).toHaveTextContent(/paid to dental plan · by rule/i);
    expect(within(ruled).getByRole('button', { name: /change link/i })).toBeInTheDocument();
    expect(within(rowOf('PAYROLL')).queryByRole('button', { name: /link/i })).not.toBeInTheDocument();
    expect(within(rowOf('Sam gas')).queryByRole('button', { name: /link/i })).not.toBeInTheDocument();
  });
});

describe('Paid off and the Debt Payoff plan', () => {
  it('marks a paid-off debt and rolls its minimum to the next target', async () => {
    const { server } = setup();
    server.payoffPlans.set(ALEX.id, { activeStrategyId: 'snowball', extraOverrideCents: 0 });
    server.transactions.push(bankTxn('tx_final', 'DENTAL OFFICE PMT 0517', 30_000));
    await openSpending(user, 'Health');
    const dialog = await openLink('DENTAL OFFICE PMT 0517');
    await user.selectOptions(within(dialog).getByLabelText(/^debt$/i), 'acc_dental');
    await user.click(within(dialog).getByRole('button', { name: /^link payment$/i }));
    await waitFor(() => expect(rowOf('DENTAL OFFICE PMT 0517')).toHaveTextContent('Paid to Dental Plan'));

    await openPayoff();
    await waitFor(() => expect(payoffRow('Dental Plan')).toHaveTextContent(/paid off/i));
    expect(payoffRow('Dental Plan')).toHaveTextContent(/balance\s*\$0\.00/i);
    expect(within(payoffRow('Old Car Loan')).getByText(/recommended payment/i).parentElement).toHaveTextContent('$250.00');
    expect(screen.getByText(/is paid off\. its/i)).toHaveTextContent('Dental Plan is paid off. Its $100.00 minimum now goes to Old Car Loan.');
    expect(screen.getByText(/minimums freed by paid-off debts/i).nextElementSibling).toHaveTextContent('$100.00');
  });
});

describe('Accounts after a linked payment changes', () => {
  /** What Accounts shows as owed: in total and on the dental debt. */
  const expectOwed = async (total: string, dentalOwed: string) => {
    await user.click(screen.getByRole('tab', { name: 'Accounts' }));
    await waitFor(() => expect(screen.getByRole('group', { name: 'Total owed' })).toHaveTextContent(total));
    expect(within(cardOf('Dental Plan')).getByText('Owed').nextElementSibling).toHaveTextContent(dentalOwed);
  };
  const backToSpending = async (description: string) => {
    await user.click(screen.getByRole('tab', { name: 'Spending' }));
    return waitFor(() => rowOf(description));
  };
  async function linkToDental(description: string) {
    const dialog = await openLink(description);
    await user.selectOptions(within(dialog).getByLabelText(/^debt$/i), 'acc_dental');
    await user.click(within(dialog).getByRole('button', { name: /^link payment$/i }));
    await waitFor(() => expect(rowOf(description)).toHaveTextContent('Paid to Dental Plan'));
  }

  it('shows the new balance after linking, and the old one again after unlinking', async () => {
    const { server } = setup();
    server.transactions.push(bankTxn('tx_pmt', 'DENTAL OFFICE PMT 0423', 5_000));
    await openSpending(user, 'Health');
    await linkToDental('DENTAL OFFICE PMT 0423');
    await expectOwed('$2,250.00', '$250.00');

    const row = await backToSpending('DENTAL OFFICE PMT 0423');
    await user.click(within(row).getByRole('button', { name: /^unlink$/i }));
    await waitFor(() => expect(rowOf('DENTAL OFFICE PMT 0423')).toHaveTextContent(/debt payment · not spending/i));
    await expectOwed('$2,300.00', '$300.00');
  });

  it('puts the balance back after a linked purchase is deleted', async () => {
    setup();
    await openSpending(user, 'Health');
    await savePurchase(await fillPurchase('Check to Dental Office', '100.00', 'ct_health', user), user);
    await linkToDental('Check to Dental Office');
    await expectOwed('$2,200.00', '$200.00');

    const row = await backToSpending('Check to Dental Office');
    await user.click(within(row).getByRole('button', { name: /^delete$/i }));
    await waitFor(() => expect(screen.queryByText('Check to Dental Office')).not.toBeInTheDocument());
    await expectOwed('$2,300.00', '$300.00');
  });
});
