import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { type FakeRequest, fakeServer, reply } from '../test/fakeServer';
import { account, connection } from '../test/fixtures';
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

    // Advance through Bonus, Accounts, Tax location
    await userEvent.click(screen.getByRole('button', { name: /save and continue/i }));
    await userEvent.type(await screen.findByLabelText(/expected annual bonus/i), '2500');
    await userEvent.click(screen.getByRole('button', { name: /save and continue/i }));

    // Step 3: linked banks, and adding by hand what no bank reports
    expect(await screen.findByRole('heading', { name: 'Your accounts' })).toBeInTheDocument();
    expect(await screen.findByRole('group', { name: 'Charles Schwab' })).toHaveTextContent('Checking••1111');
    expect(screen.getByRole('button', { name: 'Connect another bank' })).toBeEnabled();
    expect(screen.getByRole('heading', { name: /can’t find your bank or account/i })).toBeInTheDocument();
    // An open form hides the step's own buttons, so moving on can't drop what was typed.
    await userEvent.click(screen.getByRole('button', { name: 'Add account by hand' }));
    expect(screen.queryByRole('button', { name: /save and continue/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: /save and continue/i }));

    // Step 4: Tax location with built-in static table + override
    expect(await screen.findByRole('heading', { name: /tax location/i })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText(/tax location/i), 'OR');
    expect(screen.getByText(/built-in static rate for oregon: 9\.9%/i)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/custom rate override/i), '7.5');
    expect(screen.getByText(/your override \(7\.5%\) overrides/i)).toBeInTheDocument();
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

  it('handles a pending and failed finish, then lets the member add every kind of account they have in Profile', async () => {
    const server = fakeServer({
      'GET /api/config': { plaid: null },
      'GET /api/users/u_alex/connections': [],
    }, { setupCompleted: false });
    let failSave!: () => void;
    const failedSave = new Promise<void>((resolve) => { failSave = resolve; });
    const updateProfile = server.routes['PATCH /api/profile'] as (request: FakeRequest) => unknown;
    let finishAttempts = 0;
    server.routes['PATCH /api/profile'] = async (request: FakeRequest) => {
      if (request.body?.completeSetup && ++finishAttempts === 1) {
        await failedSave;
        return reply(503, { error: 'Could not save your answers. Try again.' });
      }
      return updateProfile(request);
    };

    const first = render(<App />);
    await userEvent.type(await screen.findByLabelText(/monthly gross income/i), '5000');
    for (const name of ['Income and pay frequency', 'Expected bonuses', 'Your accounts']) {
      await screen.findByRole('heading', { name });
      if (name === 'Your accounts') expect(screen.getByRole('button', { name: 'Connect a bank' })).toBeDisabled();
      await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    }

    expect(await screen.findByRole('heading', { name: 'Tax location' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Finish setup' }));

    expect(screen.getByRole('status')).toHaveTextContent('Saving your answers');
    expect(screen.queryByRole('heading', { name: /set up your financial profile/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Finish setup' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Profile' })).not.toBeInTheDocument();
    expect(server.profiles.get('u_alex')?.profile.setupCompletedAt).toBeNull();

    failSave();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save your answers');
    await userEvent.click(screen.getByRole('button', { name: 'Finish setup' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Profile' }));
    expect(server.profiles.get('u_alex')?.profile.setupCompletedAt).toEqual(expect.any(String));

    const accounts = [
      { kind: 'checking', name: 'Credit union checking', balance: '300', balanceCents: 30_000 },
      { kind: 'savings', name: 'Emergency fund', balance: '1250', balanceCents: 125_000 },
      { kind: 'investment', name: 'Brokerage', balance: '9000', balanceCents: 900_000 },
      { kind: 'retirement', name: 'Roth IRA', balance: '15250', balanceCents: 1_525_000 },
    ];
    for (const { kind, name, balance } of accounts) {
      await userEvent.click(screen.getByRole('button', { name: 'Add account by hand' }));
      const dialog = within(screen.getByRole('dialog', { name: 'Add account by hand' }));
      await userEvent.type(dialog.getByLabelText('Account name'), name);
      await userEvent.selectOptions(dialog.getByLabelText('Account type'), kind);
      await userEvent.type(dialog.getByLabelText('Current balance ($)'), balance);
      await userEvent.click(dialog.getByRole('button', { name: 'Save account' }));
      expect(await screen.findByText(name)).toBeInTheDocument();
    }
    expect(server.profiles.get('u_alex')?.accounts).toMatchObject(
      accounts.map(({ kind, name, balanceCents }) => ({ kind, name, balanceCents })),
    );

    first.unmount();
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Profile' }));
    for (const { name } of accounts) expect(await screen.findByText(name)).toBeInTheDocument();
    const banks = within(screen.getByRole('region', { name: 'Your accounts' }));
    expect(banks.getByRole('button', { name: 'Connect a bank' })).toBeInTheDocument();
  });

  describe('editing accounts by hand during setup, where the list stays usable beside the form', () => {
    const asset = { userId: 'u_alex', subtype: null, createdAt: '2026-11-05T12:00:00.000Z', updatedAt: '2026-11-05T12:00:00.000Z' };
    const first = { ...asset, id: 'a1', name: 'First', kind: 'savings' as const, balanceCents: 100_000 };
    const second = { ...asset, id: 'a2', name: 'Second', kind: 'retirement' as const, subtype: 'roth' as const, balanceCents: 200_000 };
    const loan = account({ id: 'd1', name: 'Family loan', mask: null, type: 'loan', subtype: 'personal', currentBalanceCents: 300_000 });

    async function openAccountsStep() {
      const server = fakeServer(
        { 'GET /api/users/u_alex/connections': [connection({ id: 'man', provider: 'manual', institutionName: 'Added by hand', accounts: [loan] })] },
        { setupCompleted: false },
      );
      const profile = {
        userId: 'u_alex', incomeCents: 500_000, payFrequency: 'MONTHLY' as const, bonusCents: null, bonusMonths: [], taxState: null,
        taxRateOverrideBps: null, builtinStateTaxBps: null, effectiveStateTaxBps: null, setupStep: 2, setupCompletedAt: null,
      };
      server.profiles.set('u_alex', { profile, accounts: [first, second] });
      render(<App />);
      await screen.findByRole('button', { name: 'Edit Family loan' });
      return server;
    }
    const edit = (name: string) => userEvent.click(screen.getByRole('button', { name: `Edit ${name}` }));
    const form = (name: string) => within(screen.getByRole('form', { name }));

    it('shows and saves the values of the account chosen last', async () => {
      const server = await openAccountsStep();
      await edit('First');
      await edit('Second');

      const chosen = form('Edit Second');
      expect(chosen.getByLabelText('Account name')).toHaveValue('Second');
      expect(chosen.getByLabelText('Account type')).toHaveValue('retirement');
      expect(chosen.getByLabelText('Tax bucket')).toHaveValue('roth');
      await userEvent.click(chosen.getByRole('button', { name: 'Save account' }));

      await waitFor(() => expect(screen.queryByRole('form')).not.toBeInTheDocument());
      expect(server.profiles.get('u_alex')?.accounts).toMatchObject([
        { id: 'a1', name: 'First', balanceCents: 100_000 },
        { id: 'a2', name: 'Second', kind: 'retirement', subtype: 'roth', balanceCents: 200_000 },
      ]);
    });

    it('replaces a half-typed new account with the chosen account, money or debt', async () => {
      await openAccountsStep();
      await userEvent.click(screen.getByRole('button', { name: 'Add account by hand' }));
      await userEvent.type(form('Add account by hand').getByLabelText('Account name'), 'Draft');

      await edit('First');
      expect(form('Edit First').getByLabelText('Account name')).toHaveValue('First');
      expect(form('Edit First').getByLabelText('Account type')).toHaveValue('savings');

      await edit('Family loan');
      expect(form('Edit Family loan').getByLabelText('Account name')).toHaveValue('Family loan');
      expect(form('Edit Family loan').getByLabelText(/balance owed/i)).toHaveValue('3000');
    });

    it('keeps the form on its account while a save is pending, so a failure is still shown', async () => {
      const server = await openAccountsStep();
      let failSave!: () => void;
      const pending = new Promise<void>((resolve) => { failSave = resolve; });
      server.routes['PATCH /api/profile/accounts/:accountId'] = async () => {
        await pending;
        return reply(503, { error: 'Could not save the account.' });
      };
      await edit('First');
      await userEvent.click(form('Edit First').getByRole('button', { name: 'Save account' }));
      expect(screen.getByRole('button', { name: 'Edit Second' })).toBeDisabled();

      failSave();
      expect(await form('Edit First').findByRole('alert')).toHaveTextContent('Could not save the account.');
      expect(screen.getByRole('button', { name: 'Edit Second' })).toBeEnabled();
    });
  });

  describe('removing two accounts before the first request returns', () => {
    const asset = { userId: 'u_alex', kind: 'savings' as const, subtype: null, createdAt: '2026-11-05T12:00:00.000Z', updatedAt: '2026-11-05T12:00:00.000Z' };
    const accounts = [
      { ...asset, id: 'a1', name: 'First', balanceCents: 100_000 },
      { ...asset, id: 'a2', name: 'Second', balanceCents: 200_000 },
    ];
    const profile = {
      userId: 'u_alex', incomeCents: null, payFrequency: null, bonusCents: null, bonusMonths: [], taxState: null, taxRateOverrideBps: null,
      builtinStateTaxBps: null, effectiveStateTaxBps: null, setupStep: 2, setupCompletedAt: '2026-01-01T00:00:00.000Z',
    };
    const removeButton = (name: string) => screen.queryByRole('button', { name: `Remove ${name}` });

    it.each([
      ['First', 'Second'],
      ['Second', 'First'],
    ])('drops both on Profile when %s finishes before %s, each disabled until its own request is done', async (early, late) => {
      const server = fakeServer();
      server.profiles.set('u_alex', { profile, accounts: [...accounts] });
      const finish: Record<string, () => void> = {};
      const removeOnServer = server.routes['DELETE /api/profile/accounts/:accountId'] as (req: FakeRequest) => unknown;
      server.routes['DELETE /api/profile/accounts/:accountId'] = async (req: FakeRequest) => {
        const { name } = accounts.find((a) => req.path.endsWith(a.id))!;
        await new Promise<void>((resolve) => { finish[name] = resolve; });
        return removeOnServer(req);
      };
      render(<App />);
      await userEvent.click(await screen.findByRole('tab', { name: 'Profile' }));

      await userEvent.click(await screen.findByRole('button', { name: 'Remove First' }));
      expect(removeButton('Second')).toBeEnabled();
      await userEvent.click(removeButton('Second')!);
      expect(removeButton('First')).toBeDisabled();
      expect(removeButton('Second')).toBeDisabled();

      finish[early]!();
      await waitFor(() => expect(removeButton(early)).not.toBeInTheDocument());
      expect(removeButton(late)).toBeDisabled();
      finish[late]!();
      await waitFor(() => expect(removeButton(late)).not.toBeInTheDocument());
      expect(removeButton(early)).not.toBeInTheDocument();
      expect(server.profiles.get('u_alex')?.accounts).toEqual([]);
    });

    it('drops both debts during setup when the first reload of the list arrives last', async () => {
      const loan = (id: string, name: string) => account({ id, name, mask: null, type: 'loan', subtype: 'personal', currentBalanceCents: 100_000 });
      let debts = [loan('d1', 'First'), loan('d2', 'Second')];
      const reloads: Array<() => void> = [];
      let hold = false;
      const remove = (id: string) => () => ((debts = debts.filter((d) => d.id !== id)), reply(204));
      const server = fakeServer(
        {
          'GET /api/users/u_alex/connections': async () => {
            const list = [connection({ id: 'man', provider: 'manual', institutionName: 'Added by hand', accounts: debts })];
            if (hold) await new Promise<void>((resolve) => { reloads.push(resolve); });
            return list;
          },
          'DELETE /api/accounts/d1': remove('d1'),
          'DELETE /api/accounts/d2': remove('d2'),
        },
        { setupCompleted: false },
      );
      server.profiles.set('u_alex', { profile: { ...profile, setupCompletedAt: null }, accounts: [] });
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      render(<App />);
      await screen.findByRole('button', { name: 'Remove First' });

      hold = true;
      await userEvent.click(removeButton('First')!);
      await waitFor(() => expect(reloads).toHaveLength(1));
      await userEvent.click(removeButton('Second')!);
      await waitFor(() => expect(reloads).toHaveLength(2));

      reloads[1]!();
      await waitFor(() => expect(removeButton('Second')).not.toBeInTheDocument());
      await act(async () => {
        reloads[0]!();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(removeButton('First')).not.toBeInTheDocument();
      expect(removeButton('Second')).not.toBeInTheDocument();
    });
  });

  it('edits profile data, adds accounts by hand, and feeds Spending and Simulation', async () => {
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

    // Add a retirement account by hand
    await userEvent.click(screen.getByRole('button', { name: /add account/i }));
    const dialog = screen.getByRole('dialog', { name: /add account by hand/i });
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

  it('warns when an account added by hand looks like a linked one, before and after saving', async () => {
    fakeServer({
      'GET /api/users/u_alex/connections': [
        connection({ accounts: [account(), account({ id: 'roth', name: 'Roth Contributory IRA', mask: '2222', type: 'investment', subtype: 'roth', currentBalanceCents: 1_525_000 })] }),
      ],
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Profile' }));
    expect(await screen.findByText('Roth Contributory IRA')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Add account by hand' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Add account by hand' }));
    await userEvent.selectOptions(dialog.getByLabelText('Account type'), 'retirement');
    await userEvent.type(dialog.getByLabelText('Account name'), 'Fidelity Roth IRA');
    expect(dialog.queryByRole('status')).not.toBeInTheDocument();
    await userEvent.clear(dialog.getByLabelText('Account name'));
    await userEvent.type(dialog.getByLabelText('Account name'), 'Schwab Roth');
    expect(dialog.getByRole('status')).toHaveTextContent('This looks like Roth Contributory IRA ••2222 at Charles Schwab, which is already linked.');

    // Only a warning: it can still be saved, and the list keeps pointing it out until it is removed.
    await userEvent.type(dialog.getByLabelText('Current balance ($)'), '15000');
    await userEvent.click(dialog.getByRole('button', { name: 'Save account' }));
    expect(await screen.findByText(/may be counted twice/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Remove Schwab Roth' }));
    await waitFor(() => expect(screen.queryByText(/may be counted twice/i)).not.toBeInTheDocument());
  });

  it('warns when a linked account looks linked twice', async () => {
    fakeServer({
      'GET /api/users/u_alex/connections': [
        connection({
          accounts: [
            account({
              possibleDuplicate: {
                accountId: 'x', connectionId: 'conn_new', userId: 'u_alex', ownerDisplayName: 'Alex', institutionName: 'Charles Schwab', connectionStatus: 'active', name: 'Checking', mask: '1111',
              },
            }),
          ],
        }),
      ],
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Profile' }));
    expect(await screen.findByText(/checking ••1111 looks linked twice: also by you/i)).toBeInTheDocument();
  });

  it('adds, edits and removes a debt by hand from the same list', async () => {
    let debts = [account({ id: 'd1', name: 'Family loan', mask: null, type: 'loan', subtype: 'personal', currentBalanceCents: 200_000 })];
    let added = false;
    const server = fakeServer({
      'GET /api/users/u_alex/connections': () => [connection(), ...(added && debts.length ? [connection({ id: 'man', provider: 'manual', institutionName: 'Added by hand', accounts: debts })] : [])],
      'POST /api/users/u_alex/manual-debts': () => ((added = true), reply(201, {})),
      'PATCH /api/accounts/d1/manual-debt': (req: FakeRequest) => ((debts = debts.map((d) => ({ ...d, currentBalanceCents: Number(req.body?.balanceCents) }))), {}),
      'DELETE /api/accounts/d1': () => ((debts = []), reply(204)),
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Profile' }));

    await userEvent.click(await screen.findByRole('button', { name: 'Add account by hand' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Add account by hand' }));
    await userEvent.type(dialog.getByLabelText('Account name'), 'Family loan');
    await userEvent.selectOptions(dialog.getByLabelText('Account type'), 'Personal or store loan');
    await userEvent.click(dialog.getByRole('button', { name: 'Save account' }));
    expect(dialog.getByText('Enter the balance owed.')).toBeInTheDocument();
    await userEvent.type(dialog.getByLabelText(/balance owed/i), '2000');
    await userEvent.type(dialog.getByLabelText('APR (%)'), '4.5');
    await userEvent.click(dialog.getByRole('button', { name: 'Save account' }));

    const list = within(await screen.findByRole('list', { name: 'Added by hand' }));
    expect(list.getByText('$2,000.00')).toBeInTheDocument();
    const post = server.mutations().find((r) => r.path === '/api/users/u_alex/manual-debts');
    expect(post?.body).toMatchObject({ name: 'Family loan', type: 'loan', subtype: 'personal', balanceCents: 200_000, aprBps: 450 });

    await userEvent.click(list.getByRole('button', { name: 'Edit Family loan' }));
    const edit = within(screen.getByRole('dialog', { name: 'Edit Family loan' }));
    await userEvent.clear(edit.getByLabelText(/balance owed/i));
    await userEvent.type(edit.getByLabelText(/balance owed/i), '1500');
    await userEvent.click(edit.getByRole('button', { name: 'Save account' }));
    expect(await screen.findByText('$1,500.00')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Remove Family loan' }));
    await waitFor(() => expect(screen.queryByText('Family loan')).not.toBeInTheDocument());
  });

  it('sends a debt’s balance only when it was changed', async () => {
    const debt = account({ id: 'd1', name: 'Family loan', mask: null, type: 'loan', subtype: 'personal', currentBalanceCents: 200_000 });
    const server = fakeServer({
      'GET /api/users/u_alex/connections': [connection({ id: 'man', provider: 'manual', institutionName: 'Added by hand', accounts: [debt] })],
      'PATCH /api/accounts/d1/manual-debt': {},
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Profile' }));
    const edit = async (label: RegExp, value: string) => {
      await userEvent.click(await screen.findByRole('button', { name: 'Edit Family loan' }));
      const dialog = within(screen.getByRole('dialog', { name: 'Edit Family loan' }));
      await userEvent.clear(dialog.getByLabelText(label));
      await userEvent.type(dialog.getByLabelText(label), value);
      await userEvent.click(dialog.getByRole('button', { name: 'Save account' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    };
    await edit(/account name/i, 'Loan from Sam');
    await edit(/balance owed/i, '1500');
    const bodies = server.mutations().filter((r) => r.path === '/api/accounts/d1/manual-debt').map((r) => r.body);
    expect(bodies).toEqual([{ userId: 'u_alex', name: 'Loan from Sam' }, { userId: 'u_alex', name: 'Family loan', balanceCents: 150_000 }]);
  });

  it('counts accounts added by hand in the Summary and lists them on Accounts', async () => {
    const server = fakeServer({
      'GET /api/users/u_alex/connections': [
        connection({ accounts: [account({ currentBalanceCents: 100_000 }), account({ id: 'b', name: 'Brokerage', type: 'investment', subtype: 'brokerage', currentBalanceCents: 400_000 })] }),
      ],
    });
    const asset = { userId: 'u_alex', subtype: null, createdAt: '2026-11-05T12:00:00.000Z', updatedAt: '2026-11-05T12:00:00.000Z' };
    server.routes['GET /api/profile'] = {
      profile: { userId: 'u_alex', incomeCents: null, payFrequency: null, bonusCents: null, bonusMonths: [], taxState: null, taxRateOverrideBps: null, builtinStateTaxBps: null, effectiveStateTaxBps: null, setupStep: 3, setupCompletedAt: '2026-01-01T00:00:00.000Z' },
      accounts: [
        { ...asset, id: 'a1', name: 'Emergency fund', kind: 'savings', balanceCents: 50_000 },
        { ...asset, id: 'a2', name: 'Work 401(k)', kind: 'retirement', balanceCents: 700_000 },
      ],
    };
    render(<App />);

    const card = within(await screen.findByRole('region', { name: /summary/i })).getByRole('group', { name: 'Savings and investments' });
    expect(card).toHaveTextContent('$11,500.00');
    expect(card).toHaveTextContent('savings $500.00 · investments $4,000.00 · retirement $7,000.00');
    expect(screen.getByRole('group', { name: 'Cash in bank' })).toHaveTextContent('$1,500.00');

    const byHand = within(screen.getByRole('article', { name: 'Savings and investments added by hand' }));
    expect(byHand.getByText('Work 401(k)')).toBeInTheDocument();
    await userEvent.click(byHand.getByRole('button', { name: 'Edit on Profile' }));
    expect(await screen.findByRole('button', { name: 'Edit Emergency fund' })).toBeInTheDocument();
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
