import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { type FakeRequest, fakeServer, type Routes } from './test/fakeServer';
import { connection } from './test/fixtures';
import { renderApp } from './test/renderApp';

interface LinkConfig {
  token: string;
  receivedRedirectUri?: string;
  onSuccess: (publicToken: string, metadata: unknown) => void;
  onExit: (err: unknown, metadata: unknown) => void;
}

function fakePlaid() {
  const configs: LinkConfig[] = [];
  const open = vi.fn();
  vi.stubGlobal('Plaid', {
    create: vi.fn((cfg: LinkConfig) => {
      configs.push(cfg);
      return { open, exit: vi.fn(), destroy: vi.fn() };
    }),
  });
  return {
    open,
    configs,
    last: () => {
      const cfg = configs.at(-1);
      if (!cfg) throw new Error('Plaid Link was never created');
      return cfg;
    },
  };
}

const savedLink = () => sessionStorage.getItem('financeApp.plaidLink');

const bank = (name: RegExp) => within(screen.getByRole('region', { name: /accounts/i })).getByRole('article', { name });

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('Connect a bank', () => {
  it('opens Plaid Link, saves the new bank, then refreshes', async () => {
    const plaid = fakePlaid();
    let linked = false;
    const server = await renderApp({
      'POST /api/link/plaid/token': { linkToken: 'link-sandbox-1' },
      'POST /api/link/plaid/exchange': () => {
        linked = true;
        return { connectionId: 'conn_new' };
      },
      'GET /api/users/u_alex/connections': () => (linked ? [connection(), connection({ id: 'conn_new', institutionName: 'Chase' })] : [connection()]),
    });

    await userEvent.click(screen.getByRole('button', { name: /connect a bank/i }));
    await waitFor(() => expect(plaid.open).toHaveBeenCalled());
    expect(plaid.last().token).toBe('link-sandbox-1');

    act(() => plaid.last().onSuccess('public-sandbox-abc', { institution: { name: 'Chase' } }));

    expect(await screen.findByRole('article', { name: /chase/i })).toBeInTheDocument();
    expect(server.mutations().map((r) => [r.path, r.body])).toEqual([
      ['/api/link/plaid/token', { userId: 'u_alex' }],
      ['/api/link/plaid/exchange', { userId: 'u_alex', publicToken: 'public-sandbox-abc' }],
    ]);
  });

  it('is disabled when Plaid is not configured', async () => {
    fakePlaid();
    await renderApp({ 'GET /api/config': { plaid: null } });
    expect(screen.getByRole('button', { name: /connect a bank/i })).toBeDisabled();
  });

  it('shows Plaid errors when the user exits with one', async () => {
    const plaid = fakePlaid();
    await renderApp({ 'POST /api/link/plaid/token': { linkToken: 'link-1' } });
    await userEvent.click(screen.getByRole('button', { name: /connect a bank/i }));
    await waitFor(() => expect(plaid.open).toHaveBeenCalled());

    act(() => plaid.last().onExit({ error_code: 'INSTITUTION_DOWN', display_message: 'Chase is not responding.' }, {}));
    expect(await screen.findByRole('alert')).toHaveTextContent('Chase is not responding.');
  });

  it('closing Plaid without an error does nothing', async () => {
    const plaid = fakePlaid();
    const server = await renderApp({ 'POST /api/link/plaid/token': { linkToken: 'link-1' } });
    await userEvent.click(screen.getByRole('button', { name: /connect a bank/i }));
    await waitFor(() => expect(plaid.open).toHaveBeenCalled());

    act(() => plaid.last().onExit(null, {}));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(server.mutations()).toHaveLength(1);
  });

  it('explains when the Plaid script failed to load', async () => {
    await renderApp({ 'POST /api/link/plaid/token': { linkToken: 'link-1' } });
    await userEvent.click(screen.getByRole('button', { name: /connect a bank/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/plaid link didn't load/i);
  });
});

describe('Reconnect', () => {
  it('re-authenticates the existing connection instead of creating a new one', async () => {
    const plaid = fakePlaid();
    let fixed = false;
    const server = await renderApp({
      'POST /api/link/plaid/token': { linkToken: 'link-update-1' },
      'POST /api/connections/conn_capone/reauth-complete': () => {
        fixed = true;
        return { ok: true };
      },
      'GET /api/users/u_alex/connections': () => [
        connection({ id: 'conn_capone', institutionName: 'Capital One', status: fixed ? 'active' : 'reauth_required' }),
      ],
    });

    await userEvent.click(within(bank(/capital one/i)).getByRole('button', { name: /reconnect/i }));
    await waitFor(() => expect(plaid.open).toHaveBeenCalled());
    act(() => plaid.last().onSuccess('public-ignored', {}));

    await waitFor(() => expect(bank(/capital one/i)).toHaveTextContent(/connected/i));
    expect(server.mutations().map((r) => [r.path, r.body])).toEqual([
      ['/api/link/plaid/token', { userId: 'u_alex', connectionId: 'conn_capone' }],
      ['/api/connections/conn_capone/reauth-complete', { userId: 'u_alex' }],
    ]);
  });
});

describe('returning from an OAuth bank', () => {
  it('reopens Plaid with the saved link token and finishes linking', async () => {
    const plaid = fakePlaid();
    sessionStorage.setItem('financeApp.plaidLink', JSON.stringify({ linkToken: 'link-oauth-1', connectionId: null, userId: 'u_alex' }));
    window.history.replaceState(null, '', '/?oauth_state_id=state-123');

    const server = await renderApp({ 'POST /api/link/plaid/exchange': { connectionId: 'conn_new' } });

    await waitFor(() => expect(plaid.open).toHaveBeenCalled());
    expect(plaid.last()).toMatchObject({ token: 'link-oauth-1', receivedRedirectUri: 'http://localhost:3000/?oauth_state_id=state-123' });

    act(() => plaid.last().onSuccess('public-oauth', {}));
    await waitFor(() => expect(server.mutations()).toHaveLength(1));
    expect(server.mutations()[0]).toMatchObject({ path: '/api/link/plaid/exchange', body: { userId: 'u_alex', publicToken: 'public-oauth' } });
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(sessionStorage.getItem('financeApp.plaidLink')).toBeNull();
  });

  it('opens Plaid only once under StrictMode', async () => {
    const plaid = fakePlaid();
    sessionStorage.setItem('financeApp.plaidLink', JSON.stringify({ linkToken: 'link-oauth-1', connectionId: null, userId: 'u_alex' }));
    window.history.replaceState(null, '', '/?oauth_state_id=state-123');
    fakeServer();

    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );

    await screen.findByRole('region', { name: /summary/i });
    await waitFor(() => expect(plaid.open).toHaveBeenCalled());
    expect(plaid.configs).toHaveLength(1);
  });

  it('asks the user to start again when the saved link session is gone', async () => {
    const plaid = fakePlaid();
    window.history.replaceState(null, '', '/?oauth_state_id=state-123');
    await renderApp();
    expect(await screen.findByRole('alert')).toHaveTextContent(/start again/i);
    expect(plaid.configs).toHaveLength(0);
  });

  /** Opens the dashboard the way a bank's redirect does, with the link it belongs to still saved. */
  async function returnToDashboard(routes: Routes = {}) {
    sessionStorage.setItem('financeApp.plaidLink', JSON.stringify({ linkToken: 'link-oauth-1', connectionId: null, userId: 'u_alex' }));
    window.history.replaceState(null, '', '/?oauth_state_id=state-123');
    await renderApp(routes);
  }

  it.each([
    ['without an error', null],
    ['with an error', { error_code: 'INSTITUTION_DOWN', display_message: 'Chase is not responding.' }],
  ])('forgets the saved link and the query string when Plaid is closed %s', async (_how, err) => {
    const plaid = fakePlaid();
    await returnToDashboard();
    await waitFor(() => expect(plaid.open).toHaveBeenCalled());

    act(() => plaid.last().onExit(err, {}));

    expect(savedLink()).toBeNull();
    expect(window.location.search).toBe('');
    if (err) expect(await screen.findByRole('alert')).toHaveTextContent(err.display_message);
    else expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the saved link and the query string when the Plaid script failed to load, so a reload can retry', async () => {
    await returnToDashboard();

    expect(await screen.findByRole('alert')).toHaveTextContent(/plaid link didn't load/i);
    expect(savedLink()).toContain('link-oauth-1');
    expect(window.location.search).toBe('?oauth_state_id=state-123');
  });

  it('starting another link drops the old bank return, so a reload cannot mix the two', async () => {
    await returnToDashboard({ 'POST /api/link/plaid/token': { linkToken: 'link-new' } });
    await screen.findByRole('alert'); // the return failed: no Plaid script

    await userEvent.click(screen.getByRole('button', { name: /connect a bank/i }));

    await waitFor(() => expect(savedLink()).toContain('link-new'));
    expect(window.location.search).toBe('');
  });
});

describe('returning from an OAuth bank during setup', () => {
  /** Opens the app at setup's accounts step, the way a bank's redirect does. */
  async function returnToSetup(routes: Routes = {}) {
    sessionStorage.setItem('financeApp.plaidLink', JSON.stringify({ linkToken: 'link-oauth-1', connectionId: null, userId: 'u_alex' }));
    window.history.replaceState(null, '', '/?oauth_state_id=state-123');
    const server = fakeServer(routes, { setupCompleted: false });
    const updateProfile = server.routes['PATCH /api/profile'] as (request: Pick<FakeRequest, 'body'>) => unknown;
    updateProfile({ body: { setupStep: 2 } });
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    await screen.findByRole('heading', { name: 'Your accounts' });
    return server;
  }

  it('explains when the Plaid script failed to load, and setup stays usable', async () => {
    await returnToSetup();

    expect(await screen.findByRole('alert')).toHaveTextContent(/plaid link didn't load/i);
    // Kept, so the reload the message asks for can still finish the link.
    expect(savedLink()).toContain('link-oauth-1');
    expect(window.location.search).toBe('?oauth_state_id=state-123');

    await userEvent.click(screen.getByRole('button', { name: /save and continue/i }));
    expect(await screen.findByRole('heading', { name: /tax location/i })).toBeInTheDocument();
  });

  it('resumes the link only once, even after leaving the step and coming back', async () => {
    const plaid = fakePlaid();
    await returnToSetup();
    await waitFor(() => expect(plaid.open).toHaveBeenCalled());
    expect(plaid.last()).toMatchObject({ token: 'link-oauth-1', receivedRedirectUri: 'http://localhost:3000/?oauth_state_id=state-123' });

    await userEvent.click(screen.getByRole('button', { name: /^back$/i }));
    await userEvent.click(await screen.findByRole('button', { name: /save and continue/i }));
    await screen.findByRole('heading', { name: 'Your accounts' });

    expect(plaid.configs).toHaveLength(1);
  });

  it('forgets the saved link and the query string when Plaid is closed', async () => {
    const plaid = fakePlaid();
    await returnToSetup();
    await waitFor(() => expect(plaid.open).toHaveBeenCalled());

    act(() => plaid.last().onExit({ error_code: 'INSTITUTION_DOWN', display_message: 'Chase is not responding.' }, {}));

    expect(await screen.findByRole('alert')).toHaveTextContent('Chase is not responding.');
    expect(savedLink()).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('starting another link drops the old bank return, so a reload cannot mix the two', async () => {
    await returnToSetup({ 'POST /api/link/plaid/token': { linkToken: 'link-new' } });
    await userEvent.click(await screen.findByRole('button', { name: /connect (a|another) bank/i }));

    await waitFor(() => expect(savedLink()).toContain('link-new'));
    expect(window.location.search).toBe('');
  });
});
