import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { estimateMonthlyAfterTaxCents } from '../../../src/simulation/tax';
import { formatCents } from '../format';
import { deferred, fakeServer, reply } from './fakeServer';
import { debtsResponse } from './fixtures';
import { intercept, openSpending as open, param, purchase, setMomIncome, SUMMARY, target } from './spending';

const INCOME_CENTS = 600_000;
const GROCERIES = target({ id: 'ct_gro', name: 'Groceries', cadence: 'weekly', amountCents: 15_000 });
const DINING = target({ id: 'ct_din', name: 'Dining Out', cadence: 'monthly', amountCents: 20_000 });
const TARGETS_MONTHLY_CENTS = GROCERIES.monthlyEquivalentCents + DINING.monthlyEquivalentCents;
const SATURDAY_BEFORE_MIDNIGHT = new Date(2026, 11, 19, 23, 59, 50); // ten seconds before Sunday

function startClock(at: Date) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
  vi.setSystemTime(at);
}

afterEach(() => {
  cleanup(); // unmount (clearing the page's timers) while the fake clock is still installed
  vi.useRealTimers();
  vi.restoreAllMocks();
  setVisibility('visible');
});

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' });
}
const fire = (on: EventTarget, type: string) => act(() => void on.dispatchEvent(new Event(type)));
/** Sets the page's visibility and fires `visibilitychange`. */
const show = (state: DocumentVisibilityState) => (setVisibility(state), fire(document, 'visibilitychange'));
const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
const toMidnight = () => {
  const now = new Date();
  return act(() => vi.advanceTimersByTimeAsync(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime() + 1));
};

/** A server with Alex's income, one weekly and one monthly target, and purchases either side of the boundaries. */
function setUp() {
  // No debts, so capacity is take-home minus the targets alone.
  const server = fakeServer({ 'GET /api/users/u_alex/debts': debtsResponse([]), 'GET /api/debts': debtsResponse([]) });
  setMomIncome(server, INCOME_CENTS);
  server.targets.push({ ...GROCERIES }, { ...DINING });
  server.transactions.push(
    purchase('Saturday stock-up', '2026-12-19', 16_000, GROCERIES), // week of Dec 13
    purchase('Sunday market', '2026-12-20', 2_500, GROCERIES), // week of Dec 20, logged ahead
    purchase('New Year market', '2027-01-02', 1_200, GROCERIES), // week of Dec 27
    purchase('December dinner', '2026-12-05', 9_000, DINING),
    purchase('New Year brunch', '2027-01-01', 3_000, DINING),
  );
  // Every summary the page asks for, by the day it asked for.
  const asked: Array<string | null> = [];
  intercept(server, SUMMARY, (req, next) => (asked.push(param(req, 'asOf')), next()));
  const buy = (id: string, date: string, cents: number) => server.transactions.push(purchase(id, date, cents, GROCERIES));
  return { server, asked, buy };
}

async function openSpending() {
  const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
  await open(user, 'Groceries');
  return user;
}

/** Makes later summary requests wait for `held`, or fail while `failing` is set. */
function controlSummary(server: ReturnType<typeof fakeServer>) {
  const control = { held: null as ReturnType<typeof deferred<void>> | null, failing: false };
  intercept(server, SUMMARY, async (_req, next) => {
    const out = next(); // records the day asked for
    if (control.failing) return reply(503, { error: 'Network unavailable' });
    if (control.held) await control.held.promise;
    return out;
  });
  return control;
}

const cardOf = (name: string) => screen.getByRole('listitem', { name });
/** The value shown next to `label` on a target's card. */
const stat = (name: string, label: 'Target' | 'Spent' | 'Remaining' | 'Over') =>
  within(cardOf(name)).getByText(label, { selector: 'dt' }).nextElementSibling?.textContent;
const groceriesSpent = (amount: string) => waitFor(() => expect(stat('Groceries', 'Spent')).toBe(amount));
const showsRange = (name: string, range: string) => waitFor(() => expect(cardOf(name)).toHaveTextContent(range));
const capacity = () => screen.getByText(/^remaining debt-paydown capacity$/i).nextElementSibling?.textContent;
function expectedCapacity(asOf: string) {
  const takeHome = estimateMonthlyAfterTaxCents(INCOME_CENTS, 0, new Date(`${asOf}T12:00:00Z`)).monthlyNetCents;
  return formatCents(Math.max(0, takeHome - TARGETS_MONTHLY_CENTS));
}
const totalsCard = (label: RegExp) => screen.getByText(label, { selector: '.stat-label' }).parentElement!;

describe('Spending period rollover', () => {
  it.each([
    [99, '0099-01-01', 'Dec 28 – Jan 3'],
    [0, '0000-01-01', 'Dec 26 – Jan 1'],
  ])('requests a four-digit year and labels the week for local year %i', async (year, asOf, range) => {
    const { asked } = setUp();
    const day = new Date(2000, 0, 1, 12);
    day.setFullYear(year);
    startClock(day);
    await openSpending();
    expect(asked).toEqual([asOf]);
    expect(cardOf('Groceries')).toHaveTextContent(range);
  });

  // a page left open from Saturday into Sunday moves to the new week.
  it('moves the weekly targets to the new week at local midnight on Sunday, with no user action', async () => {
    const { asked } = setUp();
    startClock(SATURDAY_BEFORE_MIDNIGHT);
    await openSpending();

    await groceriesSpent('$160.00');
    expect(stat('Groceries', 'Remaining')).toBe('$0.00');
    expect(stat('Groceries', 'Over')).toBe('$10.00');
    expect(cardOf('Groceries')).toHaveTextContent('Dec 13 – Dec 19');
    expect(within(totalsCard(/^over target$/i)).getByText('$10.00')).toBeInTheDocument();
    expect(capacity()).toBe(expectedCapacity('2026-12-19'));
    expect(new Set(asked)).toEqual(new Set(['2026-12-19']));

    // Just past midnight: well before the once-a-minute fallback, so the midnight timer did this.
    await toMidnight();
    await waitFor(() => expect(asked).toContain('2026-12-20'));
    await showsRange('Groceries', 'Dec 20 – Dec 26');
    // Last week's $160 no longer counts; Sunday's purchase, logged ahead, now does.
    expect(stat('Groceries', 'Spent')).toBe('$25.00');
    expect(stat('Groceries', 'Remaining')).toBe('$125.00');
    expect(stat('Groceries', 'Over')).toBe('$0.00');
    expect(within(totalsCard(/^over target$/i)).getByText('$0.00')).toBeInTheDocument();
    // Same month, so the monthly target carries on.
    expect(stat('Dining Out', 'Spent')).toBe('$90.00');
    expect(capacity()).toBe(expectedCapacity('2026-12-20'));
  });

  // the same at month-end, into the 1st.
  it('moves the monthly targets to the new month at local midnight on the 1st, with no user action', async () => {
    const { asked } = setUp();
    startClock(new Date(2026, 11, 31, 23, 59, 50)); // Thursday Dec 31, ten seconds before midnight
    await openSpending();

    await waitFor(() => expect(stat('Dining Out', 'Spent')).toBe('$90.00'));
    expect(stat('Dining Out', 'Remaining')).toBe('$110.00');
    expect(cardOf('Dining Out')).toHaveTextContent('Dec 1 – Dec 31');
    expect(capacity()).toBe(expectedCapacity('2026-12-31'));

    await toMidnight();
    await waitFor(() => expect(asked).toContain('2027-01-01'));
    await showsRange('Dining Out', 'Jan 1 – Jan 31');
    expect(stat('Dining Out', 'Spent')).toBe('$30.00');
    expect(stat('Dining Out', 'Remaining')).toBe('$170.00');
    expect(within(totalsCard(/^period spent$/i)).getByText(/Monthly \$30\.00/)).toBeInTheDocument();
    // The week of Dec 27 runs on; its total is unchanged by the new month.
    expect(cardOf('Groceries')).toHaveTextContent('Dec 27 – Jan 2');
    expect(stat('Groceries', 'Spent')).toBe('$0.00');
    // Capacity is recomputed for the new month (and new tax year).
    expect(capacity()).toBe(expectedCapacity('2027-01-01'));
  });

  it('keeps rolling over on later midnights while the page stays open', async () => {
    const { asked } = setUp();
    startClock(SATURDAY_BEFORE_MIDNIGHT);
    await openSpending();
    await toMidnight();
    await waitFor(() => expect(asked).toContain('2026-12-20'));

    // A full week later, the next Sunday's midnight moves it on again.
    await act(() => vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1000));
    await waitFor(() => expect(asked).toContain('2026-12-27'));
    await showsRange('Groceries', 'Dec 27 – Jan 2');
  });
});

describe('Spending catch-up on resume', () => {
  // Hidden on Saturday, visible on Sunday, then a later focus.
  // a reload on becoming visible must not stand in for the later focus reload.
  it('refetches when the page becomes visible on Sunday after being hidden on Saturday, and again on a later focus', async () => {
    const { asked, buy } = setUp();
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    startClock(new Date(2026, 11, 19, 18, 0, 0)); // Saturday evening
    await openSpending();
    await groceriesSpent('$160.00');
    expect(cardOf('Groceries')).toHaveTextContent('Dec 13 – Dec 19');
    let loads = asked.length;

    // Saturday: the window loses focus and the page is hidden. Hiding is not a return, so nothing loads.
    focus.mockReturnValue(false);
    fire(window, 'blur');
    show('hidden');
    await settle();
    expect(asked.length).toBe(loads);

    // The device sleeps until Sunday morning, so no timer runs before the page is shown again.
    vi.setSystemTime(new Date(2026, 11, 20, 9, 0, 0));
    await settle();
    expect(asked.length).toBe(loads);

    // Sunday: the page becomes visible. That refetches once, for Sunday, and the week view rolls over.
    show('visible');
    await waitFor(() => expect(asked.slice(loads)).toEqual(['2026-12-20']));
    await showsRange('Groceries', 'Dec 20 – Dec 26');
    expect(stat('Groceries', 'Spent')).toBe('$25.00');
    expect(stat('Groceries', 'Remaining')).toBe('$125.00');
    expect(stat('Groceries', 'Over')).toBe('$0.00');
    expect(stat('Dining Out', 'Spent')).toBe('$90.00');
    expect(within(totalsCard(/^period spent$/i)).getByText('Weekly $25.00 · Monthly $90.00')).toBeInTheDocument();
    expect(within(totalsCard(/^over target$/i)).getByText('$0.00')).toBeInTheDocument();
    expect(capacity()).toBe(expectedCapacity('2026-12-20'));
    loads = asked.length;

    // An hour later, with the day unchanged, a purchase is recorded elsewhere. Nothing reloads by itself.
    buy('Sunday lunch', '2026-12-20', 3_000);
    await act(() => vi.advanceTimersByTimeAsync(60 * 60 * 1000));
    expect(asked.length).toBe(loads);
    expect(stat('Groceries', 'Spent')).toBe('$25.00');

    // The window gains focus: a second refetch for the same day shows the new totals.
    focus.mockReturnValue(true);
    fire(window, 'focus');
    await groceriesSpent('$55.00');
    expect(asked.slice(loads)).toEqual(['2026-12-20']);
    expect(cardOf('Groceries')).toHaveTextContent('Dec 20 – Dec 26');
    expect(stat('Groceries', 'Remaining')).toBe('$95.00');
    expect(within(totalsCard(/^period spent$/i)).getByText('Weekly $55.00 · Monthly $90.00')).toBeInTheDocument();
    expect(capacity()).toBe(expectedCapacity('2026-12-20'));
    loads = asked.length;

    // Later on Sunday the page is hidden and shown again: the day is unchanged, and it still refetches.
    buy('Sunday snack', '2026-12-20', 500);
    show('hidden');
    await settle();
    expect(asked.length).toBe(loads);
    show('visible');
    await groceriesSpent('$60.00');
    expect(asked.slice(loads)).toEqual(['2026-12-20']);
    loads = asked.length;

    // The midnight timer was rescheduled through all of that: it fires just past Monday's midnight,
    // then reschedules itself again for Tuesday's, with no user action.
    await toMidnight();
    await waitFor(() => expect(asked.slice(loads)).toEqual(['2026-12-21']));
    await toMidnight();
    await waitFor(() => expect(asked.slice(loads)).toEqual(['2026-12-21', '2026-12-22']));
    // Same week and month, so the totals carry on.
    await showsRange('Groceries', 'Dec 20 – Dec 26');
    expect(stat('Groceries', 'Spent')).toBe('$60.00');
  });

  it('removes its resume listeners and midnight timer when the page unmounts', async () => {
    const { server } = setUp();
    startClock(SATURDAY_BEFORE_MIDNIGHT);
    await openSpending();
    await groceriesSpent('$160.00');

    cleanup();
    const requests = server.requests.length;
    fire(document, 'visibilitychange');
    fire(window, 'focus');
    fire(document, 'resume');
    await toMidnight();
    await act(() => vi.advanceTimersByTimeAsync(2 * 60_000));
    expect(server.requests.length).toBe(requests);
  });

  it.each(['hidden', 'unfocused'])('refreshes after a successful rollover while %s', async (mode) => {
    const { asked, buy } = setUp();
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    startClock(SATURDAY_BEFORE_MIDNIGHT);
    await openSpending();

    if (mode === 'hidden') show('hidden');
    else {
      focus.mockReturnValue(false);
      fire(window, 'blur');
    }
    await toMidnight();
    await groceriesSpent('$25.00');
    const loads = asked.length;
    fire(window, 'online');
    buy('Sunday lunch', '2026-12-20', 3_000);

    setVisibility('visible');
    focus.mockReturnValue(true);
    if (mode === 'hidden') fire(document, 'visibilitychange');
    fire(window, 'focus');

    await groceriesSpent('$55.00');
    expect(stat('Groceries', 'Remaining')).toBe('$95.00');
    // One reload per return event (visible, then focus), all for the new day; `online` adds none.
    expect(asked.slice(loads)).toEqual(mode === 'hidden' ? ['2026-12-20', '2026-12-20'] : ['2026-12-20']);
  });

  it.each([
    ['the laptop sleeps past midnight', 'sleep'],
    ['the midnight timer runs while away', 'timer'],
  ])('shows a purchase recorded between becoming visible and gaining focus once the window is focused (%s)', async (_how, how) => {
    const { asked, buy } = setUp();
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    startClock(SATURDAY_BEFORE_MIDNIGHT);
    await openSpending();
    await groceriesSpent('$160.00');

    // Saturday: the window is hidden and unfocused.
    focus.mockReturnValue(false);
    fire(window, 'blur');
    show('hidden');
    if (how === 'sleep') {
      vi.setSystemTime(new Date(2026, 11, 20, 8, 0, 0)); // Sunday morning; no timer ran
      await settle();
      expect(new Set(asked)).toEqual(new Set(['2026-12-19']));
    } else {
      await toMidnight();
      await groceriesSpent('$25.00');
    }

    // Sunday: the window becomes visible but stays unfocused, and Sunday's week loads.
    show('visible');
    await showsRange('Groceries', 'Dec 20 – Dec 26');
    await groceriesSpent('$25.00');
    const loads = asked.length;

    // A purchase is recorded elsewhere (another device or household member) before focus returns.
    buy('Sunday lunch', '2026-12-20', 3_000);
    await settle();
    expect(stat('Groceries', 'Spent')).toBe('$25.00');

    // Later the window gains focus: the summary reloads even though the day is unchanged.
    focus.mockReturnValue(true);
    fire(window, 'focus');
    await groceriesSpent('$55.00');
    expect(stat('Groceries', 'Remaining')).toBe('$95.00');
    expect(asked.slice(loads)).toEqual(['2026-12-20']);
  });

  it('reloads the current week and month when the page becomes visible again after sleeping past both boundaries', async () => {
    const { asked } = setUp();
    startClock(new Date(2026, 11, 19, 21, 0, 0)); // Saturday evening
    await openSpending();
    await groceriesSpent('$160.00');

    // The tab is hidden and the laptop sleeps until Monday Jan 4: the clock jumps, but no timer runs.
    show('hidden');
    vi.setSystemTime(new Date(2027, 0, 4, 8, 0, 0));
    await settle();
    expect(new Set(asked)).toEqual(new Set(['2026-12-19']));

    show('visible');
    await waitFor(() => expect(asked).toContain('2027-01-04'));
    // The stale week and month are never shown again: the new ones replace them.
    await showsRange('Groceries', 'Jan 3 – Jan 9');
    expect(stat('Groceries', 'Spent')).toBe('$0.00');
    expect(stat('Groceries', 'Remaining')).toBe('$150.00');
    expect(stat('Groceries', 'Over')).toBe('$0.00');
    expect(cardOf('Dining Out')).toHaveTextContent('Jan 1 – Jan 31');
    expect(stat('Dining Out', 'Spent')).toBe('$30.00');
    expect(capacity()).toBe(expectedCapacity('2027-01-04'));
  });

  it('reloads on an app resume event (Capacitor / frozen tab) after crossing a month boundary', async () => {
    const { asked } = setUp();
    startClock(new Date(2026, 11, 31, 10, 0, 0)); // Thursday Dec 31
    await openSpending();
    await waitFor(() => expect(stat('Dining Out', 'Spent')).toBe('$90.00'));

    vi.setSystemTime(new Date(2027, 0, 2, 9, 0, 0)); // Saturday Jan 2, same week, new month
    fire(document, 'resume');
    await waitFor(() => expect(asked).toContain('2027-01-02'));
    await showsRange('Dining Out', 'Jan 1 – Jan 31');
    expect(stat('Dining Out', 'Spent')).toBe('$30.00');
    // Same week (Dec 27 – Jan 2), and Saturday's purchase is now in the past, so it counts.
    expect(stat('Groceries', 'Spent')).toBe('$12.00');
  });

  it('reloads on every return to the page when the day has not changed, but not on other wake-ups', async () => {
    const { asked, buy } = setUp();
    startClock(new Date(2026, 11, 19, 12, 0, 0));
    await openSpending();
    await groceriesSpent('$160.00');
    let loads = asked.length;

    // Later the same day: resume, pageshow and online alone don't reload a loaded summary.
    vi.setSystemTime(new Date(2026, 11, 19, 18, 0, 0));
    fire(document, 'resume');
    fire(window, 'pageshow');
    fire(window, 'online');
    await settle();
    expect(asked.length).toBe(loads);

    // Becoming visible reloads with the recomputed (same) day and picks up new purchases.
    buy('Saturday snack', '2026-12-19', 500);
    fire(document, 'visibilitychange');
    await groceriesSpent('$165.00');
    expect(asked.slice(loads)).toEqual(['2026-12-19']);
    loads = asked.length;

    // So does each focus event, even right after a visibility reload.
    buy('Saturday coffee', '2026-12-19', 400);
    fire(window, 'focus');
    await groceriesSpent('$169.00');
    expect(asked.slice(loads)).toEqual(['2026-12-19']);

    // A hidden visibility change does not reload.
    loads = asked.length;
    show('hidden');
    await settle();
    expect(asked.length).toBe(loads);
  });

  it('re-arms midnight for the selected scope after resuming later on the same day', async () => {
    const { server, asked } = setUp();
    startClock(new Date(2026, 11, 19, 12, 0, 0));
    const user = await openSpending();
    await user.click(screen.getByRole('tab', { name: 'Personal' }));
    await screen.findByRole('listitem', { name: 'Groceries' });

    vi.setSystemTime(SATURDAY_BEFORE_MIDNIGHT);
    fire(document, 'resume');
    await toMidnight();
    await waitFor(() => expect(asked).toContain('2026-12-20'));
    const rollover = server.requests.find((req) => req.url.includes('asOf=2026-12-20'))!;
    expect(param(rollover, 'scope')).toBe('personal');
    expect(stat('Groceries', 'Spent')).toBe('$25.00');
  });

  it('catches up within a minute when the page stayed visible but its midnight timer was held back by sleep', async () => {
    const { asked } = setUp();
    startClock(new Date(2026, 11, 19, 21, 0, 0));
    await openSpending();
    await groceriesSpent('$160.00');

    // Sleep with the page visible: no visibility event, and the clock jumps past Sunday midnight.
    vi.setSystemTime(new Date(2026, 11, 20, 7, 0, 0));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await waitFor(() => expect(asked).toContain('2026-12-20'));
    await showsRange('Groceries', 'Dec 20 – Dec 26');
    expect(stat('Groceries', 'Spent')).toBe('$25.00');
  });
});

describe('Spending never shows another day, and recovers from a failed rollover', () => {
  it('shows nothing from the loaded day while the recomputed day loads, even when the clock moves back', async () => {
    const { server, asked } = setUp();
    startClock(new Date(2026, 11, 20, 10, 0, 0)); // Sunday
    await openSpending();
    await showsRange('Groceries', 'Dec 20 – Dec 26');
    expect(stat('Groceries', 'Spent')).toBe('$25.00');

    // A time-zone or clock change puts the device back on Saturday; Saturday's summary is slow.
    const held = deferred();
    controlSummary(server).held = held;
    vi.setSystemTime(new Date(2026, 11, 19, 22, 0, 0));
    fire(document, 'visibilitychange');

    await waitFor(() => expect(asked).toContain('2026-12-19'));
    // Sunday's week, totals and capacity are gone while Saturday's are pending.
    expect(screen.getByText(/loading your spending totals/i)).toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'Groceries' })).not.toBeInTheDocument();
    expect(screen.queryByText(/^remaining debt-paydown capacity$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Dec 20 – Dec 26/)).not.toBeInTheDocument();

    await act(async () => held.resolve());
    await showsRange('Groceries', 'Dec 13 – Dec 19');
    expect(stat('Groceries', 'Spent')).toBe('$160.00');
    expect(capacity()).toBe(expectedCapacity('2026-12-19'));
  });

  it.each([
    ['the page becomes visible', () => fire(document, 'visibilitychange')],
    ['the device comes back online', () => fire(window, 'online')],
  ])('retries a midnight reload that failed while hidden and offline when %s', async (_when, wake) => {
    const { server, asked } = setUp();
    startClock(SATURDAY_BEFORE_MIDNIGHT);
    await openSpending();
    await groceriesSpent('$160.00');

    // Hidden and offline at midnight: the new week's load fails.
    const control = controlSummary(server);
    control.failing = true;
    show('hidden');
    await toMidnight();
    await waitFor(() => expect(asked).toContain('2026-12-20'));
    expect(await screen.findByText(/couldn't load your spending totals/i)).toBeInTheDocument();
    expect(screen.queryByRole('listitem', { name: 'Groceries' })).not.toBeInTheDocument();
    const attempts = asked.filter((d) => d === '2026-12-20').length;

    // Back on the same (new) day: the page retries on its own, with no click on Retry.
    control.failing = false;
    setVisibility('visible');
    wake();
    await waitFor(() => expect(asked.filter((d) => d === '2026-12-20').length).toBeGreaterThan(attempts));
    await showsRange('Groceries', 'Dec 20 – Dec 26');
    expect(stat('Groceries', 'Spent')).toBe('$25.00');
    expect(screen.queryByText(/couldn't load your spending totals/i)).not.toBeInTheDocument();
  });

  it('keeps the target chosen in an open purchase dialog while the new period loads at midnight', async () => {
    const { server, asked } = setUp();
    startClock(new Date(2026, 11, 19, 23, 59, 30)); // Saturday, half a minute before midnight
    const user = await openSpending();

    await user.click(screen.getAllByRole('button', { name: /log purchase/i })[0]!);
    const dialog = screen.getByRole('dialog', { name: /record purchase/i });
    await user.type(within(dialog).getByLabelText(/description/i), 'Midnight snack');
    await user.type(within(dialog).getByLabelText(/amount/i), '12');
    await user.selectOptions(within(dialog).getByLabelText(/category/i), 'Groceries');

    // Midnight: the new week's summary is slow to arrive.
    const held = deferred();
    controlSummary(server).held = held;
    await toMidnight();
    await waitFor(() => expect(asked).toContain('2026-12-20'));
    expect(screen.queryByRole('listitem', { name: 'Groceries' })).not.toBeInTheDocument();

    // The choice survives the reload and is what gets saved.
    expect(within(dialog).getByLabelText(/category/i)).toHaveValue(GROCERIES.id);
    await user.click(within(dialog).getByRole('button', { name: /save purchase/i }));
    const posted = () => server.mutations().find((r) => r.method === 'POST' && r.path === '/api/transactions');
    await waitFor(() => expect(posted()).toBeDefined());
    expect(posted()!.body).toMatchObject({ description: 'Midnight snack', amountCents: 1_200, categoryTargetId: GROCERIES.id });

    await act(async () => held.resolve());
    await showsRange('Groceries', 'Dec 20 – Dec 26');
  });
});
