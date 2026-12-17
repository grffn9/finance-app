import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateMonthlyAfterTaxCents } from '../../../src/simulation/tax';
import { formatCents } from '../format';
import { SAM, deferred, fakeServer, reply } from '../test/fakeServer';
import { debt, debtsResponse } from '../test/fixtures';
import { addTarget, fillPurchase, intercept, openSpending, param, savePurchase, setMomIncome, SUMMARY, target } from '../test/spending';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0)); // Thu Dec 17, 2026
});

/** A fake server with Alex's income and `targets`; `minimumCents` adds one debt with that minimum payment. */
function serverWith(targets: Parameters<typeof target>[0][] = [], minimumCents?: number) {
  const debts = minimumCents === undefined ? {} : debtsResponse([debt({ minimumPaymentCents: minimumCents })]);
  const server = fakeServer(minimumCents === undefined ? {} : { 'GET /api/users/u_alex/debts': debts, 'GET /api/debts': debts });
  setMomIncome(server);
  server.targets.push(...targets.map(target));
  return server;
}

const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const cardOf = (name: string) => screen.getByRole('listitem', { name });
const editDialog = async (name: string) => {
  await userEvent.click(within(await screen.findByRole('listitem', { name })).getByRole('button', { name: /^edit$/i }));
  return screen.getByRole('dialog', { name: /edit spending goal/i });
};
const setAmount = async (dialog: HTMLElement, amount: string) => {
  const field = within(dialog).getByLabelText(/target amount/i);
  await userEvent.clear(field);
  await userEvent.type(field, amount);
};
const saveEdit = (dialog: HTMLElement) => userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));

describe('SpendingPage', () => {
  it('creates weekly and monthly targets, logs purchases, shows spent/remaining/over totals, and updates debt-paydown capacity', async () => {
    const server = serverWith([], 10_000);
    await openSpending();

    // Initial capacity: take-home minus $100 minimum payment (no active targets yet)
    await waitFor(() => expect(screen.getByText('$100.00')).toBeInTheDocument());
    const capacityDt = screen.getByText(/^remaining debt-paydown capacity$/i);
    const initialCapacityText = capacityDt.parentElement!.textContent ?? '';

    // Create weekly Groceries ($150) and monthly Dining Out ($200)
    await addTarget('Groceries', '150', 'weekly');
    expect(await screen.findByRole('listitem', { name: 'Groceries' })).toBeInTheDocument();
    await addTarget('Dining Out', '200', 'monthly');
    expect(await screen.findByRole('listitem', { name: 'Dining Out' })).toBeInTheDocument();

    // Capacity decreased compared to before adding targets
    expect(capacityDt.parentElement!.textContent).not.toBe(initialCapacityText);

    // Log purchase in Groceries ($40 today)
    await savePurchase(await fillPurchase('Market run', '40.00', server.targets[0]!.id));
    await waitFor(() => {
      expect(cardOf('Groceries')).toHaveTextContent('$40.00');
      expect(cardOf('Groceries')).toHaveTextContent('$110.00');
    });

    // Log purchase 8 days ago (Dec 9 -> last week) -> ignored in this week's Groceries spent
    const old = await fillPurchase('Old market run', '25.00', server.targets[0]!.id);
    const dateInput = within(old).getByLabelText(/^date$/i);
    await userEvent.clear(dateInput);
    await userEvent.type(dateInput, '2026-12-09');
    await savePurchase(old);
    await waitFor(() => expect(screen.getByText('Old market run')).toBeInTheDocument());
    expect(cardOf('Groceries')).toHaveTextContent('$40.00');

    // Overspend Groceries ($130 today => $170 spent, $20 over)
    await savePurchase(await fillPurchase('Big stock-up', '130.00', server.targets[0]!.id));
    await waitFor(() => {
      expect(cardOf('Groceries')).toHaveTextContent(/over by \$20\.00/i);
      expect(cardOf('Groceries')).toHaveTextContent('$170.00');
      expect(cardOf('Groceries')).toHaveTextContent('$20.00');
    });

    // Edit Groceries to $250 => $80 remaining, Over back to $0.00
    const edit = await editDialog('Groceries');
    await setAmount(edit, '250');
    await saveEdit(edit);
    await waitFor(() => {
      expect(cardOf('Groceries')).toHaveTextContent('$250.00');
      expect(cardOf('Groceries')).toHaveTextContent('$80.00');
      expect(cardOf('Groceries')).not.toHaveTextContent(/over by/i);
    });

    // Archive Dining Out => leaves active list, can be shown and restored
    await userEvent.click(within(cardOf('Dining Out')).getByRole('button', { name: /archive/i }));
    await userEvent.click(within(screen.getByRole('dialog', { name: /confirm archive/i })).getByRole('button', { name: /confirm/i }));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'Dining Out' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /show archived \(1\)/i })).toBeInTheDocument();
  });

  it('supports per-target household sharing and hides other members actions in Household view', async () => {
    const server = serverWith([
      { id: 'ct_sam', userId: SAM.id, name: 'Sam Tools', amountCents: 10_000, isShared: true },
      { id: 'ct_sam_private', userId: SAM.id, name: 'Sam Secret', amountCents: 5_000 },
    ]);
    const shareCalls: Array<Record<string, unknown> | null> = [];
    intercept(server, 'PATCH /api/category-targets/:id/sharing', (req, next) => (shareCalls.push(req.body), next()));
    await openSpending();

    // Household view shows Sam's shared target (read-only), never Sam's private target
    const samCard = await screen.findByRole('listitem', { name: 'Sam Tools' });
    expect(samCard).toHaveTextContent(/shared by sam/i);
    expect(within(samCard).queryByRole('button')).not.toBeInTheDocument();
    expect(within(samCard).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByText('Sam Secret')).not.toBeInTheDocument();

    // Switching to Personal hides Sam's shared target
    await userEvent.click(screen.getByRole('tab', { name: 'Personal' }));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'Sam Tools' })).not.toBeInTheDocument());

    // Create Alex's target and toggle Share
    await addTarget('Utilities', '300');
    const shareCheckbox = within(await screen.findByRole('listitem', { name: 'Utilities' })).getByRole('checkbox', { name: /share utilities with the household/i });
    expect(shareCheckbox).not.toBeChecked();
    await userEvent.click(shareCheckbox);
    await waitFor(() => expect(shareCalls).toEqual([{ isShared: true }]));
  });

  it('shows no debt-paydown figure until the server summary (with active targets) arrives', async () => {
    const server = serverWith([{ id: 'ct_rent', name: 'Rent buffer', amountCents: 50_000 }], 10_000);
    const gate = deferred();
    intercept(server, SUMMARY, async (_req, next) => (await gate.promise, next()));

    await openSpending();
    expect(await screen.findByText(/loading your spending totals/i)).toBeInTheDocument();
    // No estimate that leaves out the active targets: nothing at all until the server answers.
    expect(screen.queryByText(/^remaining debt-paydown capacity$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^estimated monthly take-home$/i)).not.toBeInTheDocument();

    gate.resolve();
    const capacity = await screen.findByText(/^remaining debt-paydown capacity$/i);
    const takeHome = estimateMonthlyAfterTaxCents(600_000, 0).monthlyNetCents;
    expect(capacity.parentElement).toHaveTextContent(formatCents(takeHome - 10_000 - 50_000));
  });

  it('shows an error and no figures when the summary fails to load, and recovers on Retry', async () => {
    const server = serverWith([{ id: 'ct_rent', name: 'Rent buffer', amountCents: 50_000 }]);
    let failing = true;
    intercept(server, SUMMARY, (_req, next) => (failing ? reply(500, { error: 'Database unavailable' }) : next()));

    await openSpending();
    expect(await screen.findByText(/couldn't load your spending totals/i)).toHaveTextContent(/database unavailable/i);
    expect(screen.queryByText(/^remaining debt-paydown capacity$/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'Rent buffer' })).not.toBeInTheDocument();
    expect(screen.getByText(/targets are unavailable until the page loads/i)).toBeInTheDocument();

    failing = false;
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText(/^remaining debt-paydown capacity$/i)).toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'Rent buffer' })).toBeInTheDocument();
    expect(screen.queryByText(/couldn't load your spending totals/i)).not.toBeInTheDocument();
  });

  const MINE_AND_SAMS = [
    { id: 'ct_mine', name: 'Alex Groceries', amountCents: 20_000 },
    { id: 'ct_sam', userId: SAM.id, name: 'Sam Tools', amountCents: 10_000, isShared: true },
  ];

  it("never shows one scope's totals under the other tab, even when responses arrive out of order", async () => {
    const server = serverWith(MINE_AND_SAMS);
    let hold = false;
    const held: Array<{ scope: string | null; gate: ReturnType<typeof deferred<void>> }> = [];
    intercept(server, SUMMARY, async (req, next) => {
      if (hold) {
        const gate = deferred();
        held.push({ scope: param(req, 'scope'), gate });
        await gate.promise;
      }
      return next();
    });

    expect(await openSpending(userEvent, 'Sam Tools')).toBeInTheDocument();
    hold = true;
    await userEvent.click(screen.getByRole('tab', { name: 'Personal' }));
    // Household totals leave as soon as Personal is picked, before Personal's answer arrives.
    expect(screen.queryByRole('listitem', { name: 'Sam Tools' })).not.toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'Alex Groceries' })).not.toBeInTheDocument();
    expect(screen.getByText(/loading your spending totals/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Household' }));
    await userEvent.click(screen.getByRole('tab', { name: 'Personal' }));
    await waitFor(() => expect(held.map((h) => h.scope)).toEqual(['personal', 'household', 'personal']));

    // The newest (Personal) answers first; the older Household and Personal answers come in late.
    held[2]!.gate.resolve();
    expect(await screen.findByRole('listitem', { name: 'Alex Groceries' })).toBeInTheDocument();
    held[1]!.gate.resolve();
    held[0]!.gate.resolve();
    await flush();
    await flush();

    expect(screen.getByRole('tab', { name: 'Personal' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('listitem', { name: 'Alex Groceries' })).toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'Sam Tools' })).not.toBeInTheDocument();
    expect(screen.queryByText(/loading your spending totals/i)).not.toBeInTheDocument();
  });

  it('links a logged purchase to its target by id without copying the target name onto it', async () => {
    const server = serverWith([{ id: 'ct_gro', name: 'Groceries', cadence: 'weekly', amountCents: 15_000 }]);
    await openSpending(userEvent, 'Groceries');
    await savePurchase(await fillPurchase('Market run', '12.50', 'ct_gro'));

    const row = (await screen.findByText('Market run')).closest('tr')!;
    expect(row).toHaveTextContent('Groceries'); // the name comes from the link, for a viewer allowed to see it
    const sent = server.mutations().find((r) => r.method === 'POST' && r.path === '/api/transactions')!;
    expect(sent.body).toMatchObject({ categoryTargetId: 'ct_gro' });
    expect(sent.body).not.toHaveProperty('category');
    expect(server.transactions[0]!.category).toBeNull();
  });

  it('refreshes the scope on screen when a change started in another scope finishes late', async () => {
    const server = serverWith(MINE_AND_SAMS);
    const summaryScopes: Array<string | null> = [];
    intercept(server, SUMMARY, (req, next) => (summaryScopes.push(param(req, 'scope')), next()));
    const shareGate = deferred();
    intercept(server, 'PATCH /api/category-targets/:id/sharing', async (_req, next) => (await shareGate.promise, next()));

    const mine = await openSpending(userEvent, 'Alex Groceries');
    expect(screen.getByRole('listitem', { name: 'Sam Tools' })).toBeInTheDocument();

    // Share in Household; while that request is still out, switch to Personal.
    await userEvent.click(within(mine!).getByRole('checkbox', { name: /share alex groceries/i }));
    await userEvent.click(screen.getByRole('tab', { name: 'Personal' }));
    expect(await screen.findByRole('listitem', { name: 'Alex Groceries' })).toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'Sam Tools' })).not.toBeInTheDocument();

    summaryScopes.length = 0;
    shareGate.resolve();
    await waitFor(() => expect(summaryScopes).toEqual(['personal']));
    await flush();

    // The late refresh reloaded Personal, so Personal stays loaded rather than waiting on Household.
    expect(screen.getByRole('tab', { name: 'Personal' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByText(/loading your spending totals/i)).not.toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'Alex Groceries' })).toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'Sam Tools' })).not.toBeInTheDocument();
    expect(server.targets.find((t) => t.id === 'ct_mine')!.isShared).toBe(true);
  });

  it('saves only the fields changed in the edit dialog, so it cannot undo a sharing change made elsewhere', async () => {
    const server = serverWith([{ id: 'ct_trip', name: 'Group Trip', amountCents: 10_000, isShared: true }]);
    await openSpending();
    const dialog = await editDialog('Group Trip');
    expect(within(dialog).getByRole('checkbox', { name: /share with household/i })).toBeChecked();

    // While the dialog is open, the owner makes the target private in another tab.
    server.targets[0]!.isShared = false;
    await setAmount(dialog, '250');
    await saveEdit(dialog);

    await waitFor(() => expect(screen.queryByRole('dialog', { name: /edit spending goal/i })).not.toBeInTheDocument());
    const patches = server.mutations().filter((r) => r.method === 'PATCH' && r.path === '/api/category-targets/ct_trip');
    expect(patches.map((r) => r.body)).toEqual([{ amountCents: 25_000 }]);
    expect(server.targets[0]).toMatchObject({ amountCents: 25_000, isShared: false });
  });

  it('sends nothing when the edit dialog is saved unchanged', async () => {
    const server = serverWith([{ id: 'ct_trip', name: 'Group Trip', amountCents: 10_000 }]);
    await openSpending();
    await saveEdit(await editDialog('Group Trip'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /edit spending goal/i })).not.toBeInTheDocument());
    expect(server.mutations().filter((r) => r.path.startsWith('/api/category-targets'))).toEqual([]);
  });

  it('refuses a purchase date that is not a real day', async () => {
    const server = serverWith([{ id: 'ct_gro', name: 'Groceries', cadence: 'weekly', amountCents: 15_000 }]);
    await openSpending(userEvent, 'Groceries');
    const dialog = await fillPurchase('Ghost', '10');
    const dateInput = within(dialog).getByLabelText(/^date$/i);
    // A date input normally only yields real days; set an impossible one directly, as another client might.
    dateInput.setAttribute('type', 'text');
    await userEvent.clear(dateInput);
    await userEvent.type(dateInput, '2027-02-30');
    await savePurchase(dialog);

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/valid date/i);
    expect(server.mutations().filter((r) => r.path === '/api/transactions')).toEqual([]);
  });
});
