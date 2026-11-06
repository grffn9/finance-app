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

export const defaultRoutes = (): Routes => ({
  'GET /api/config': { plaid: { environment: 'sandbox' } },
  'GET /api/users': [{ id: 'u_alex', displayName: 'Alex' }],
  'GET /api/users/u_alex/connections': [connection()],
  'GET /api/users/u_alex/debts': debtsResponse([debt()]),
});

/** Stubs global fetch with an in-memory API. Later routes override defaults. */
export function fakeServer(routes: Routes = {}) {
  const table: Routes = { ...defaultRoutes(), ...routes };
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
    /** Requests other than the initial page loads (GETs). */
    mutations: () => requests.filter((r) => r.method !== 'GET'),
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
