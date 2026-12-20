import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApi, UnauthorizedError } from './api';

const json = (status: number, body: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('api client', () => {
  it('uses a configured server base for every request', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => json(200, { user: null }));
    const api = createApi('session-token', fetch, 'https://home.example');
    await api.getSession();
    expect(fetch.mock.calls[0]![0]).toBe('https://home.example/api/auth/me');
    expect(new Headers(fetch.mock.calls[0]![1].headers).get('Authorization')).toBe('Bearer session-token');
  });
  it('sends no Authorization header by default: the browser sends its session cookie by itself', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => json(200, []));
    await createApi(null, fetch).getUsers();
    expect(new Headers(fetch.mock.calls[0]![1].headers).has('Authorization')).toBe(false);
  });

  it('logs in, reads the session, logs out and manages members', async () => {
    const user = { id: 'u1', username: 'alex', displayName: 'Alex', isAdmin: true };
    const fetch = vi.fn(async (url: string, init: RequestInit) => (url === '/api/auth/logout' ? new Response(null, { status: 204 }) : json(init.method === 'POST' ? 201 : 200, { user })));
    const api = createApi(null, fetch);

    await api.login('alex', 'secret-pass');
    await api.getSession();
    await api.logout();
    await api.getMembers();
    await api.createMember({ username: 'jamie', password: 'Jamie-pass-123!', isAdmin: false });

    expect(fetch.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
      'POST /api/auth/login',
      'GET /api/auth/me',
      'POST /api/auth/logout',
      'GET /api/members',
      'POST /api/members',
    ]);
    expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({ username: 'alex', password: 'secret-pass' });
  });

  it('turns a 401 into an UnauthorizedError that carries the server\'s message', async () => {
    const api = createApi(null, vi.fn(async (_url: string, _init: RequestInit) => json(401, { error: 'Incorrect username or password' })));
    const err = await api.login('alex', 'nope').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(err).toMatchObject({ status: 401, message: 'Incorrect username or password' });
  });

  it('asks Cloudflare Access for a 401 instead of a redirect, on its own origin only', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => json(200, []));
    const sent = () => new Headers(fetch.mock.calls.at(-1)![1].headers).get('X-Requested-With');
    await createApi(null, fetch).getUsers();
    expect(sent()).toBe('XMLHttpRequest');
    await createApi(null, fetch, window.location.origin).getUsers();
    expect(sent()).toBe('XMLHttpRequest');
    await createApi('t', fetch, 'https://home.example').getUsers();
    expect(sent()).toBeNull();
  });

  it('tells an expired Cloudflare Access session from an ended login: only a reload helps', async () => {
    const page = vi.fn(async (_url: string, _init: RequestInit) => new Response('<html>Sign in</html>', { status: 401, headers: { 'Content-Type': 'text/html' } }));
    const err = await createApi(null, page).getUsers().catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(UnauthorizedError);
    expect(err).toMatchObject({ status: 401, message: 'Your sign-in to this site has expired. Reload the page to sign in again.' });
    expect(await createApi('t', page, 'https://home.example').getUsers().catch((e: unknown) => e)).toBeInstanceOf(UnauthorizedError);
  });

  it('sends the API key as a bearer token and parses JSON', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => json(200, [{ id: 'u1', displayName: 'Alex' }]));
    const api = createApi('secret-key', fetch);

    expect(await api.getUsers()).toEqual([{ id: 'u1', displayName: 'Alex' }]);
    expect(fetch).toHaveBeenCalledWith('/api/users', expect.objectContaining({ method: 'GET' }));
    const init = fetch.mock.calls[0]![1];
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer secret-key');
  });

  it('sends JSON bodies and encodes path and query values', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => json(200, {}));
    const api = createApi('k', fetch);

    await api.saveDebtTerms('acc/1', 'u 1', { aprBps: 2799, minimumPaymentCents: null, paymentDueDay: 15 });
    await api.removeConnection('c1', 'u&1');

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('/api/accounts/acc%2F1/debt-terms');
    expect(init.method).toBe('PUT');
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({ userId: 'u 1', aprBps: 2799, minimumPaymentCents: null, paymentDueDay: 15 });
    expect(fetch.mock.calls[1]![0]).toBe('/api/connections/c1?userId=u%261');
  });

  it('handles empty (204) responses', async () => {
    const api = createApi('k', vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 })));
    await expect(api.removeConnection('c1', 'u1')).resolves.toBeNull();
  });

  it('throws an ApiError carrying the server message', async () => {
    const api = createApi('k', vi.fn(async (_url: string, _init: RequestInit) => json(502, { error: 'Bank is down' })));
    const err = await api.getUsers().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 502, message: 'Bank is down' });
  });

  it('adds, updates and deletes debts added by hand', async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => (init.method === 'DELETE' ? new Response(null, { status: 204 }) : json(200, {})));
    const api = createApi('k', fetch);

    await api.addManualDebt('u 1', { name: 'IRS plan', type: 'loan', subtype: 'other', balanceCents: 1_500_000, aprBps: 1000, minimumPaymentCents: null, paymentDueDay: 28, paymentMatch: 'IRS USATAXPYMT' });
    await api.updateManualDebt('acc/1', 'u 1', { balanceCents: 1_400_000 });
    await api.deleteManualDebt('acc/1', 'u&1');

    expect(fetch.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
      'POST /api/users/u%201/manual-debts',
      'PATCH /api/accounts/acc%2F1/manual-debt',
      'DELETE /api/accounts/acc%2F1?userId=u%261',
    ]);
    expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toMatchObject({ name: 'IRS plan', balanceCents: 1_500_000, paymentMatch: 'IRS USATAXPYMT' });
    expect(JSON.parse(fetch.mock.calls[1]![1].body as string)).toEqual({ userId: 'u 1', balanceCents: 1_400_000 });
  });

  it('loads, saves and submits the simulation form', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => json(202, { runId: 'r1', status: 'engine_not_implemented' }));
    const api = createApi('k', fetch);
    const form = { version: 1 } as never;

    await api.getSimulation();
    await api.saveSimulationForm(form);
    expect(await api.runSimulation(form)).toEqual({ runId: 'r1', status: 'engine_not_implemented' });

    expect(fetch.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
      'GET /api/simulation',
      'PUT /api/simulation/form',
      'POST /api/simulation/runs',
    ]);
    expect(JSON.parse(fetch.mock.calls[2]![1].body as string)).toEqual({ version: 1 });
  });

  it('keeps the error body so callers can read details like missing answers', async () => {
    const missing = [{ path: 'taxes.state', label: 'State' }];
    const api = createApi('k', vi.fn(async (_url: string, _init: RequestInit) => json(422, { error: 'Some required answers are missing.', missing })));
    const err = await api.runSimulation({} as never).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 422, message: 'Some required answers are missing.', body: { missing } });
  });

  it('throws UnauthorizedError on 401', async () => {
    const api = createApi('wrong', vi.fn(async (_url: string, _init: RequestInit) => json(401, { error: 'Unauthorized' })));
    await expect(api.getUsers()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('turns network failures into an ApiError', async () => {
    const api = createApi('k', vi.fn(async (_url: string, _init: RequestInit) => { throw new TypeError('Failed to fetch'); }));
    await expect(api.getUsers()).rejects.toMatchObject({ status: 0, message: expect.stringMatching(/reach the server/i) });
  });
});
