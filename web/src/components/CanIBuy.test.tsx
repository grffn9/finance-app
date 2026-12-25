import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { canIBuy } from '../../../src/domain/spending';
import { SAM, deferred, fakeServer, type FakeRequest } from '../test/fakeServer';
import type { CategoryTarget } from '../types';

const AVAILABLE_CASH = 200000;
/** While set, can-i-buy answers wait for it, so a test can look at the screen before a reply arrives. */
let gate: Promise<void> | null = null;
/** Holds only the answers for one amount (cents). */
let hold: { amountCents: number; until: Promise<void> } | null = null;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 5, 12, 0));
  gate = null;
  hold = null;
});

function setup() {
  const server = fakeServer({
    // Like the server: the verdict comes from the target's remaining amount and the cash above the buffer.
    'GET /api/spending/can-i-buy': async (req: FakeRequest) => {
      const q = new URLSearchParams(req.url.split('?')[1] ?? '');
      await gate;
      if (hold && Number(q.get('amountCents')) === hold.amountCents) await hold.until;
      const summary = (await (await fetch('/api/spending/summary?scope=personal')).json()) as { targets: { id: string; name: string; remainingCents: number }[] };
      const target = summary.targets.find((t) => t.id === q.get('categoryId'))!;
      const amountCents = Number(q.get('amountCents'));
      return {
        ...canIBuy(amountCents, target.remainingCents, AVAILABLE_CASH),
        amountCents, categoryId: target.id, categoryName: target.name, remainingTargetCents: target.remainingCents, scope: q.get('scope'),
      };
    },
  }, { signedInAs: null });
  const target: CategoryTarget = {
    id: 'groceries', name: 'Groceries', userId: SAM.id, isShared: false, ownerDisplayName: 'Sam',
    cadence: 'weekly', amountCents: 10000, monthlyEquivalentCents: 43000,
    isArchived: false, archivedAt: null, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  };
  server.targets.push(target);
  return server;
}

async function openCheck() {
  render(<App />);
  await userEvent.type(await screen.findByLabelText('Server URL'), 'http://home.example:3000');
  await userEvent.type(screen.getByLabelText('Username'), 'sam');
  await userEvent.type(screen.getByLabelText('Password'), 'sam-password');
  await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
  expect(await screen.findByText('Remaining $100.00')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Can I buy this?' }));
}

async function ask(amount: string) {
  const field = screen.getByLabelText('Amount');
  await userEvent.clear(field);
  await userEvent.type(field, amount);
  await userEvent.click(screen.getByRole('button', { name: 'Check' }));
}

describe('Can I buy this? on the mobile home', () => {
  it('says yes when the amount fits the remaining target and the cash buffer', async () => {
    setup();
    await openCheck();
    await ask('20');
    expect(await screen.findByText(/^Yes, you can buy this/)).toBeInTheDocument();
    expect(screen.getByText('Target left after: $80.00')).toBeInTheDocument();
    expect(screen.getByText('Cash buffer after: $1,980.00')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log purchase' })).toBeInTheDocument();
  });

  it('says no when the amount is over the remaining target, and still lets the member log it', async () => {
    setup();
    await openCheck();
    await ask('150');
    expect(await screen.findByText(/^No, this is over your remaining target/)).toBeInTheDocument();
    expect(screen.getByText('Target left after: -$50.00')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log purchase' })).toBeInTheDocument();
  });

  it('logs the purchase to the category in one step and refreshes the target totals', async () => {
    const server = setup();
    await openCheck();
    await ask('20');
    await userEvent.click(await screen.findByRole('button', { name: 'Log purchase' }));
    expect(await screen.findByText('Remaining $80.00')).toBeInTheDocument();
    expect(screen.getByText('Spent $20.00')).toBeInTheDocument();
    const post = server.requests.find((r) => r.method === 'POST' && r.path === '/api/transactions')!;
    expect(post.body).toMatchObject({ amountCents: 2000, categoryTargetId: 'groceries' });
    expect(screen.getByRole('status')).toHaveTextContent(/Logged Groceries: \$20\.00 in Groceries/);
  });

  it('sends the phone\'s own day with the summary, the check and both ways of logging a purchase', async () => {
    vi.setSystemTime(new Date(2026, 11, 19, 21, 0)); // Saturday 9 pm: already Sunday on a server in UTC
    const server = setup();
    const daysAsked = (path: string) =>
      server.requests.filter((r) => r.path === path && r.authorization).map((r) => new URLSearchParams(r.url.split('?')[1]).get('asOf'));
    await openCheck();
    await ask('20');
    const checked = daysAsked('/api/spending/can-i-buy');
    expect(checked.length).toBeGreaterThan(0);
    expect(new Set(checked)).toEqual(new Set(['2026-12-19']));
    expect(daysAsked('/api/spending/summary')).toEqual(['2026-12-19']);
    await userEvent.click(await screen.findByRole('button', { name: 'Log purchase' }));
    await screen.findByText('Remaining $80.00');

    // The phone passes midnight with the app open: what is sent from here on uses the new day.
    vi.setSystemTime(new Date(2026, 11, 20, 0, 5));
    await userEvent.click(screen.getByRole('button', { name: 'Log a purchase' }));
    await userEvent.type(screen.getByLabelText('Description'), 'Milk');
    await userEvent.type(screen.getByLabelText('Amount'), '5');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    // A new week: only the purchase from after midnight counts.
    expect(await screen.findByText('Remaining $95.00')).toBeInTheDocument();
    expect(daysAsked('/api/spending/summary')).toEqual(['2026-12-19', '2026-12-19', '2026-12-20']);
    expect(server.requests.filter((r) => r.method === 'POST' && r.path === '/api/transactions').map((r) => (r.body as { date?: string }).date)).toEqual(['2026-12-19', '2026-12-20']);
  });

  it('updates target totals while the payoff refresh is pending and keeps them after it fails', async () => {
    setup();
    await openCheck();
    await ask('20');
    const logIt = await screen.findByRole('button', { name: 'Log purchase' });
    const payoff = deferred<Response>();
    const refreshPayoff = vi.fn(() => payoff.promise);
    const fetchBeforeRefresh = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
      url.includes('/api/payoff-plan') ? refreshPayoff() : fetchBeforeRefresh(url, init));

    await userEvent.click(logIt);
    expect(await screen.findByText('Remaining $80.00')).toBeInTheDocument();
    expect(screen.getByText('Spent $20.00')).toBeInTheDocument();
    expect(refreshPayoff).toHaveBeenCalledTimes(1);

    await act(async () => payoff.resolve(new Response(JSON.stringify({ error: 'Payoff plan unavailable' }), { status: 500 })));
    expect(await screen.findByText('Payoff plan unavailable')).toBeInTheDocument();
    expect(screen.getByText('Remaining $80.00')).toBeInTheDocument();
    expect(screen.getByText('Spent $20.00')).toBeInTheDocument();
  });

  it('hides the verdict and log button as soon as the amount no longer matches the answer', async () => {
    setup();
    await openCheck();
    await ask('20');
    expect(await screen.findByRole('button', { name: 'Log purchase' })).toBeInTheDocument();
    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    await userEvent.type(screen.getByLabelText('Amount'), '5');
    expect(screen.queryByRole('button', { name: 'Log purchase' })).not.toBeInTheDocument();
    expect(screen.queryByText(/^Yes, you can buy this/)).not.toBeInTheDocument();
    release();
    expect(await screen.findByText('Target left after: -$105.00')).toBeInTheDocument();
  });

  it('logs the description as it is in the form when it is edited after the check', async () => {
    const server = setup();
    await openCheck();
    await ask('20');
    await screen.findByRole('button', { name: 'Log purchase' });
    await userEvent.type(screen.getByLabelText('Description (optional)'), 'Milk');
    await userEvent.click(screen.getByRole('button', { name: 'Log purchase' }));
    await screen.findByText('Remaining $80.00');
    expect(server.requests.find((r) => r.method === 'POST' && r.path === '/api/transactions')!.body).toMatchObject({ description: 'Milk', amountCents: 2000 });
  });

  it('lets the member log as soon as the current verdict arrives, even while an older check is pending', async () => {
    const server = setup();
    await openCheck();
    let release!: () => void;
    hold = { amountCents: 2000, until: new Promise<void>((resolve) => { release = resolve; }) };
    await ask('20');
    const field = screen.getByLabelText('Amount');
    await userEvent.clear(field);
    await userEvent.type(field, '25');
    await userEvent.click(await screen.findByRole('button', { name: 'Log purchase' }));
    expect(await screen.findByText('Remaining $75.00')).toBeInTheDocument();
    expect(server.requests.find((r) => r.method === 'POST' && r.path === '/api/transactions')!.body).toMatchObject({ amountCents: 2500 });
    release();
  });

  it('keeps the log form validation error when a check from the previous panel resolves', async () => {
    const server = setup();
    await openCheck();
    const pendingCheck = deferred();
    hold = { amountCents: 2000, until: pendingCheck.promise };
    await ask('20');
    expect(server.requests.some((r) => r.path === '/api/spending/can-i-buy' && r.url.includes('amountCents=2000'))).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: 'Log a purchase' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a description.');

    await act(async () => pendingCheck.resolve());
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a description.');
    expect(server.requests.filter((r) => r.method === 'POST' && r.path === '/api/transactions')).toHaveLength(0);
  });

  it('clears the amount error once a check for the corrected amount succeeds', async () => {
    setup();
    await openCheck();
    await userEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/amount greater than \$0\.00/);
    await userEvent.type(screen.getByLabelText('Amount'), '20');
    expect(await screen.findByText(/^Yes, you can buy this/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('drops an old totals error when a later refresh succeeds', async () => {
    setup();
    await openCheck();
    const real = globalThis.fetch;
    let failNext = false;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
      failNext && url.includes('/api/spending/summary') ? ((failNext = false), Promise.resolve(new Response(JSON.stringify({ error: 'Summary down' }), { status: 500 }))) : real(url, init));
    await ask('20');
    const logIt = await screen.findByRole('button', { name: 'Log purchase' });
    failNext = true;
    await userEvent.click(logIt);
    expect(await screen.findByText('Summary down')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Can I buy this?' }));
    await ask('10');
    await userEvent.click(await screen.findByRole('button', { name: 'Log purchase' }));
    expect(await screen.findByText('Remaining $70.00')).toBeInTheDocument();
    expect(screen.queryByText('Summary down')).not.toBeInTheDocument();
  });
});

describe('the mobile home when the day changes', () => {
  const SATURDAY_NIGHT = new Date(2026, 11, 19, 23, 59, 50); // ten seconds before a new week
  const SUNDAY_MORNING = new Date(2026, 11, 20, 8, 0);
  /** Every progress request the app itself made: the day of each summary, and the number of payoff plans. */
  const loads = (server: ReturnType<typeof setup>) => {
    const own = server.requests.filter((r) => r.authorization);
    return {
      days: own.filter((r) => r.path === '/api/spending/summary').map((r) => new URLSearchParams(r.url.split('?')[1]).get('asOf')),
      payoffs: own.filter((r) => r.path === '/api/payoff-plan').length,
    };
  };
  /** The phone brings the app back to the front. */
  const comeBack = () => act(async () => void document.dispatchEvent(new Event('visibilitychange')));

  /** Saturday night with $20 of the week's $100 spent, and the check form open. */
  async function openOnSaturdayNight() {
    vi.setSystemTime(SATURDAY_NIGHT);
    const server = setup();
    await openCheck();
    await ask('20');
    await userEvent.click(await screen.findByRole('button', { name: 'Log purchase' }));
    await screen.findByText('Remaining $80.00');
    return server;
  }

  it('reloads the budget and debt progress when the app comes back on a new day', async () => {
    const server = await openOnSaturdayNight();
    const before = loads(server);
    vi.setSystemTime(SUNDAY_MORNING);
    await comeBack();
    expect(await screen.findByText('Remaining $100.00')).toBeInTheDocument();
    expect(loads(server)).toEqual({ days: [...before.days, '2026-12-20'], payoffs: before.payoffs + 1 });
  });

  it('reloads at midnight while the app stays open', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    const server = await openOnSaturdayNight();
    const before = loads(server);
    await act(() => vi.advanceTimersByTimeAsync(new Date(2026, 11, 20).getTime() - Date.now() + 1));
    expect(await screen.findByText('Remaining $100.00')).toBeInTheDocument();
    expect(loads(server)).toEqual({ days: [...before.days, '2026-12-20'], payoffs: before.payoffs + 1 });
  });

  it('does not reload when the app comes back on the same day', async () => {
    const server = setup();
    await openCheck();
    const before = loads(server);
    vi.setSystemTime(new Date(2026, 10, 5, 18, 0));
    await comeBack();
    expect(loads(server)).toEqual(before);
  });

  it('keeps a purchase being typed while the new day loads', async () => {
    await openOnSaturdayNight();
    await userEvent.click(screen.getByRole('button', { name: 'Log a purchase' }));
    await userEvent.type(screen.getByLabelText('Description'), 'Milk');
    await userEvent.type(screen.getByLabelText('Amount'), '5');
    vi.setSystemTime(SUNDAY_MORNING);
    await comeBack();
    expect(await screen.findByText('Remaining $100.00')).toBeInTheDocument();
    expect(screen.getByLabelText('Description')).toHaveValue('Milk');
    expect(screen.getByLabelText('Amount')).toHaveValue('5');
  });

  it('answers an open check again for the new day', async () => {
    await openOnSaturdayNight();
    await userEvent.click(screen.getByRole('button', { name: 'Can I buy this?' }));
    await ask('90');
    expect(await screen.findByText(/^No, this is over your remaining target/)).toBeInTheDocument();
    vi.setSystemTime(SUNDAY_MORNING);
    await comeBack();
    expect(await screen.findByText('Target left after: $10.00')).toBeInTheDocument();
  });

  it('tries again on the next return when the new day could not load', async () => {
    await openOnSaturdayNight();
    const real = globalThis.fetch;
    let offline = true;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
      offline && url.includes('/api/spending/summary') ? Promise.resolve(new Response(JSON.stringify({ error: 'Summary down' }), { status: 500 })) : real(url, init));
    vi.setSystemTime(SUNDAY_MORNING);
    await comeBack();
    expect(await screen.findByText('Summary down')).toBeInTheDocument();
    offline = false;
    await act(async () => void window.dispatchEvent(new Event('online')));
    expect(await screen.findByText('Remaining $100.00')).toBeInTheDocument();
    expect(screen.queryByText('Summary down')).not.toBeInTheDocument();
  });
});
