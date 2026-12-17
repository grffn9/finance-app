import { vi } from 'vitest';
import { connection, debt, debtsResponse } from './fixtures';

export interface FakeRequest {
  method: string;
  url: string;
  path: string;
  body: Record<string, unknown> | null;
  authorization: string | null;
}

type Reply = { status: number; body?: unknown };
type Handler = (req: FakeRequest) => Reply | unknown;

/** Route value: either a JSON body to return with 200, or a handler. Keys are "METHOD /path" (no query). */
export type Routes = Record<string, Handler | unknown>;

export const reply = (status: number, body?: unknown): Reply => ({ status, body });
const isReply = (v: unknown): v is Reply => typeof v === 'object' && v !== null && 'status' in v && Object.keys(v).every((k) => k === 'status' || k === 'body');

/** A person the fake server knows. Only logins in this list succeed. */
export interface FakeAccount {
  id: string;
  username: string;
  password: string;
  displayName: string;
  isAdmin: boolean;
}

export const ALEX: FakeAccount = { id: 'u_alex', username: 'alex', password: 'alex-password', displayName: 'Alex', isAdmin: true };
export const SAM: FakeAccount = { id: 'u_sam', username: 'sam', password: 'sam-password', displayName: 'Sam', isAdmin: false };

export interface FakeServerOptions {
  /** Who is signed in when the test starts (like a browser that already has a session cookie). Default: Alex, an admin. null = nobody. */
  signedInAs?: FakeAccount | null;
  /** People who can log in. Default: Alex (admin) and Sam. */
  accounts?: FakeAccount[];
}

const publicUser = (a: FakeAccount) => ({ id: a.id, username: a.username, displayName: a.displayName, isAdmin: a.isAdmin });

export const defaultRoutes = (): Routes => ({
  'GET /api/config': { plaid: { environment: 'sandbox' } },
  'GET /api/users': [{ id: 'u_alex', displayName: 'Alex' }],
  'GET /api/users/u_alex/connections': [connection()],
  'GET /api/users/u_alex/debts': debtsResponse([debt()]),
  // The household view: the signed-in member's records plus what others shared.
  'GET /api/connections': [connection()],
  'GET /api/debts': debtsResponse([debt()]),
});

/**
 * Stubs global fetch with an in-memory API, including the server's login session: who is signed in
 * lives here, not in the browser, so unmounting and re-rendering the app behaves like a page reload.
 * Every /api route except login and logout answers 401 while nobody is signed in. Later routes
 * override the defaults.
 */
export function fakeServer(routes: Routes = {}, options: FakeServerOptions = {}) {
  const accounts = [...(options.accounts ?? [ALEX, SAM])];
  const session = { user: options.signedInAs === undefined ? (accounts[0] ?? null) : options.signedInAs };
  const table: Routes = { ...defaultRoutes(), ...authRoutes(session, accounts), ...routes };
  const requests: FakeRequest[] = [];

  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const path = url.split('?')[0]!;
    const req: FakeRequest = {
      method,
      url,
      path,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
      authorization: new Headers(init.headers).get('Authorization'),
    };
    requests.push(req);

    const open = path === '/api/auth/login' || path === '/api/auth/logout';
    if (path.startsWith('/api/') && !open && !session.user) return json(401, { error: 'Unauthorized' });

    const route = table[`${method} ${path}`];
    if (route === undefined) return json(404, { error: `No fake route for ${method} ${path}` });
    const out = typeof route === 'function' ? await (route as Handler)(req) : route;
    if (isReply(out)) return json(out.status, out.body);
    return json(200, out);
  });
  vi.stubGlobal('fetch', fetch);

  return {
    routes: table,
    requests,
    /** Who the server thinks is signed in. */
    session,
    accounts,
    /** Requests other than the initial page loads (GETs). */
    mutations: () => requests.filter((r) => r.method !== 'GET'),
  };
}

function authRoutes(session: { user: FakeAccount | null }, accounts: FakeAccount[]): Routes {
  const adminOnly = (then: Handler): Handler => (req) => (session.user?.isAdmin ? then(req) : reply(403, { error: 'Only an admin can do that' }));
  return {
    'POST /api/auth/login': (req: FakeRequest) => {
      const found = accounts.find((a) => a.username === String(req.body?.username ?? '').toLowerCase() && a.password === req.body?.password);
      if (!found) return reply(401, { error: 'Incorrect username or password' });
      session.user = found;
      return { user: publicUser(found), token: 'fake-session-token', expiresAt: '2026-12-05T12:00:00.000Z' };
    },
    'GET /api/auth/me': () => ({ user: session.user ? publicUser(session.user) : null }),
    'POST /api/auth/logout': () => {
      session.user = null;
      return reply(204);
    },
    'GET /api/members': adminOnly(() => accounts.map((a) => ({ ...publicUser(a), createdAt: '2026-01-01T00:00:00.000Z' }))),
    'POST /api/members': adminOnly((req) => {
      const { username, password, displayName, isAdmin } = req.body as { username: string; password: string; displayName?: string; isAdmin?: boolean };
      if (accounts.some((a) => a.username === username.toLowerCase())) return reply(409, { error: 'That username is already taken' });
      const created: FakeAccount = { id: `u_${username}`, username: username.toLowerCase(), password, displayName: displayName || username, isAdmin: isAdmin ?? false };
      accounts.push(created);
      return reply(201, { ...publicUser(created), createdAt: '2026-11-05T12:00:00.000Z' });
    }),
  };
}

function json(status: number, body: unknown) {
  return new Response(status === 204 || body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A promise you resolve by hand, to hold a fake API response open. */
export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
