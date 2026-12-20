import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { SAM, deferred, fakeServer, ALEX, type FakeRequest } from './test/fakeServer';
import { debt, debtsResponse } from './test/fixtures';
import type { CategoryTarget, Transaction } from './types';

const serverUrl = 'http://home.example:3000';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 5, 12, 0));
});

async function signIn() {
  await userEvent.type(await screen.findByLabelText('Server URL'), `${serverUrl}/`);
  await userEvent.type(screen.getByLabelText('Username'), 'sam');
  await userEvent.type(screen.getByLabelText('Password'), 'sam-password');
  await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
  await screen.findByRole('heading', { name: 'Home' });
}

describe('login on the website its server sent', () => {
  beforeEach(() => {
    const mark = document.createElement('meta');
    mark.name = 'finance-app-server';
    document.head.append(mark);
    return () => mark.remove();
  });

  it.each([['desktop', 1280], ['phone', 390]])('does not ask for a server address on a %s, and ignores one saved earlier', async (_size, width) => {
    vi.stubGlobal('innerWidth', width);
    localStorage.setItem('financeApp.serverUrl', 'http://old.example');
    localStorage.setItem('financeApp.activeConnection', JSON.stringify({ serverUrl: 'http://old.example', token: 'old-session' }));
    const server = fakeServer({}, { signedInAs: null });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Username'), 'sam');
    expect(screen.queryByLabelText('Server URL')).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Password'), 'sam-password');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    await screen.findByRole('button', { name: 'Log out' });
    expect(server.requests.every((r) => r.authorization === null && r.url.startsWith('/api/'))).toBe(true);
    expect(JSON.parse(localStorage.getItem('financeApp.activeConnection')!)).toEqual({ serverUrl: '', token: null });
  });
});

describe('remote mobile home', () => {
  it('keeps a new server address but drops an old token when sign-in fails', async () => {
    localStorage.setItem('financeApp.serverUrl', 'http://old.example');
    localStorage.setItem('financeApp.activeConnection', JSON.stringify({ serverUrl: 'http://old.example', token: 'old-session' }));
    fakeServer({}, { signedInAs: null });
    render(<App />);
    const address = await screen.findByLabelText('Server URL');
    await userEvent.clear(address);
    await userEvent.type(address, serverUrl);
    await userEvent.type(screen.getByLabelText('Username'), 'sam');
    await userEvent.type(screen.getByLabelText('Password'), 'wrong');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/incorrect username or password/i);
    expect(localStorage.getItem('financeApp.serverUrl')).toBe(serverUrl);
    expect(localStorage.getItem('financeApp.activeConnection')).toBeNull();
  });

  it('saves the server URL and bearer token, restores them on reload, and clears the token on logout', async () => {
    const server = fakeServer({}, { signedInAs: null, setupCompleted: false });
    const first = render(<App />);
    await signIn();
    expect(server.requests.some((r) => r.path === '/api/profile')).toBe(false);
    expect(localStorage.getItem('financeApp.serverUrl')).toBe(serverUrl);
    expect(JSON.parse(localStorage.getItem('financeApp.activeConnection')!)).toEqual({ serverUrl, token: 'fake-session-token' });
    expect(server.requests.filter((r) => r.path !== '/api/auth/me' || r.authorization).every((r) => r.url.startsWith(`${serverUrl}/api/`))).toBe(true);
    expect(server.requests.filter((r) => r.path !== '/api/auth/login' && r.url.startsWith(serverUrl)).every((r) => r.authorization === 'Bearer fake-session-token')).toBe(true);

    first.unmount();
    render(<App />);
    await screen.findByRole('heading', { name: 'Home' });
    expect(server.requests.filter((r) => r.path === '/api/auth/login')).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    expect(screen.getByLabelText('Server URL')).toHaveValue(serverUrl);
    expect(localStorage.getItem('financeApp.activeConnection')).toBeNull();
    expect(server.requests.find((r) => r.path === '/api/auth/logout')?.authorization).toBe('Bearer fake-session-token');
  });

  it('opens the mobile home with a same-origin server even before profile setup is complete', async () => {
    vi.stubGlobal('innerWidth', 390);
    const server = fakeServer({}, { signedInAs: null, setupCompleted: false });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Server URL'), window.location.origin);
    await userEvent.type(screen.getByLabelText('Username'), 'sam');
    await userEvent.type(screen.getByLabelText('Password'), 'sam-password');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /setup|welcome/i })).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Budget progress' })).toBeInTheDocument();
    expect(server.requests.some((r) => r.path === '/api/profile')).toBe(false);
    expect(JSON.parse(localStorage.getItem('financeApp.activeConnection')!)).toEqual({ serverUrl: window.location.origin, token: null });
  });

  it('uses same-origin cookies when the server field is blank on a phone', async () => {
    vi.stubGlobal('innerWidth', 390);
    const server = fakeServer({}, { signedInAs: null });
    render(<App />);
    await screen.findByLabelText('Server URL');
    await userEvent.type(screen.getByLabelText('Username'), 'sam');
    await userEvent.type(screen.getByLabelText('Password'), 'sam-password');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument();
    expect(server.requests.every((r) => r.authorization === null && r.url.startsWith('/api/'))).toBe(true);
    expect(JSON.parse(localStorage.getItem('financeApp.activeConnection')!)).toEqual({ serverUrl: '', token: null });
  });

  it('keeps URL and token paired when tabs finish logging in to different servers out of order', async () => {
    const firstGrant = deferred<unknown>();
    const secondGrant = deferred<unknown>();
    let server: ReturnType<typeof fakeServer>;
    server = fakeServer({
      'POST /api/auth/login': async (req: FakeRequest) => {
        const grant = await (req.url.startsWith('http://first.example') ? firstGrant.promise : secondGrant.promise);
        server.session.user = SAM;
        return grant;
      },
    }, { signedInAs: null });
    const first = render(<App />);
    const second = render(<App />);
    const loginIn = async (container: HTMLElement, address: string) => {
      const form = within(container);
      await userEvent.type(await form.findByLabelText('Server URL'), address);
      await userEvent.type(form.getByLabelText('Username'), 'sam');
      await userEvent.type(form.getByLabelText('Password'), 'sam-password');
      await userEvent.click(form.getByRole('button', { name: 'Log in' }));
    };
    await loginIn(first.container, 'http://first.example');
    await loginIn(second.container, 'http://second.example');
    const grant = (token: string) => ({ user: { id: SAM.id, username: SAM.username, displayName: SAM.displayName, isAdmin: false }, token, expiresAt: '2026-12-05T12:00:00.000Z' });
    await act(async () => secondGrant.resolve(grant('second-token')));
    await within(second.container).findByRole('heading', { name: 'Home' });
    await act(async () => firstGrant.resolve(grant('first-token')));
    await within(first.container).findByRole('heading', { name: 'Home' });
    expect(JSON.parse(localStorage.getItem('financeApp.activeConnection')!)).toEqual({ serverUrl: 'http://first.example', token: 'first-token' });

    first.unmount();
    second.unmount();
    render(<App />);
    await screen.findByRole('heading', { name: 'Home' });
    const restored = server.requests.filter((r) => r.path === '/api/auth/me').at(-1)!;
    expect(restored.url).toBe('http://first.example/api/auth/me');
    expect(restored.authorization).toBe('Bearer first-token');
  });

  it('restores a cookie login that finishes after another tab signs in remotely', async () => {
    const cookieGrant = deferred<unknown>();
    const remoteGrant = deferred<unknown>();
    let server: ReturnType<typeof fakeServer>;
    server = fakeServer({
      'POST /api/auth/login': async (req: FakeRequest) => {
        const grant = await (req.url.startsWith('/api/') ? cookieGrant.promise : remoteGrant.promise);
        server.session.user = SAM;
        return grant;
      },
    }, { signedInAs: null });
    const cookieTab = render(<App />);
    const remoteTab = render(<App />);
    await within(cookieTab.container).findByLabelText('Server URL');
    await userEvent.type(within(cookieTab.container).getByLabelText('Username'), 'sam');
    await userEvent.type(within(cookieTab.container).getByLabelText('Password'), 'sam-password');
    await userEvent.click(within(cookieTab.container).getByRole('button', { name: 'Log in' }));
    await userEvent.type(await within(remoteTab.container).findByLabelText('Server URL'), serverUrl);
    await userEvent.type(within(remoteTab.container).getByLabelText('Username'), 'sam');
    await userEvent.type(within(remoteTab.container).getByLabelText('Password'), 'sam-password');
    await userEvent.click(within(remoteTab.container).getByRole('button', { name: 'Log in' }));

    const grant = (token: string) => ({ user: { id: SAM.id, username: SAM.username, displayName: SAM.displayName, isAdmin: false }, token, expiresAt: '2026-12-05T12:00:00.000Z' });
    await act(async () => remoteGrant.resolve(grant('remote-token')));
    await within(remoteTab.container).findByRole('heading', { name: 'Home' });
    await act(async () => cookieGrant.resolve(grant('cookie-token')));
    await within(cookieTab.container).findByText(/signed in as sam/i);
    expect(localStorage.getItem('financeApp.serverUrl')).toBe(serverUrl);
    expect(JSON.parse(localStorage.getItem('financeApp.activeConnection')!)).toEqual({ serverUrl: '', token: null });

    cookieTab.unmount();
    remoteTab.unmount();
    render(<App />);
    await screen.findByText(/signed in as sam/i);
    const restored = server.requests.filter((r) => r.path === '/api/auth/me').at(-1)!;
    expect(restored.url).toBe('/api/auth/me');
    expect(restored.authorization).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    expect(localStorage.getItem('financeApp.activeConnection')).toBeNull();
  });

  it('stays signed out on reload after logging out of a remote login that another tab\'s cookie login overtook', async () => {
    const remoteGrant = deferred();
    const cookieGrant = deferred();
    // The fake's session is the same-origin cookie. The remote server only hands out bearer tokens.
    let server: ReturnType<typeof fakeServer>;
    server = fakeServer({
      'POST /api/auth/login': async (req: FakeRequest) => {
        if (req.url.startsWith('/api/')) {
          await cookieGrant.promise;
          server.session.user = ALEX;
          return { user: { id: ALEX.id, username: ALEX.username, displayName: ALEX.displayName, isAdmin: true }, token: 'alex-cookie-token', expiresAt: '2026-12-05T12:00:00.000Z' };
        }
        await remoteGrant.promise;
        return { user: { id: SAM.id, username: SAM.username, displayName: SAM.displayName, isAdmin: false }, token: 'sam-remote-token', expiresAt: '2026-12-05T12:00:00.000Z' };
      },
      'POST /api/auth/logout': (req: FakeRequest) => {
        if (req.url.startsWith('/api/')) server.session.user = null;
        return null;
      },
    }, { signedInAs: null });
    const tabA = render(<App />);
    const tabB = render(<App />);

    // Tab A starts a remote login; tab B then submits with the Server URL left blank.
    const a = within(tabA.container);
    await userEvent.type(await a.findByLabelText('Server URL'), serverUrl);
    await userEvent.type(a.getByLabelText('Username'), 'sam');
    await userEvent.type(a.getByLabelText('Password'), 'sam-password');
    await userEvent.click(a.getByRole('button', { name: 'Log in' }));
    const b = within(tabB.container);
    await b.findByLabelText('Server URL');
    await userEvent.type(b.getByLabelText('Username'), 'alex');
    await userEvent.type(b.getByLabelText('Password'), 'alex-password');
    await userEvent.click(b.getByRole('button', { name: 'Log in' }));

    // B finishes first, A last: the saved server URL is B's blank one, the active connection is A's.
    await act(async () => cookieGrant.resolve());
    await b.findByText(/signed in as alex/i);
    await act(async () => remoteGrant.resolve());
    await a.findByRole('heading', { name: 'Home' });
    expect(localStorage.getItem('financeApp.serverUrl')).toBe('');
    expect(JSON.parse(localStorage.getItem('financeApp.activeConnection')!)).toEqual({ serverUrl, token: 'sam-remote-token' });

    await userEvent.click(a.getByRole('button', { name: 'Log out' }));
    await a.findByLabelText('Password');
    expect(server.requests.find((r) => r.path === '/api/auth/logout')?.url).toBe(`${serverUrl}/api/auth/logout`);
    expect(server.session.user).toBe(ALEX); // B's cookie is still good on the same-origin server

    tabA.unmount();
    const requestsBeforeReload = server.requests.length;
    const reloaded = within(render(<App />).container);
    expect(await reloaded.findByLabelText('Password')).toBeInTheDocument();
    await act(async () => {});
    expect(server.requests.slice(requestsBeforeReload).filter((r) => r.path === '/api/auth/me')).toEqual([]);
    expect(server.requests.slice(requestsBeforeReload)).toEqual([]);
    expect(reloaded.queryByText(/signed in as alex/i)).not.toBeInTheDocument();
    expect(reloaded.queryByRole('heading', { name: 'Home' })).not.toBeInTheDocument();
    tabB.unmount();
  });

  it('keeps the signed-out flag through a failed login and clears it only when a login succeeds', async () => {
    const server = fakeServer();
    const first = render(<App />);
    await screen.findByText(/signed in as alex/i);
    await userEvent.click(screen.getByRole('button', { name: 'Log out' }));
    await screen.findByLabelText('Password');
    expect(localStorage.getItem('financeApp.signedOut')).not.toBeNull();

    // Another session cookie appearing (say, from a login elsewhere) does not sign this browser back in.
    server.session.user = ALEX;
    first.unmount();
    const second = render(<App />);
    await screen.findByLabelText('Password');
    expect(screen.queryByText(/signed in as alex/i)).not.toBeInTheDocument();
    server.session.user = null;

    await userEvent.type(screen.getByLabelText('Username'), 'sam');
    await userEvent.type(screen.getByLabelText('Password'), 'wrong');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/incorrect username or password/i);
    expect(localStorage.getItem('financeApp.signedOut')).not.toBeNull();

    await userEvent.clear(screen.getByLabelText('Password'));
    await userEvent.type(screen.getByLabelText('Password'), 'sam-password');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    await screen.findByText(/signed in as sam/i);
    expect(localStorage.getItem('financeApp.signedOut')).toBeNull();

    second.unmount();
    render(<App />);
    expect(await screen.findByText(/signed in as sam/i)).toBeInTheDocument();
  });

  it.each(['?', '#'])('normalizes a trailing empty %s before sending API requests', async (delimiter) => {
    const server = fakeServer({}, { signedInAs: null });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Server URL'), `${serverUrl}/${delimiter}`);
    await userEvent.type(screen.getByLabelText('Username'), 'sam');
    await userEvent.type(screen.getByLabelText('Password'), 'sam-password');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument();
    expect(server.requests.find((r) => r.path === '/api/auth/login')?.url).toBe(`${serverUrl}/api/auth/login`);
    expect(JSON.parse(localStorage.getItem('financeApp.activeConnection')!).serverUrl).toBe(serverUrl);
  });

  it('shows spent and remaining targets plus debt progress in personal and shared household scopes', async () => {
    const ownDebt = debt({ accountId: 'sam-card', userId: SAM.id, ownerDisplayName: 'Sam', name: 'Sam Card', balanceOwedCents: 80000 });
    const sharedDebt = debt({ accountId: 'alex-card', name: 'Shared Visa', isShared: true });
    const privateDebt = debt({ accountId: 'private-card', name: 'Private Visa' });
    const server = fakeServer({
      'GET /api/users/u_sam/debts': debtsResponse([ownDebt]),
      'GET /api/debts': debtsResponse([ownDebt, sharedDebt, privateDebt]),
    }, { signedInAs: null });
    const target = (id: string, name: string, userId: string, isShared: boolean): CategoryTarget => ({
      id, name, userId, isShared, ownerDisplayName: userId === SAM.id ? 'Sam' : 'Alex',
      cadence: 'weekly', amountCents: 10000, monthlyEquivalentCents: 43000,
      isArchived: false, archivedAt: null, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
    });
    server.targets.push(target('groceries', 'Groceries', SAM.id, false), target('shared', 'Shared Utilities', 'u_alex', true), target('private', 'Private Utilities', 'u_alex', false));
    server.transactions.push({
      id: 'shop', userId: SAM.id, accountId: null, accountName: null, currency: 'USD',
      description: 'Weekly shop', merchantName: null, category: null,
      amountCents: 7000, date: '2026-11-05', categoryTargetId: 'groceries', categoryTargetName: 'Groceries',
      splits: [], categorySource: 'user', spendingExclusion: null,
      linkedDebtAccountId: null, linkedDebtName: null, debtLinkSource: null,
      recurringSeriesId: null, recurringCadence: null,
      pending: false, isShared: false, accountShared: false, isManual: true,
    } satisfies Transaction);

    render(<App />);
    await signIn();
    expect(await screen.findByText('Groceries')).toBeInTheDocument();
    expect(screen.getByText('Remaining $30.00')).toBeInTheDocument();
    expect(screen.getByText('Spent $70.00')).toBeInTheDocument();
    expect(screen.getByText('Sam Card')).toBeInTheDocument();
    expect(screen.queryByText('Shared Utilities')).not.toBeInTheDocument();
    expect(screen.queryByText('Shared Visa')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Household' }));
    expect(await screen.findByText('Shared Utilities')).toBeInTheDocument();
    expect(screen.getByText('Shared Visa')).toBeInTheDocument();
    expect(screen.getByText('Sam Card')).toBeInTheDocument();
    expect(screen.queryByText('Private Utilities')).not.toBeInTheDocument();
    expect(screen.queryByText('Private Visa')).not.toBeInTheDocument();
    expect(server.requests.some((r) => r.url.includes('scope=personal'))).toBe(true);
    expect(server.requests.some((r) => r.url.includes('scope=household'))).toBe(true);
  });
});
