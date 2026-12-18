import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { monthlyEquivalentCents } from '../../../src/domain/spending';
import { App } from '../App';
import type { CategoryTarget, Transaction } from '../types';
import { SAM, type FakeRequest, type fakeServer, ALEX } from './fakeServer';

type Server = ReturnType<typeof fakeServer>;
type User = Pick<typeof userEvent, 'click' | 'type' | 'clear' | 'selectOptions'>;
export const SUMMARY = 'GET /api/spending/summary';

/**
 * A user that types without pausing between keys. The default pauses on a real `setTimeout(0)` after
 * every key, which on Windows waits for the ~15 ms timer tick; tests that type a few hundred keys
 * would spend seconds just waiting.
 */
export const fastUser = () => userEvent.setup({ delay: null });

/** Alex's finished profile: a monthly gross income in Texas (no state income tax). */
export function setMomIncome(server: Server, incomeCents = 600_000) {
  server.profiles.set(ALEX.id, {
    profile: {
      userId: ALEX.id, incomeCents, payFrequency: 'MONTHLY', bonusCents: null, bonusMonths: [], taxState: 'TX', taxRateOverrideBps: null,
      builtinStateTaxBps: 0, effectiveStateTaxBps: 0, setupStep: 4, setupCompletedAt: '2026-01-01T00:00:00.000Z',
    },
    accounts: [],
  });
}

/** A target (Alex's, monthly, $500, private unless overridden). */
export function target(t: Partial<CategoryTarget> & Pick<CategoryTarget, 'id' | 'name'>): CategoryTarget {
  const { userId = ALEX.id, cadence = 'monthly', amountCents = 50_000 } = t;
  return {
    userId, ownerDisplayName: userId === SAM.id ? 'Sam' : 'Alex', cadence, amountCents, monthlyEquivalentCents: monthlyEquivalentCents(cadence, amountCents),
    isArchived: false, archivedAt: null, isShared: false, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', ...t,
  };
}

/** Alex's manual purchase, logged against `t`, described by its id. */
export function purchase(id: string, date: string, amountCents: number, t: CategoryTarget): Transaction {
  return {
    id, userId: ALEX.id, accountId: null, accountName: null, amountCents, currency: 'USD', date, description: id, merchantName: null, category: null,
    categoryTargetId: t.id, categoryTargetName: t.name, splits: [], categorySource: 'user', spendingExclusion: null,
    linkedDebtAccountId: null, linkedDebtName: null, debtLinkSource: null, recurringSeriesId: null, recurringCadence: null, pending: false, isShared: false, accountShared: false, isManual: true,
  };
}

/** Wraps a fake route: `handler` gets each request and `next()`, which runs the route as it was. */
export function intercept(server: Server, route: string, handler: (req: FakeRequest, next: () => Promise<unknown>) => unknown) {
  const real = server.routes[route] as (req: FakeRequest) => unknown;
  server.routes[route] = (req: FakeRequest) => handler(req, async () => real(req));
}

export const param = (req: FakeRequest, name: string) => new URLSearchParams(req.url.split('?')[1]).get(name);

/** Renders the app, opens Spending and waits for the card named `waitFor`. */
export async function openSpending(user: User = fastUser(), waitFor?: string) {
  render(<App />);
  await user.click(await screen.findByRole('tab', { name: 'Spending' }));
  return waitFor ? screen.findByRole('listitem', { name: waitFor }) : undefined;
}

/** Fills and saves the Add target dialog. */
export async function addTarget(name: string, amount: string, cadence?: 'weekly' | 'monthly', user: User = fastUser()) {
  await user.click(screen.getByRole('button', { name: /add target/i }));
  const dialog = screen.getByRole('dialog', { name: /new spending goal/i });
  await user.type(within(dialog).getByLabelText(/category/i), name);
  await user.type(within(dialog).getByLabelText(/target amount/i), amount);
  if (cadence) await user.selectOptions(within(dialog).getByLabelText(/cadence/i), cadence);
  await user.click(within(dialog).getByRole('button', { name: /save target/i }));
}

/** Opens Log purchase and fills it in; returns the dialog (not yet saved). */
export async function fillPurchase(description: string, amount: string, category?: string, user: User = fastUser()) {
  await user.click(screen.getAllByRole('button', { name: /log purchase/i })[0]!);
  const dialog = screen.getByRole('dialog', { name: /record purchase/i });
  await user.type(within(dialog).getByLabelText(/description/i), description);
  await user.type(within(dialog).getByLabelText(/amount/i), amount);
  if (category) await user.selectOptions(within(dialog).getByLabelText(/category/i), category);
  return dialog;
}

export const savePurchase = (dialog: HTMLElement, user: User = fastUser()) => user.click(within(dialog).getByRole('button', { name: /save purchase/i }));
