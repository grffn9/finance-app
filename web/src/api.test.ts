import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApi, UnauthorizedError } from './api';

const json = (status: number, body: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('api client', () => {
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

  it('throws UnauthorizedError on 401', async () => {
    const api = createApi('wrong', vi.fn(async (_url: string, _init: RequestInit) => json(401, { error: 'Unauthorized' })));
    await expect(api.getUsers()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('turns network failures into an ApiError', async () => {
    const api = createApi('k', vi.fn(async (_url: string, _init: RequestInit) => { throw new TypeError('Failed to fetch'); }));
    await expect(api.getUsers()).rejects.toMatchObject({ status: 0, message: expect.stringMatching(/reach the server/i) });
  });
});
