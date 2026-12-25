import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { type FakeRequest, fakeServer } from './test/fakeServer';
import { connection } from './test/fixtures';
import { renderApp } from './test/renderApp';

// Finishing a link where plaid.test.tsx doesn't: during setup, and a reconnect that left for the bank's own page.

interface LinkConfig {
  onSuccess: (publicToken: string, metadata: unknown) => void;
}

function fakePlaid() {
  const create = vi.fn((_config: LinkConfig) => ({ open: vi.fn() }));
  vi.stubGlobal('Plaid', { create });
  return create;
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('Finishing a bank link', () => {
  it('saves a bank connected during setup and lists it', async () => {
    const create = fakePlaid();
    let linked = false;
    const server = fakeServer(
      {
        'POST /api/link/plaid/token': { linkToken: 'link-1' },
        'POST /api/link/plaid/exchange': () => {
          linked = true;
          return { connectionId: 'conn_new' };
        },
        'GET /api/users/u_alex/connections': () => (linked ? [connection({ id: 'conn_new', institutionName: 'Chase' })] : []),
      },
      { setupCompleted: false },
    );
    const updateProfile = server.routes['PATCH /api/profile'] as (request: Pick<FakeRequest, 'body'>) => unknown;
    updateProfile({ body: { setupStep: 2 } });
    render(<App />);

    await userEvent.click(await screen.findByRole('button', { name: /connect (a|another) bank/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(screen.queryByText(/chase/i)).not.toBeInTheDocument();
    act(() => create.mock.calls[0]?.[0].onSuccess('public-setup', {}));

    expect((await screen.findAllByText(/chase/i)).length).toBeGreaterThan(0);
    expect(server.mutations().map((r) => [r.path, r.body])).toEqual([
      ['/api/link/plaid/token', { userId: 'u_alex' }],
      ['/api/link/plaid/exchange', { userId: 'u_alex', publicToken: 'public-setup' }],
    ]);
    expect(sessionStorage.getItem('financeApp.plaidLink')).toBeNull();
  });

  it('re-authenticates the existing bank when a reconnect returns from an OAuth bank', async () => {
    const create = fakePlaid();
    sessionStorage.setItem('financeApp.plaidLink', JSON.stringify({ linkToken: 'link-1', connectionId: 'conn_capone', userId: 'u_alex' }));
    window.history.replaceState(null, '', '/?oauth_state_id=state-123');
    const server = await renderApp({ 'POST /api/connections/conn_capone/reauth-complete': { ok: true } });
    await waitFor(() => expect(create).toHaveBeenCalled());

    act(() => create.mock.calls[0]?.[0].onSuccess('public-ignored', {}));

    await waitFor(() =>
      expect(server.mutations().map((r) => [r.path, r.body])).toEqual([['/api/connections/conn_capone/reauth-complete', { userId: 'u_alex' }]]),
    );
    expect(window.location.search).toBe('');
  });
});
