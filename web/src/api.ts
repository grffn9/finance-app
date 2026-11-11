import type { PathView, RunAccepted, RunView, SimulationForm, SimulationView } from './simulation/types';
import type { AppConfig, Connection, Debt, DebtsResponse, DebtTermsInput, ManualDebtChanges, ManualDebtInput, User } from './types';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Parsed JSON error body, for details beyond the message (e.g. `missing` on a 422). */
    readonly body: unknown = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** The API key was rejected; the UI should ask for it again. */
export class UnauthorizedError extends ApiError {
  constructor() {
    super(401, 'That API key was not accepted.');
    this.name = 'UnauthorizedError';
  }
}

const enc = encodeURIComponent;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function createApi(apiKey: string, fetchImpl: FetchLike = (url, init) => fetch(url, init)) {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let res: Response;
    try {
      res = await fetchImpl(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new ApiError(0, "Couldn't reach the server. Is it running?");
    }

    if (res.status === 401) throw new UnauthorizedError();
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Non-JSON body (e.g. a proxy error page); fall through to the status text.
    }
    if (!res.ok) {
      const message = (data as { error?: unknown } | null)?.error;
      throw new ApiError(res.status, typeof message === 'string' ? message : `Request failed (${res.status})`, data);
    }
    return data as T;
  }

  return {
    getConfig: () => request<AppConfig>('GET', '/api/config'),
    getUsers: () => request<User[]>('GET', '/api/users'),
    getConnections: (userId: string) => request<Connection[]>('GET', `/api/users/${enc(userId)}/connections`),
    getDebts: (userId: string) => request<DebtsResponse>('GET', `/api/users/${enc(userId)}/debts`),
    saveDebtTerms: (accountId: string, userId: string, terms: DebtTermsInput) =>
      request<unknown>('PUT', `/api/accounts/${enc(accountId)}/debt-terms`, { userId, ...terms }),
    addManualDebt: (userId: string, debt: ManualDebtInput) => request<Debt>('POST', `/api/users/${enc(userId)}/manual-debts`, debt),
    updateManualDebt: (accountId: string, userId: string, changes: ManualDebtChanges) =>
      request<Debt>('PATCH', `/api/accounts/${enc(accountId)}/manual-debt`, { userId, ...changes }),
    deleteManualDebt: (accountId: string, userId: string) => request<null>('DELETE', `/api/accounts/${enc(accountId)}?userId=${enc(userId)}`),
    syncConnection: (connectionId: string, userId: string) =>
      request<{ ok: boolean }>('POST', `/api/connections/${enc(connectionId)}/sync`, { userId }),
    removeConnection: (connectionId: string, userId: string) =>
      request<null>('DELETE', `/api/connections/${enc(connectionId)}?userId=${enc(userId)}`),
    createLinkToken: (userId: string, connectionId?: string) =>
      request<{ linkToken: string }>('POST', '/api/link/plaid/token', { userId, connectionId }),
    exchangePublicToken: (userId: string, publicToken: string) =>
      request<unknown>('POST', '/api/link/plaid/exchange', { userId, publicToken }),
    getSimulation: () => request<SimulationView>('GET', '/api/simulation'),
    saveSimulationForm: (form: SimulationForm) => request<{ form: SimulationForm }>('PUT', '/api/simulation/form', form),
    runSimulation: (form: SimulationForm) => request<RunAccepted>('POST', '/api/simulation/runs', form),
    getSimulationRun: (runId: string) => request<RunView>('GET', `/api/simulation/runs/${enc(runId)}`),
    /** 404 (an ApiError) when nothing has been simulated yet. */
    getLatestSimulationRun: () => request<RunView>('GET', '/api/simulation/runs/latest'),
    /** One strategy's path through a run: the expected path (`run` null) or Monte Carlo run `run` (1 = the first). */
    getSimulationPath: (runId: string, strategyId: string, run: number | null) =>
      request<PathView>('GET', `/api/simulation/runs/${enc(runId)}/paths/${enc(strategyId)}${run === null ? '' : `?run=${run}`}`),
    completeReauth: (connectionId: string, userId: string) =>
      request<unknown>('POST', `/api/connections/${enc(connectionId)}/reauth-complete`, { userId }),
  };
}

export type Api = ReturnType<typeof createApi>;
