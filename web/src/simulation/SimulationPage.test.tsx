import { act, render, screen, waitFor, within } from '@testing-library/react';
import baseUserEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { CREDIT_RULES } from '../../../src/simulation/credit';
import { App } from '../App';
import { fakeServer, reply } from '../test/fakeServer';
import { renderApp } from '../test/renderApp';
import { blankForm, card, derivedHousehold, runView, simulationView } from '../test/simulationFixtures';
import type { SimulationForm, SimulationResults } from './types';

// No per-keystroke timer wait: the form has hundreds of keystrokes to type across these tests.
const userEvent = baseUserEvent.setup({ delay: null });

const accepted = { runId: 'run_1', status: 'running' };

async function openSimulation(routes = {}, { openEditMenu = true } = {}) {
  const server = await renderApp({ 'GET /api/simulation': simulationView(), ...routes });
  await userEvent.click(screen.getByRole('tab', { name: 'Simulation' }));
  if (openEditMenu) {
    await userEvent.click(await screen.findByRole('button', { name: /edit all inputs/i }));
  }
  await screen.findByRole('heading', { name: 'Income' });
  return server;
}

const group = (name: string | RegExp) => within(screen.getByRole('group', { name }));
const sentForm = (server: Awaited<ReturnType<typeof openSimulation>>, path: string) =>
  server.requests.find((r) => r.path === path)?.body as unknown as SimulationForm | undefined;

async function fillRequired() {
  for (const person of ['Alex', 'Sam']) {
    await userEvent.type(group(person).getByLabelText(/gross salary/i), '90,000');
    await userEvent.type(group(person).getByLabelText(/^age$/i), '52');
    await userEvent.type(group(person).getByLabelText(/retirement age/i), '65');
  }
  await userEvent.selectOptions(screen.getByLabelText(/filing status/i), 'Married filing jointly');
  await userEvent.type(screen.getByLabelText(/^state$/i), 'oh');
}

describe('Simulation tab', () => {
  it('shows the progression screen by default with a progress bar and step 1', async () => {
    await openSimulation({}, { openEditMenu: false });
    expect(screen.getByRole('progressbar', { name: /progress/i })).toBeInTheDocument();
    expect(screen.getByText(/step 1 of/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /edit all inputs/i })).toBeInTheDocument();
  });

  it('opens the edit menu overlay on top of the screen and closes back to progression', async () => {
    await openSimulation({}, { openEditMenu: false });
    await userEvent.click(screen.getByRole('button', { name: /edit all inputs/i }));
    const dialog = screen.getByRole('dialog', { name: /edit simulation inputs/i });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole('heading', { name: 'Edit all simulation inputs' })).toBeInTheDocument();
    for (const name of ['Income', 'Spending', 'Debts', 'Savings and retirement', 'Taxes', 'Credit', 'Market and simulation', 'Strategies']) {
      expect(within(dialog).getByRole('heading', { name })).toBeInTheDocument();
    }
    // Close button returns to progression screen
    await userEvent.click(within(dialog).getByRole('button', { name: /close edit menu/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: /progress/i })).toBeInTheDocument();
  });

  it('opens from the header and stays open on the next visit', async () => {
    await openSimulation();
    expect(screen.getByRole('tab', { name: 'Simulation' })).toHaveAttribute('aria-selected', 'true');
    for (const name of ['Income', 'Spending', 'Debts', 'Savings and retirement', 'Taxes', 'Credit', 'Market and simulation', 'Strategies']) {
      expect(screen.getByRole('heading', { name })).toBeInTheDocument();
    }
    // The simulation covers the whole household, so there is no per-person picker.
    expect(screen.queryByLabelText(/viewing/i)).not.toBeInTheDocument();
    expect(localStorage.getItem('financeApp.tab')).toBe('simulation');
  });

  it('shows what bank data already says next to each field, and what is still required', async () => {
    await openSimulation();
    const venture = group(/Venture ••9999/);
    expect(venture.getByLabelText(/^apr/i)).toHaveAttribute('placeholder', 'Bank: 24.99%');
    expect(venture.getByLabelText(/minimum payment/i)).toHaveAttribute('placeholder', 'Bank: $40.00');
    expect(group(/Direct Loan/).getByLabelText(/pslf/i)).toHaveAttribute('placeholder', 'Bank: 60');
    expect(screen.getByLabelText(/essential spending/i)).toHaveAttribute('placeholder', 'Detected: $3,000.00');
    expect(screen.getByLabelText(/cash on hand/i)).toHaveAttribute('placeholder', 'Bank: $20,000.00');
    expect(screen.getByLabelText(/number of runs/i)).toHaveAttribute('placeholder', 'Default: 1000');
    expect(group('Alex').getByLabelText(/gross salary/i)).toHaveAttribute('placeholder', 'Required');

    const paychecks = screen.getByRole('table', { name: /detected paychecks/i });
    expect(within(paychecks).getByText('ACME PAYROLL')).toBeInTheDocument();
    expect(within(paychecks).getByText('$4,550.00')).toBeInTheDocument();
    expect(screen.getByText('December: +$900.00')).toBeInTheDocument();

    const missing = screen.getByRole('region', { name: /still needed/i });
    expect(within(missing).getByText('Alex: gross salary')).toBeInTheDocument();
  });

  it('sends typed answers in stored units, leaves blanks for the server to fill, and confirms the run', async () => {
    const server = await openSimulation({ 'POST /api/simulation/runs': reply(202, accepted) });
    await fillRequired();
    await userEvent.type(group(/Venture ••9999/).getByLabelText(/^apr/i), '19.99');
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));

    expect(await screen.findByRole('status')).toHaveTextContent(/simulation started/i);
    const form = sentForm(server, '/api/simulation/runs')!;
    expect(form.earners[0]).toMatchObject({ userId: 'u_alex', grossSalaryCents: 9_000_000, age: 52, retirementAge: 65 });
    expect(form.debts[0]).toMatchObject({ accountId: 'acc_venture', aprBps: 1999, minimumPaymentCents: null });
    expect(form.taxes).toMatchObject({ filingStatus: 'married_joint', state: 'OH' });
    expect(form.spending.essentialMonthlyCents).toBeNull();
  });

  it('lists the answers the server says are missing', async () => {
    await openSimulation({
      'POST /api/simulation/runs': reply(422, { error: 'Some required answers are missing.', missing: [{ path: 'earners.u_sam.age', label: 'Sam: age' }] }),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    const missing = await screen.findByRole('region', { name: /still needed/i });
    expect(await within(missing).findByText('Sam: age')).toBeInTheDocument();
    expect(within(missing).queryByText('Alex: gross salary')).not.toBeInTheDocument();
  });

  it('lists on the Review step what a refused run says is missing, in place of "Simulation Ready"', async () => {
    await openSimulation(
      {
        'GET /api/simulation': simulationView({ missing: [] }),
        'POST /api/simulation/runs': reply(422, { error: 'Some required answers are missing.', missing: [{ path: 'taxes.state', label: 'State' }] }),
      },
      { openEditMenu: false },
    );
    await userEvent.click(screen.getByRole('button', { name: 'Go to Review & Simulate' }));
    const review = within(screen.getByRole('region', { name: 'Review & Simulate' }));
    expect(review.getByRole('heading', { name: 'Simulation Ready' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    expect(await review.findByText('State')).toBeInTheDocument();
    expect(review.queryByText('Simulation Ready')).not.toBeInTheDocument();
  });

  it('says "Simulation Ready" on the Review step once a saved draft has nothing missing', async () => {
    let missing = [{ path: 'taxes.state', label: 'State' }];
    await openSimulation(
      {
        'GET /api/simulation': () => simulationView({ missing }),
        'PUT /api/simulation/form': (req: { body: unknown }) => ({ form: req.body }),
      },
      { openEditMenu: false },
    );
    await userEvent.click(screen.getByRole('button', { name: 'Go to Review & Simulate' }));
    const review = within(screen.getByRole('region', { name: 'Review & Simulate' }));
    expect(review.getByText('State')).toBeInTheDocument();
    expect(review.queryByText('Simulation Ready')).not.toBeInTheDocument();

    missing = [];
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await review.findByRole('heading', { name: 'Simulation Ready' })).toBeInTheDocument();
    expect(review.queryByText('State')).not.toBeInTheDocument();
  });

  it('lists the missing answers once on every step, inside the card on the Review step', async () => {
    await openSimulation({}, { openEditMenu: false });
    const steps = within(screen.getByRole('navigation', { name: 'Question steps' })).getAllByRole('button');
    for (const step of steps) {
      await userEvent.click(step);
      expect(step).toHaveAttribute('aria-current', 'step');
      // getByRole fails when there are two.
      const missing = screen.getByRole('region', { name: 'Still needed' });
      expect(within(missing).getByText('Alex: gross salary')).toBeInTheDocument();
    }
    const review = screen.getByRole('region', { name: 'Review & Simulate' });
    expect(within(review).getByRole('region', { name: 'Still needed' })).toBeInTheDocument();
  });

  it('does not send anything while a field is invalid', async () => {
    const server = await openSimulation();
    await userEvent.type(group('Alex').getByLabelText(/^age$/i), 'fifty');
    expect(group('Alex').getByText('Enter a whole number.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/fix the highlighted fields/i);
    expect(server.mutations()).toEqual([]);
  });

  it.each(['Next', 'Back', 'Go to Review & Simulate', 'Edit all inputs'])('stays on a step with an invalid answer when "%s" is clicked', async (button) => {
    const server = await openSimulation({ 'POST /api/simulation/runs': reply(202, accepted) }, { openEditMenu: false });
    await userEvent.click(screen.getByRole('button', { name: 'Go to Taxes' }));
    const field = screen.getByLabelText(/state income tax/i);
    await userEvent.type(field, '250');
    await userEvent.click(screen.getByRole('button', { name: button }));

    // The same field, so what was typed is still there to correct.
    expect(screen.getByLabelText(/state income tax/i)).toBe(field);
    expect(field).toHaveValue('250');
    expect(field).toHaveFocus();
    expect(screen.getByText('Must be between 0% and 100%.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/fix the highlighted fields/i);

    await userEvent.clear(field);
    await userEvent.type(field, '7.15');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: button }));
    expect(field).not.toBeInTheDocument();
    if (button !== 'Go to Review & Simulate') return;
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    await screen.findByText(/simulation started/i);
    expect(sentForm(server, '/api/simulation/runs')!.taxes.stateTaxBps).toBe(715);
  });

  it('stays on a step with a blank required list cell, and points at it', async () => {
    await openSimulation({}, { openEditMenu: false });
    await userEvent.click(screen.getByRole('button', { name: 'Go to Spending' }));
    const list = group(/large expenses/i);
    await userEvent.click(list.getByRole('button', { name: 'Add' }));
    expect(list.queryByText('Required.')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(list.getAllByText('Required.').length).toBeGreaterThan(0);
    expect(document.activeElement).toHaveAttribute('aria-invalid', 'true');
  });

  it.each([
    ['Close edit menu', () => userEvent.click(screen.getByRole('button', { name: 'Close edit menu' }))],
    ['Close', () => userEvent.click(screen.getByRole('button', { name: 'Close' }))],
    ['Escape', () => userEvent.keyboard('{Escape}')],
  ])('keeps the edit menu open on an invalid answer (%s)', async (_way, close) => {
    await openSimulation();
    const age = group('Alex').getByLabelText(/^age$/i);
    await userEvent.type(age, '520');
    await close();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(age).toHaveValue('520');
    expect(age).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent(/fix the highlighted fields/i);

    await userEvent.clear(age);
    await userEvent.type(age, '52');
    await close();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(group('Alex').getByLabelText(/^age$/i)).toHaveValue('52');
  });

  it('prefills saved answers and saves a draft', async () => {
    const form = blankForm();
    form.earners[0]!.age = 52;
    form.debts[0]!.promoAprBps = 0;
    const server = await openSimulation({
      'GET /api/simulation': simulationView({ form, saved: true }),
      'PUT /api/simulation/form': (req: { body: unknown }) => ({ form: req.body }),
    });
    expect(group('Alex').getByLabelText(/^age$/i)).toHaveValue('52');
    expect(group(/Venture ••9999/).getByLabelText(/promo apr/i)).toHaveValue('0');

    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/draft saved/i);
    expect(sentForm(server, '/api/simulation/form')!.earners[0]!.age).toBe(52);
  });

  it('shows saved answers after leaving the page and coming back', async () => {
    let form = blankForm();
    await openSimulation({
      'GET /api/simulation': () => simulationView({ form }),
      'PUT /api/simulation/form': (req: { body: unknown }) => ({ form: (form = req.body as SimulationForm) }),
    }, { openEditMenu: false });
    await userEvent.type(group('Alex').getByLabelText(/gross salary/i), '90000');
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText('Draft saved.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Accounts' }));
    await userEvent.click(screen.getByRole('tab', { name: 'Simulation' }));
    await waitFor(() => expect(group('Alex').getByLabelText(/gross salary/i)).toHaveValue('90000'));
  });

  it('keeps answers saved elsewhere when someone types before the refresh answers', async () => {
    let form = blankForm();
    let gate = Promise.resolve();
    const server = await renderApp({
      'GET /api/simulation': async () => {
        await gate;
        return simulationView({ form });
      },
      'PUT /api/simulation/form': (req: { body: unknown }) => ({ form: req.body }),
    });
    await waitFor(() => expect(server.requests.some((r) => r.path === '/api/simulation')).toBe(true));
    await act(async () => {}); // the dashboard has the blank form ready for the page

    // Saved from another device after the dashboard loaded; the page's own refresh is slow.
    form = blankForm();
    form.earners[0]!.grossSalaryCents = 9_000_000;
    let release = () => {};
    gate = new Promise((resolve) => (release = resolve));
    await userEvent.click(screen.getByRole('tab', { name: 'Simulation' }));
    const age = () => group('Alex').getByLabelText(/^age$/i);
    await userEvent.type(age(), '52');
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(server.mutations()).toEqual([]);

    release();
    await waitFor(() => expect(group('Alex').getByLabelText(/gross salary/i)).toHaveValue('90000'));
    await userEvent.clear(age());
    await userEvent.type(age(), '52');
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText('Draft saved.')).toBeInTheDocument();
    expect(sentForm(server, '/api/simulation/form')!.earners[0]).toMatchObject({ grossSalaryCents: 9_000_000, age: 52 });
  });

  it('adds rows to lists such as planned large expenses', async () => {
    const server = await openSimulation({ 'POST /api/simulation/runs': reply(202, accepted) });
    const planned = group(/planned large expenses/i);
    await userEvent.click(planned.getByRole('button', { name: /add/i }));
    await userEvent.type(planned.getByLabelText('What 1'), 'New roof');
    await userEvent.type(planned.getByLabelText('Amount ($) 1'), '15000');
    await userEvent.type(planned.getByLabelText('Month 1'), '2027-05');
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    await screen.findByRole('status');
    expect(sentForm(server, '/api/simulation/runs')!.spending.plannedExpenses).toEqual([{ label: 'New roof', amountCents: 1_500_000, month: '2027-05' }]);
  });

  it('labels loan-rate score bands with the ranges the engine prices them at', async () => {
    await openSimulation();
    const rates = group(/loan rates by credit score/i);
    await userEvent.click(rates.getByRole('button', { name: /add/i }));
    const options = within(rates.getByLabelText('Score band 1')).getAllByRole('option').slice(1).map((o) => o.textContent);
    const [{ min: excellent }, { min: good }, { min: fair }] = CREDIT_RULES.bands;
    expect(options).toEqual([`Excellent (${excellent}+)`, `Good (${good}–${excellent - 1})`, `Fair (${fair}–${good - 1})`, `Poor (below ${fair})`]);
  });

  it('starts from the detected values when customizing a list, and can go back to them', async () => {
    const server = await openSimulation({ 'POST /api/simulation/runs': reply(202, accepted) });
    const seasonal = group(/seasonal bills/i);
    await userEvent.click(seasonal.getByRole('button', { name: /customize/i }));
    expect(seasonal.getByLabelText('Extra amount ($) 1')).toHaveValue('900');
    await userEvent.clear(seasonal.getByLabelText('Extra amount ($) 1'));
    await userEvent.type(seasonal.getByLabelText('Extra amount ($) 1'), '1200');
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    await screen.findByRole('status');
    expect(sentForm(server, '/api/simulation/runs')!.spending.seasonalBills).toEqual([{ month: 12, amountCents: 120_000 }]);

    await userEvent.click(seasonal.getByRole('button', { name: /use detected/i }));
    expect(seasonal.getByText('December: +$900.00')).toBeInTheDocument();
  });

  it('records a job end date, a second workplace plan and recurring payments', async () => {
    const server = await openSimulation({ 'POST /api/simulation/runs': reply(202, accepted) });

    await userEvent.type(group('Sam').getByLabelText(/job ends after/i), '2028-05');
    await userEvent.type(group('Sam').getByLabelText(/chance it.s extended/i), '30');

    const plans = within(group('Alex').getByRole('group', { name: /other workplace plans/i }));
    await userEvent.click(plans.getByRole('button', { name: /add/i }));
    await userEvent.type(plans.getByLabelText('Plan 1'), '457(b)');
    await userEvent.selectOptions(plans.getByLabelText('Contribution limit 1'), 'Its own (457(b))');
    await userEvent.type(plans.getByLabelText('Your contribution (%) 1'), '5');

    const recurring = group(/recurring payments/i);
    await userEvent.click(recurring.getByRole('button', { name: /add/i }));
    await userEvent.type(recurring.getByLabelText('What 1'), "College tuition");
    await userEvent.type(recurring.getByLabelText('Per month ($) 1'), '900');
    await userEvent.type(recurring.getByLabelText('First month 1'), '2028-02');
    await userEvent.selectOptions(recurring.getByLabelText('Kind 1'), 'Essential');
    await userEvent.click(recurring.getByRole('button', { name: /add a row/i }));
    await userEvent.type(recurring.getByLabelText('What 2'), "Orthodontics payment plan");
    await userEvent.type(recurring.getByLabelText('Per month ($) 2'), '250');
    await userEvent.type(recurring.getByLabelText('First month 2'), '2026-11');
    await userEvent.type(recurring.getByLabelText('Last month 2'), '2034-06');
    await userEvent.selectOptions(recurring.getByLabelText('Kind 2'), 'Essential');

    await fillRequired();
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    await screen.findByRole('status');
    const form = sentForm(server, '/api/simulation/runs')!;
    expect(form.earners[1]).toMatchObject({ userId: 'u_sam', jobEndMonth: '2028-05', jobExtensionChanceBps: 3000 });
    expect(form.earners[0]!.additionalPlans).toEqual([{ label: '457(b)', kind: '457b', contributionBps: 500 }]);
    expect(form.spending.recurringExpenses).toEqual([
      { label: "College tuition", monthlyCents: 90_000, startMonth: '2028-02', kind: 'essential' },
      { label: "Orthodontics payment plan", monthlyCents: 25_000, startMonth: '2026-11', endMonth: '2034-06', kind: 'essential' },
    ]);
  });

  it('records how employer match vests and the month the job started, which a vesting match needs', async () => {
    const server = await openSimulation({ 'POST /api/simulation/runs': reply(202, accepted) });
    const alex = group('Alex');
    const schedule = alex.getByLabelText(/vesting schedule/i);
    expect(within(schedule).getByRole('option', { name: 'Default: Graded (a share each year)' })).toBeInTheDocument();
    const hired = alex.getByLabelText(/started this job/i);
    expect(hired).toHaveAttribute('placeholder', '');

    await userEvent.type(alex.getByLabelText(/employer match/i), '50');
    await userEvent.type(alex.getByLabelText(/years until match fully vests/i), '3');
    expect(hired).toHaveAttribute('placeholder', 'Required');
    await userEvent.selectOptions(schedule, 'Cliff (all at once)');
    await userEvent.type(hired, '2024-05');

    await fillRequired();
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    await screen.findByRole('status');
    expect(sentForm(server, '/api/simulation/runs')!.earners[0]).toMatchObject({
      matchBps: 5000,
      vestingYears: 3,
      vestingSchedule: 'cliff',
      hireMonth: '2024-05',
    });
  });

  it('stops at three other workplace plans, the most the server accepts', async () => {
    await openSimulation();
    const plans = within(group('Alex').getByRole('group', { name: /other workplace plans/i }));
    await userEvent.click(plans.getByRole('button', { name: /^add$/i }));
    await userEvent.click(plans.getByRole('button', { name: /add a row/i }));
    await userEvent.click(plans.getByRole('button', { name: /add a row/i }));

    expect(plans.getByLabelText('Plan 3')).toBeInTheDocument();
    expect(plans.getByRole('button', { name: /add a row/i })).toBeDisabled();
    expect(plans.getByText(/up to 3/i)).toBeInTheDocument();

    await userEvent.click(plans.getByRole('button', { name: /remove other workplace plans row 3/i }));
    expect(plans.getByRole('button', { name: /add a row/i })).toBeEnabled();
  });

  it('stops every other list at the most rows the server accepts', async () => {
    const form = blankForm();
    const rows = <T,>(n: number, row: T): T[] => Array.from({ length: n }, () => row);
    const outcome = { label: 'Meets', probabilityBps: 1000, multiplierBps: 10_000 };
    const alex = form.earners.find((e) => e.userId === 'u_alex')!;
    alex.bonusRatings = rows(10, outcome);
    alex.companyFactors = rows(10, outcome);
    form.spending.seasonalBills = rows(24, { month: 3, amountCents: 10_000 });
    form.spending.plannedExpenses = rows(24, { label: 'Roof', amountCents: 10_000, month: '2027-05' });
    form.credit.scores = rows(10, { userId: null, model: 'FICO 8', score: 700 });
    form.credit.latePayments = rows(24, { month: '2026-01', description: 'Card' });
    form.credit.plannedBorrowing = rows(24, { type: 'auto', amountCents: 10_000, month: '2027-05', termMonths: 60 });
    form.credit.rateTable = rows(48, { loanType: 'auto', band: 'good', aprBps: 699 });
    form.credit.refinanceOffers = rows(24, { label: 'Offer', minScore: 700, feeBps: 300, aprBps: 999, termMonths: 60 });
    await openSimulation({ 'GET /api/simulation': simulationView({ form, saved: true }) });

    const addRow = (list: HTMLElement) => within(list).getByRole('button', { name: /add a row/i });
    for (const name of ['Bonus ratings', 'Company performance']) {
      expect(addRow(group('Alex').getByRole('group', { name })), name).toBeDisabled();
    }
    for (const name of [
      'Seasonal bills', 'Planned large expenses', 'Credit scores', 'Late payments', 'Planned borrowing', 'Loan rates by credit score',
      'Refinance and balance-transfer offers',
    ]) {
      expect(addRow(screen.getByRole('group', { name })), name).toBeDisabled();
    }
  });

  it('lets a paycheck be assigned to a different earner', async () => {
    const server = await openSimulation({ 'POST /api/simulation/runs': reply(202, accepted) });
    await userEvent.selectOptions(screen.getByLabelText(/paid to.*ACME PAYROLL/i), 'Sam');
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    await screen.findByRole('status');
    expect(sentForm(server, '/api/simulation/runs')!.incomeAssignments).toEqual({ 'acc_chk:ACME PAYROLL': 'u_sam' });
  });
});

describe('form details', () => {
  it('labels a due day typed on the Accounts tab as coming from there, not the bank', async () => {
    const derived = derivedHousehold({ debts: [card({ dueDay: 28, dueDateSource: 'manual' })] });
    await openSimulation({ 'GET /api/simulation': simulationView({ derived, form: blankForm(derived) }) });
    expect(group(/Venture ••9999/).getByLabelText(/due day/i)).toHaveAttribute('placeholder', 'Accounts tab: 28');
  });

  it('offers a keyboard with a minus sign and hyphen where answers need one', async () => {
    await openSimulation();
    const venture = group(/Venture ••9999/);
    expect(venture.getByLabelText(/promo ends/i)).toHaveAttribute('inputmode', 'text');
    expect(screen.getByLabelText(/expected return/i)).toHaveAttribute('inputmode', 'text');
    expect(group('Alex').getByLabelText(/paid in months/i)).toHaveAttribute('inputmode', 'text');
    expect(venture.getByLabelText(/^apr/i)).toHaveAttribute('inputmode', 'decimal');
    expect(group('Alex').getByLabelText(/^age$/i)).toHaveAttribute('inputmode', 'numeric');
  });

  it('highlights an out-of-range percentage instead of sending it', async () => {
    const server = await openSimulation();
    await userEvent.type(group('Alex').getByLabelText(/chance of job loss/i), '101');
    expect(group('Alex').getByText('Must be between 0% and 100%.')).toBeInTheDocument();
    await userEvent.type(group(/Venture ••9999/).getByLabelText(/^apr/i), '150');
    expect(group(/Venture ••9999/).queryByText(/must be between/i)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    expect(server.mutations()).toEqual([]);
  });

  it('sends only the split parts that were typed, so what you see is what is sent', async () => {
    const server = await openSimulation({ 'POST /api/simulation/runs': reply(202, accepted) });
    await userEvent.type(screen.getByLabelText(/refund split: debt/i), '60');
    await userEvent.type(screen.getByLabelText(/bonus split: debt/i), '60');
    await userEvent.type(screen.getByLabelText(/bonus split: spend/i), '10');
    // The untouched refund cells now show the bonus split's values as their fallback.
    expect(screen.getByLabelText(/refund split: emergency/i)).toHaveAttribute('placeholder', 'Default: 30%');
    expect(screen.getByLabelText(/refund split: spend/i)).toHaveAttribute('placeholder', 'Default: 10%');
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    await screen.findByRole('status');
    const { strategies } = sentForm(server, '/api/simulation/runs')!;
    expect(strategies.bonusSplit).toEqual({ debtBps: 6000, emergencyBps: null, spendBps: 1000 });
    expect(strategies.refundSplit).toEqual({ debtBps: 6000, emergencyBps: null, spendBps: null });
  });
});

describe('strategies', () => {
  it('lists the strategies a run compares and where each one sends leftover money, without anything to edit', async () => {
    await openSimulation();
    const compared = screen.getByRole('list', { name: 'Strategies compared' });
    expect(within(compared).getByText('Avalanche')).toBeInTheDocument();
    expect(within(compared).getByText(/smallest balance first\. fastest early payoffs/i)).toBeInTheDocument();
    const hybrid = within(screen.getByRole('list', { name: 'Hybrid: where leftover money goes' })).getAllByRole('listitem');
    expect(hybrid.map((li) => li.textContent)).toEqual([
      'Get the full employer match',
      'Emergency fund to 1 month of essentials',
      'Extra payments on debts, highest APR first',
      'Emergency fund to 3 months of essentials',
      'Save or invest the rest',
    ]);
    expect(within(compared).queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('follows the strategy settings as they’re typed, before anything is saved', async () => {
    await openSimulation();
    await userEvent.type(screen.getByLabelText('Emergency fund (months of essentials)'), '6');
    await userEvent.type(screen.getByLabelText('Invest instead below APR (%)'), '8');
    const steps = (label: string) =>
      within(screen.getByRole('list', { name: `${label}: where leftover money goes` }))
        .getAllByRole('listitem')
        .map((li) => li.textContent);
    expect(steps('Hybrid')[3]).toBe('Emergency fund to 6 months of essentials');
    expect(steps('Invest the spread')[0]).toBe('Extra payments on debts above 8% APR, highest APR first');
  });
});

describe('tab memory', () => {
  it('reopens on the Simulation tab', async () => {
    localStorage.setItem('financeApp.tab', 'simulation');
    fakeServer({ 'GET /api/simulation': simulationView() });
    render(<App />);
    // Looked up again on each try: the fields are replaced once the page's own load answers.
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Income' })).toBeInTheDocument());
  });
});

describe('Simulation results', () => {
  const results = () => within(screen.getByRole('region', { name: 'Results' }));

  it('waits for a run after Simulate, then shows the scorecard with the best value in each row marked', async () => {
    let polls = 0;
    await openSimulation({
      'POST /api/simulation/runs': reply(202, accepted),
      'GET /api/simulation/runs/run_1': () => (++polls === 1 ? runView({ status: 'running', results: null }) : runView()),
    });
    await fillRequired();
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    expect(await screen.findByText(/running the simulation/i)).toBeInTheDocument();

    const scorecard = await screen.findByRole('table', { name: /scorecard/i });
    expect(polls).toBeGreaterThan(1);
    expect(within(scorecard).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['', 'Minimums only', 'Avalanche']);
    const row = (name: RegExp) => within(within(scorecard).getByRole('rowheader', { name }).closest('tr')!).getAllByRole('cell');
    // Median first, then the 10th–90th percentile range.
    const [minimums, avalanche] = row(/total interest/i);
    expect(minimums).toHaveTextContent('$28k');
    expect(minimums).not.toHaveTextContent(/best/i);
    expect(avalanche).toHaveTextContent('$12k');
    expect(avalanche).toHaveTextContent('$10k – $15k');
    expect(avalanche).toHaveTextContent(/best/i);
    // A debt that is never cleared within the horizon, and a month shown as a date.
    expect(row(/debt-free/i).map((c) => c.textContent)).toEqual(['Not by retirement', expect.stringContaining('Aug 2028')]);
    expect(row(/overall/i)[1]).toHaveTextContent(/80.*best/i);
    expect(results().getByText(/1,000 runs/)).toBeInTheDocument();
  });

  it('draws total debt and median net worth over time, one line per strategy', async () => {
    await openSimulation({ 'GET /api/simulation/runs/latest': runView() });
    const debtChart = await screen.findByRole('img', { name: /total debt over time/i });
    expect(debtChart.querySelectorAll('[data-series]')).toHaveLength(2);
    expect(screen.getByRole('img', { name: /net worth over time/i })).toBeInTheDocument();
    const legend = results().getByRole('list', { name: /strategies/i });
    expect(within(legend).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Minimums only', 'Avalanche']);
  });

  it('shows the latest run when the page opens, with what this version leaves out', async () => {
    await openSimulation({ 'GET /api/simulation/runs/latest': runView() });
    expect(await screen.findByRole('table', { name: /scorecard/i })).toBeInTheDocument();
    expect(results().getByText(/lowest score entered/i)).toBeInTheDocument();
  });

  it('shows the credit score at the planned loan with its band', async () => {
    await openSimulation({ 'GET /api/simulation/runs/latest': runView() });
    const scorecard = await screen.findByRole('table', { name: /scorecard/i });
    const cells = within(within(scorecard).getByRole('rowheader', { name: /credit score at the planned loan/i }).closest('tr')!).getAllByRole('cell');
    expect(cells[0]).toHaveTextContent('712 (good)');
    expect(cells[0]).toHaveTextContent('690 – 731');
    expect(cells[1]).toHaveTextContent(/745 \(excellent\).*best/);
  });

  it('draws the median credit score with the score bands and the planned loan marked', async () => {
    await openSimulation({ 'GET /api/simulation/runs/latest': runView() });
    const chart = await screen.findByRole('img', { name: /median credit score/i });
    expect(chart.querySelectorAll('[data-series]')).toHaveLength(2);
    expect(within(chart).getByText('Auto loan')).toBeInTheDocument();
    expect(within(chart).getByText('Excellent')).toBeInTheDocument();
  });

  const expectNoCreditChart = async (view: ReturnType<typeof runView>) => {
    await openSimulation({ 'GET /api/simulation/runs/latest': view });
    expect(await screen.findByRole('img', { name: /total debt over time/i })).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /credit score/i })).not.toBeInTheDocument();
  };

  it('leaves the credit chart out when no score was entered', async () => {
    const view = runView();
    for (const s of view.results!.strategies) s.series.creditScore = { p10: [null], p50: [null], p90: [null] };
    await expectNoCreditChart(view);
  });

  it('shows runs saved before credit scores were modelled', async () => {
    const view = runView();
    for (const s of view.results!.strategies) delete (s.series as Partial<typeof s.series>).creditScore;
    delete (view.results as Partial<SimulationResults>).plannedLoans;
    await expectNoCreditChart(view);
  });

  it('keeps checking on a run after a check fails, and drops the error once one succeeds', async () => {
    let polls = 0;
    await openSimulation({
      'POST /api/simulation/runs': reply(202, accepted),
      'GET /api/simulation/runs/run_1': () => (++polls === 1 ? reply(502, { error: 'Bad gateway' }) : runView()),
    });
    await fillRequired();
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    expect(await results().findByRole('alert')).toHaveTextContent(/trying again/i);
    expect(await screen.findByRole('table', { name: /scorecard/i })).toBeInTheDocument();
    expect(polls).toBe(2);
    expect(results().queryByRole('alert')).not.toBeInTheDocument();
  });

  it('offers each chart’s numbers as a table, month by month', async () => {
    await openSimulation({ 'GET /api/simulation/runs/latest': runView() });
    const figure = (await screen.findByRole('img', { name: /total debt over time/i })).closest('figure')!;
    await userEvent.click(within(figure).getByText(/show the numbers/i));
    const table = within(figure).getByRole('table', { name: /total debt over time/i });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Month', 'Minimums only', 'Avalanche']);
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(25);
    expect(within(rows[2]!).getByRole('rowheader')).toHaveTextContent('Feb 2027');
    expect(within(rows[2]!).getAllByRole('cell').map((c) => c.textContent)).toEqual(['$30k', '$28k']);
  });

  it('says why a run failed', async () => {
    await openSimulation({ 'GET /api/simulation/runs/latest': runView({ status: 'failed', results: null, error: 'The engine fell over' }) });
    expect(await results().findByRole('alert')).toHaveTextContent(/the engine fell over/i);
  });

  it('asks to simulate again when a debt in the latest run is no longer shared', async () => {
    const error = 'A debt in this run is no longer shared with you. Simulate again to see results.';
    await openSimulation({ 'GET /api/simulation/runs/latest': runView({ status: 'hidden', results: null, error }) });
    expect(await results().findByText(error)).toBeInTheDocument();
    expect(results().queryByText(/failed/i)).toBeNull();
  });

  it('sends a flat state income tax rate', async () => {
    const server = await openSimulation({ 'POST /api/simulation/runs': reply(202, accepted) });
    await fillRequired();
    const field = screen.getByLabelText(/state income tax/i);
    await userEvent.type(field, '7.15');
    await userEvent.click(screen.getByRole('button', { name: 'Simulate' }));
    await screen.findByRole('status');
    expect(sentForm(server, '/api/simulation/runs')!.taxes.stateTaxBps).toBe(715);
  });

  it('shows the rate a blank state income tax field will use for the chosen state', async () => {
    await openSimulation();
    const state = screen.getByLabelText(/^state$/i);
    const rate = screen.getByLabelText(/state income tax/i);
    expect(rate).toHaveAttribute('placeholder', 'Default: 5%');
    await userEvent.type(state, 'oh');
    expect(rate).toHaveAttribute('placeholder', 'Default: 2.75%');
    await userEvent.clear(state);
    await userEvent.type(state, 'tx');
    expect(rate).toHaveAttribute('placeholder', 'Default: 0%');
  });

  describe('with a state and tax rate pre-filled from the profile', () => {
    const openPrefilled = () => {
      const form = blankForm();
      Object.assign(form.taxes, { state: 'OR', stateTaxBps: 810 });
      const profile = {
        userId: 'u_alex', incomeCents: null, payFrequency: null, bonusCents: null, bonusMonths: [], taxState: 'OR', effectiveStateTaxBps: 810,
        manualAssets: { cashCents: 0, taxableCents: 0, traditionalCents: 0, rothCents: 0, hsaCents: 0 },
      };
      return openSimulation({ 'GET /api/simulation': simulationView({ form, profile }), 'PUT /api/simulation/form': reply(200, form) });
    };
    const chooseState = async (code: string) => {
      const state = screen.getByLabelText(/^state$/i);
      await userEvent.clear(state);
      await userEvent.type(state, code);
    };
    const rate = () => screen.getByLabelText(/state income tax/i);

    it('drops the rate when another state is chosen, and brings it back with the state', async () => {
      const server = await openPrefilled();
      expect(rate()).toHaveValue('8.1');
      await chooseState('tx');
      expect(rate()).toHaveValue('');
      expect(rate()).toHaveAttribute('placeholder', 'Default: 0%');
      await userEvent.click(screen.getByRole('button', { name: /save draft/i }));
      await waitFor(() => expect(sentForm(server, '/api/simulation/form')?.taxes).toMatchObject({ state: 'TX', stateTaxBps: null }));

      await chooseState('or');
      expect(rate()).toHaveValue('8.1');
    });

    it('keeps a rate typed over it when another state is chosen', async () => {
      await openPrefilled();
      await userEvent.clear(rate());
      await userEvent.type(rate(), '3');
      await chooseState('tx');
      expect(rate()).toHaveValue('3');
    });
  });
});
