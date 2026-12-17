import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { fakeServer, reply } from '../test/fakeServer';
import { blankForm, simulationView } from '../test/simulationFixtures';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 5, 12, 0));
});

describe('Financial profile setup and Profile page', () => {
  it('runs resumable setup on first login, remembers progress across reloads, and lands on dashboard once finished', async () => {
    const server = fakeServer({}, { setupCompleted: false });
    const first = render(<App />);

    expect(await screen.findByRole('heading', { name: /set up your financial profile/i })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /spending/i })).not.toBeInTheDocument();

    // Step 1: Income & pay frequency
    await userEvent.type(screen.getByLabelText(/monthly gross income/i), '6400');
    await userEvent.selectOptions(screen.getByLabelText(/pay frequency/i), 'MONTHLY');
    await userEvent.click(screen.getByRole('button', { name: /save and continue/i }));

    expect(await screen.findByRole('heading', { name: /expected bonuses/i })).toBeInTheDocument();

    // Simulate reload: unmounts React and re-renders against fakeServer state
    first.unmount();
    render(<App />);

    // Resumes on Step 2 (Bonuses), and Back shows saved income
    expect(await screen.findByRole('heading', { name: /expected bonuses/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^back$/i }));
    expect(screen.getByLabelText(/monthly gross income/i)).toHaveValue('6400');

    // Advance through Bonus, Accounts, Tax location, Bank connections
    await userEvent.click(screen.getByRole('button', { name: /save and continue/i }));
    await userEvent.type(await screen.findByLabelText(/expected annual bonus/i), '2500');
    await userEvent.click(screen.getByRole('button', { name: /save and continue/i }));

    // Step 3: Non-Plaid savings/investment/retirement accounts
    expect(await screen.findByRole('heading', { name: /savings, investment, and retirement accounts/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /save and continue/i }));

    // Step 4: Tax location with built-in static table + override
    expect(await screen.findByRole('heading', { name: /tax location/i })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText(/tax location/i), 'OR');
    expect(screen.getByText(/built-in static rate for oregon: 9\.9%/i)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/custom rate override/i), '7.5');
    expect(screen.getByText(/your override \(7\.5%\) overrides/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /save and continue/i }));

    // Step 5: Bank connections + Finish setup
    expect(await screen.findByRole('heading', { name: /bank connections/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /connect a bank/i })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: /finish setup/i }));

    // Now signed in to main dashboard
    expect(await screen.findByRole('tab', { name: /spending/i })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /set up your financial profile/i })).not.toBeInTheDocument();
    expect(server.profiles.get('u_alex')?.profile).toMatchObject({
      incomeCents: 640_000,
      payFrequency: 'MONTHLY',
      bonusCents: 250_000,
      taxState: 'OR',
      taxRateOverrideBps: 750,
      effectiveStateTaxBps: 750,
    });
  });

  it('edits profile data, adds and updates non-Plaid accounts, and feeds Spending and Simulation', async () => {
    const form = blankForm();
    form.earners[0]!.grossSalaryCents = 8_520_000;
    const server = fakeServer({
      'GET /api/simulation': () =>
        simulationView({
          form,
          profile: {
            userId: 'u_alex',
            incomeCents: server.profiles.get('u_alex')!.profile.incomeCents,
            payFrequency: 'MONTHLY',
            bonusCents: null,
            bonusMonths: [],
            taxState: 'OR',
            effectiveStateTaxBps: 990,
            manualAssets: { cashCents: 0, taxableCents: 0, traditionalCents: 0, rothCents: 1_525_000, hsaCents: 0 },
          },
        }),
    });
    // Pre-populate Alex's completed profile
    const alex = server.profiles.get('u_alex');
    if (alex) alex.profile.incomeCents = 640_000;
    server.routes['GET /api/profile'] = () => {
      const p = server.profiles.get('u_alex') ?? {
        profile: {
          userId: 'u_alex',
          incomeCents: 640_000,
          payFrequency: 'MONTHLY',
          bonusCents: null,
          bonusMonths: [],
          taxState: null,
          taxRateOverrideBps: null,
          builtinStateTaxBps: null,
          effectiveStateTaxBps: null,
          setupStep: 4,
          setupCompletedAt: '2026-01-01T00:00:00.000Z',
        },
        accounts: [],
      };
      return p;
    };

    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Profile' }));

    const income = screen.getByLabelText(/monthly gross income/i);
    expect(income).toHaveValue('6400');
    await userEvent.clear(income);
    await userEvent.type(income, '7100');
    await userEvent.click(screen.getByRole('button', { name: /^save profile$/i }));
    expect(await screen.findByRole('status')).toHaveTextContent(/profile saved/i);

    // Add a non-Plaid retirement account
    await userEvent.click(screen.getByRole('button', { name: /add account/i }));
    const dialog = screen.getByRole('dialog', { name: /add non-plaid account/i });
    await userEvent.type(within(dialog).getByLabelText(/account name/i), 'Quinn Roth IRA');
    await userEvent.selectOptions(within(dialog).getByLabelText(/account type/i), 'retirement');
    await userEvent.type(within(dialog).getByLabelText(/current balance/i), '15250');
    await userEvent.click(within(dialog).getByRole('button', { name: /^save account$/i }));

    expect(await screen.findByText('Quinn Roth IRA')).toBeInTheDocument();
    expect(screen.getByText('$15,250.00')).toBeInTheDocument();

    // Spending tab shows gross income, after-tax estimate, and budget capacity derived from profile minus debt minimums
    await userEvent.click(screen.getByRole('tab', { name: 'Spending' }));
    expect(screen.getByText('$7,100.00')).toBeInTheDocument();
    expect(screen.getByText(/estimated monthly take-home/i)).toBeInTheDocument();
    expect(screen.getByText(/monthly budget capacity/i)).toBeInTheDocument();

    // Simulation tab shows pre-filled profile income
    await userEvent.click(screen.getByRole('tab', { name: 'Simulation' }));
    expect(await screen.findByText(/from your profile: \$7,100\.00\/month gross/i)).toBeInTheDocument();
  });

  it('keeps the user signed in with a retry screen when loading profile fails with a non-401 error', async () => {
    let attempts = 0;
    fakeServer({
      'GET /api/profile': () => (++attempts === 1 ? reply(500, { error: 'Temporary database error' }) : {
        profile: {
          userId: 'u_alex',
          incomeCents: 600_000,
          payFrequency: 'MONTHLY',
          bonusCents: null,
          bonusMonths: [],
          taxState: 'TX',
          taxRateOverrideBps: null,
          builtinStateTaxBps: 0,
          effectiveStateTaxBps: 0,
          setupStep: 4,
          setupCompletedAt: '2026-01-01T00:00:00.000Z',
        },
        accounts: [],
      }),
    });
    render(<App />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Temporary database error');
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByRole('tab', { name: /spending/i })).toBeInTheDocument();
  });
});
