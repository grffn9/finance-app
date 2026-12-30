import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAM, fakeServer, ALEX } from '../test/fakeServer';
import { fastUser, fillPurchase, openSpending, savePurchase, setMomIncome, target } from '../test/spending';
import type { Transaction } from '../types';

let user: ReturnType<typeof fastUser>;

beforeEach(() => {
  user = fastUser();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0)); // Thu Dec 17, 2026
});

/** A purchase synced from Alex's checking account, not yet categorized. */
function bankTxn(id: string, description: string, amountCents: number, over: Partial<Transaction> = {}): Transaction {
  return {
    id, userId: ALEX.id, accountId: 'acc_checking', accountName: 'Joint Checking', amountCents, currency: 'USD', date: '2026-12-16', description,
    merchantName: null, category: 'GENERAL_MERCHANDISE', categoryTargetId: null, categoryTargetName: null, splits: [], categorySource: null,
    spendingExclusion: null, linkedDebtAccountId: null, linkedDebtName: null, debtLinkSource: null, recurringSeriesId: null, recurringCadence: null, pending: false, isShared: false, accountShared: false, isManual: false, ...over,
  };
}

function serverWithPurchases() {
  const server = fakeServer();
  setMomIncome(server);
  server.targets.push(target({ id: 'ct_groc', name: 'Groceries', amountCents: 40_000 }), target({ id: 'ct_home', name: 'Household', amountCents: 30_000 }));
  server.transactions.push(
    bankTxn('tx_tj', 'TRADER JOES #123', 5_520),
    bankTxn('tx_target', 'TARGET T-0911', 10_000),
    bankTxn('tx_xfer', 'ONLINE TRANSFER TO SAVINGS', 50_000, { category: 'TRANSFER_OUT', spendingExclusion: 'transfer' }),
  );
  return server;
}

const rowOf = (text: string) => screen.getByText(text).closest('tr')!;
const cardOf = (name: string) => screen.getByRole('listitem', { name });
const spentOn = (name: string) => within(cardOf(name)).getByText(/^spent$/i).nextElementSibling!.textContent;
async function openCategorize(description: string) {
  await user.click(within(await waitFor(() => rowOf(description))).getByRole('button', { name: /categorize/i }));
  return screen.getByRole('dialog', { name: /categorize purchase/i });
}

describe('Categorizing transactions on Spending', () => {
  it('lists synced and manual purchases together and marks transfers as not spending', async () => {
    serverWithPurchases();
    await openSpending(user, 'Groceries');
    await savePurchase(await fillPurchase('Farmers market', '20.00', 'ct_groc', user), user);

    await waitFor(() => expect(screen.getByText('Farmers market')).toBeInTheDocument());
    expect(rowOf('Farmers market')).toHaveTextContent(/manual/i);
    expect(rowOf('TRADER JOES #123')).toHaveTextContent('Joint Checking');
    const transfer = rowOf('ONLINE TRANSFER TO SAVINGS');
    expect(transfer).toHaveTextContent(/transfer · not spending/i);
    expect(within(transfer).queryByRole('button', { name: /categorize/i })).not.toBeInTheDocument();
    await waitFor(() => expect(spentOn('Groceries')).toBe('$20.00'));
  });

  it('assigns one category, then splits a purchase across two that must add up', async () => {
    const server = serverWithPurchases();
    await openSpending(user, 'Groceries');

    const one = await openCategorize('TRADER JOES #123');
    await user.selectOptions(within(one).getByLabelText(/^category$/i), 'Groceries');
    await user.click(within(one).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(spentOn('Groceries')).toBe('$55.20'));
    expect(rowOf('TRADER JOES #123')).toHaveTextContent('Groceries');
    expect(server.mutations().at(-1)).toMatchObject({ method: 'PUT', path: '/api/transactions/tx_tj/categorization', body: { categoryTargetId: 'ct_groc' } });

    const split = await openCategorize('TARGET T-0911');
    await user.click(within(split).getByRole('button', { name: /split across categories/i }));
    const categories = within(split).getAllByLabelText(/^category \d$/i);
    const amounts = within(split).getAllByLabelText(/^amount \d/i);
    expect(amounts[0]).toHaveValue('100'); // the whole amount starts on the first line
    await user.selectOptions(categories[0]!, 'Groceries');
    await user.clear(amounts[0]!);
    await user.type(amounts[0]!, '60');
    await user.selectOptions(categories[1]!, 'Household');
    await user.type(amounts[1]!, '30');
    expect(within(split).getByRole('status')).toHaveTextContent('$10.00 left to assign');
    await user.click(within(split).getByRole('button', { name: /^save$/i }));
    expect(within(split).getByRole('alert')).toHaveTextContent(/adds up to \$90\.00.*\$100\.00/i);

    await user.clear(amounts[1]!);
    await user.type(amounts[1]!, '40');
    await user.click(within(split).getByRole('button', { name: /^save$/i }));
    await waitFor(() => {
      expect(spentOn('Groceries')).toBe('$115.20');
      expect(spentOn('Household')).toBe('$40.00');
    });
    expect(rowOf('TARGET T-0911')).toHaveTextContent(/Groceries \$60\.00.*Household \$40\.00/);
    expect(server.mutations().at(-1)!.body).toEqual({
      splits: [{ categoryTargetId: 'ct_groc', amountCents: 6_000 }, { categoryTargetId: 'ct_home', amountCents: 4_000 }],
    });
  });

  it('saves a merchant rule from a purchase, lists it, and deletes it', async () => {
    const server = serverWithPurchases();
    await openSpending(user, 'Groceries');
    expect(screen.getByText(/no rules yet/i)).toBeInTheDocument();

    const dialog = await openCategorize('TRADER JOES #123');
    await user.selectOptions(within(dialog).getByLabelText(/^category$/i), 'Groceries');
    await user.click(within(dialog).getByRole('button', { name: /rule for future purchases/i }));
    const match = within(dialog).getByLabelText(/merchant or description contains/i);
    expect(match).toHaveValue('TRADER JOES');
    await user.selectOptions(within(dialog).getByLabelText(/look in/i), 'description');
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(server.rules).toEqual([expect.objectContaining({ userId: ALEX.id, pattern: 'TRADER JOES', field: 'description', categoryTargetId: 'ct_groc' })]);
    const rules = screen.getByRole('region', { name: /categorization rules/i });
    await waitFor(() => expect(rules).toHaveTextContent(/description contains “TRADER JOES” → Groceries/));

    await user.click(within(rules).getByRole('button', { name: /^delete$/i }));
    await waitFor(() => expect(within(rules).getByText(/no rules yet/i)).toBeInTheDocument());
    expect(server.rules).toEqual([]);
  });

  it('asks for a category before saving a rule, and shows a refused rule without categorizing', async () => {
    const server = serverWithPurchases();
    server.rules.push({
      id: 'rule_old', userId: ALEX.id, field: 'any', pattern: 'trader joes', categoryTargetId: 'ct_home', categoryTargetName: 'Household',
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    });
    await openSpending(user, 'Groceries');

    const dialog = await openCategorize('TRADER JOES #123');
    await user.click(within(dialog).getByRole('button', { name: /rule for future purchases/i }));
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/choose the category/i);

    await user.selectOptions(within(dialog).getByLabelText(/^category$/i), 'Groceries');
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent(/already have a rule/i));
    expect(server.transactions.find((t) => t.id === 'tx_tj')).toMatchObject({ categoryTargetId: null, categorySource: null });
  });

  it("shows a rule-filed purchase as such and offers no Categorize on another member's shared purchase", async () => {
    const server = serverWithPurchases();
    server.transactions.push(
      bankTxn('tx_rule', 'TRADER JOES #456', 1_000, { categoryTargetId: 'ct_groc', categoryTargetName: 'Groceries', categorySource: 'rule' }),
      bankTxn('tx_sam', 'SAM HARDWARE', 2_500, { userId: SAM.id, isShared: true }),
    );
    await openSpending(user, 'Groceries');

    await waitFor(() => expect(rowOf('TRADER JOES #456')).toHaveTextContent(/Groceries · by rule/));
    expect(spentOn('Groceries')).toBe('$10.00');
    expect(within(rowOf('SAM HARDWARE')).queryByRole('button', { name: /categorize/i })).not.toBeInTheDocument();
  });

  describe('a category the dialog must not lose', () => {
    const optionShown = (dialog: HTMLElement) => within(dialog).getByLabelText<HTMLSelectElement>(/^category$/i).selectedOptions[0]!.textContent;
    const sent = (server: ReturnType<typeof fakeServer>) => server.mutations().filter((r) => r.path.endsWith('/categorization'));
    async function save(dialog: HTMLElement) {
      await user.click(within(dialog).getByRole('button', { name: /^save$/i }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    }
    /** A $300 hotel: filed under Travel by hand, or only matching it by the bank's category. */
    function serverWithHotel({ filed, isArchived }: { filed: boolean; isArchived: boolean }) {
      const server = serverWithPurchases();
      server.targets.push(target({ id: 'ct_travel', name: 'Travel', isArchived }));
      server.transactions.push(
        bankTxn('tx_hotel', 'SEASIDE HOTEL', 30_000, {
          category: 'TRAVEL', ...(filed && { categoryTargetId: 'ct_travel', categoryTargetName: 'Travel', categorySource: 'user' as const }),
        }),
      );
      return server;
    }

    it.each([
      { how: 'filed under an archived target', filed: true, isArchived: true, shown: 'Travel (archived)' },
      { how: 'matched to a target by name', filed: false, isArchived: false, shown: 'Travel' },
      { how: 'matched to an archived target by name', filed: false, isArchived: true, shown: 'Travel (archived)' },
    ])('shows and keeps it on a purchase $how, and still clears it', async ({ filed, isArchived, shown }) => {
      const server = serverWithHotel({ filed, isArchived });
      await openSpending(user, 'Groceries');

      const unchanged = await openCategorize('SEASIDE HOTEL');
      expect(optionShown(unchanged)).toBe(shown);
      await save(unchanged);
      expect(sent(server)).toEqual([]);
      if (isArchived) {
        await user.click(screen.getByRole('button', { name: /show archived/i }));
        await user.click(screen.getByRole('button', { name: /^restore$/i }));
        await screen.findByRole('listitem', { name: 'Travel' });
      }
      expect(spentOn('Travel')).toBe('$300.00');

      const clearing = await openCategorize('SEASIDE HOTEL');
      await user.selectOptions(within(clearing).getByLabelText(/^category$/i), 'Uncategorized');
      await save(clearing);
      expect(sent(server).map((r) => r.body)).toEqual([{ categoryTargetId: null }]);
      await waitFor(() => expect(spentOn('Travel')).toBe('$0.00'));
    });

    it('clears an archived category without restoring it', async () => {
      const server = serverWithHotel({ filed: true, isArchived: true });
      await openSpending(user, 'Groceries');

      const dialog = await openCategorize('SEASIDE HOTEL');
      await user.selectOptions(within(dialog).getByLabelText(/^category$/i), 'Uncategorized');
      await save(dialog);
      expect(server.transactions.find((t) => t.id === 'tx_hotel')).toMatchObject({ categoryTargetId: null, categorySource: 'user' });
    });

    it('keeps a split that uses an archived target', async () => {
      const server = serverWithHotel({ filed: false, isArchived: true });
      const splits = [
        { categoryTargetId: 'ct_travel', categoryTargetName: 'Travel', amountCents: 20_000 },
        { categoryTargetId: 'ct_groc', categoryTargetName: 'Groceries', amountCents: 10_000 },
      ];
      Object.assign(server.transactions.find((t) => t.id === 'tx_hotel')!, { splits, categorySource: 'user' });
      await openSpending(user, 'Groceries');

      const dialog = await openCategorize('SEASIDE HOTEL');
      expect(within(dialog).getByLabelText('Category 1')).toHaveValue('ct_travel');
      await save(dialog);
      expect(sent(server)).toEqual([]);
      expect(server.transactions.find((t) => t.id === 'tx_hotel')).toMatchObject({ splits });
    });

    it('saves a rule without filing a purchase whose category is unchanged', async () => {
      const server = serverWithHotel({ filed: false, isArchived: false });
      await openSpending(user, 'Travel');

      const dialog = await openCategorize('SEASIDE HOTEL');
      await user.click(within(dialog).getByRole('button', { name: /rule for future purchases/i }));
      await save(dialog);
      expect(server.rules).toEqual([expect.objectContaining({ pattern: 'SEASIDE HOTEL', categoryTargetId: 'ct_travel' })]);
      expect(sent(server)).toEqual([]);
    });

    it('shows Uncategorized when the matching name does not count: cleared by hand, or not in US dollars', async () => {
      const server = serverWithHotel({ filed: false, isArchived: false });
      server.transactions.push(
        bankTxn('tx_cleared', 'CLEARED HOTEL', 1_000, { category: 'TRAVEL', categorySource: 'user' }),
        bankTxn('tx_cad', 'TORONTO HOTEL', 2_000, { category: 'TRAVEL', currency: 'CAD' }),
      );
      await openSpending(user, 'Travel');

      for (const description of ['CLEARED HOTEL', 'TORONTO HOTEL']) {
        const dialog = await openCategorize(description);
        expect(optionShown(dialog)).toBe('Uncategorized');
        await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
      }
    });
  });
});
