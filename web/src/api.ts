import type { PathView, RunAccepted, RunView, SimulationForm, SimulationView } from './simulation/types';
import type {
  AppConfig, CategorizationInput, CategorizationRule, CategorizationRuleChanges, CategorizationRuleInput, CategoryTarget, CategoryTargetChanges, CanIBuyResponse, CategoryTargetInput, Connection, Debt, DebtEditInput, DebtsResponse, FinancialProfileUpdate, ManualAssetAccount, ManualAssetAccountChanges, ManualAssetAccountInput, ManualDebtChanges, ManualDebtInput, ManualTransactionInput, Member, DebtLinkRule, DebtLinkRuleChanges, DebtLinkRuleFromLink, DebtLinkRuleInput, NewMember, PayoffPlanView, PayoffSettings, ProfileData, RecurringBill, RecurringBillChanges, RecurringBillInput, RecurringSuggestion, Scope, SessionUser, SharingResult, SpendingSummaryResponse, Transaction, User,
  HouseholdPlanResponse, PlanBonusChanges, PlanBonusInput, PlanFundChanges, PlanFundEntryInput, PlanFundInput, PlanIncomeChanges, PlanIncomeInput, PlanSettingsChanges, WhatIfInput, WhatIfResult,
} from './types';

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

/** The server doesn't know who is asking (no session, or it ended); the UI should show the login form. */
export class UnauthorizedError extends ApiError {
  constructor(message = 'Please log in.') {
    super(401, message);
    this.name = 'UnauthorizedError';
  }
}

const enc = encodeURIComponent;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Same-origin browsers use their HTTP-only session cookie. Remote clients use a bearer token.
 */
export function createApi(token: string | null = null, fetchImpl: FetchLike = (url, init) => fetch(url, init), baseUrl = '') {
  const sameOrigin = new URL(baseUrl || '/', window.location.href).origin === window.location.origin;

  async function request<T>(method: string, path: string, body?: unknown, options?: Pick<RequestInit, 'keepalive'>): Promise<T> {
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    // Asks Cloudflare Access (see docs/hosting.md) for a 401 once its sign-in expires, instead of a redirect that
    // fetch can't follow. Not sent to another origin, whose CORS rules wouldn't allow the header.
    if (sameOrigin) headers['X-Requested-With'] = 'XMLHttpRequest';

    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, { ...options, method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new ApiError(0, "Couldn't reach the server. Is it running?");
    }

    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Non-JSON body (e.g. a proxy error page); fall through to the status text.
    }
    if (res.status === 401) {
      const message = (data as { error?: unknown } | null)?.error;
      if (typeof message === 'string') throw new UnauthorizedError(message);
      // This server always says why. A 401 without that came from Cloudflare Access in front of it: logging in here
      // wouldn't help, and only loading the page again shows Cloudflare's sign-in. Left to the person, so nothing typed is lost.
      if (sameOrigin) throw new ApiError(401, 'Your sign-in to this site has expired. Reload the page to sign in again.');
      throw new UnauthorizedError();
    }
    if (!res.ok) {
      const message = (data as { error?: unknown } | null)?.error;
      throw new ApiError(res.status, typeof message === 'string' ? message : `Request failed (${res.status})`, data);
    }
    return data as T;
  }

  const setDebtResponsibility = (accountId: string, userId: string, paidBy: string | null) =>
    request<Debt>('PUT', `/api/accounts/${enc(accountId)}/responsibility`, { userId, paidBy });

  return {
    /** 401 (an UnauthorizedError) for a wrong username or password. Returns a token for remote clients. */
    login: (username: string, password: string) =>
      request<{ user: SessionUser; token: string; expiresAt: string }>('POST', '/api/auth/login', { username, password }),
    /** The signed-in person; 401 when nobody is signed in. */
    getSession: () => request<{ user: SessionUser | null }>('GET', '/api/auth/me'),
    logout: () => request<null>('POST', '/api/auth/logout'),
    /** Admins only (403 otherwise). */
    getMembers: () => request<Member[]>('GET', '/api/members'),
    createMember: (member: NewMember) => request<Member>('POST', '/api/members', member),
    getConfig: () => request<AppConfig>('GET', '/api/config'),
    getUsers: () => request<User[]>('GET', '/api/users'),
    /** One member's banks: all of the signed-in member's own, only what they shared for anyone else. */
    getConnections: (userId: string) => request<Connection[]>('GET', `/api/users/${enc(userId)}/connections`),
    getDebts: (userId: string) => request<DebtsResponse>('GET', `/api/users/${enc(userId)}/debts`),
    /** The household view: the signed-in member's own banks plus what other members shared. */
    getHouseholdConnections: () => request<Connection[]>('GET', '/api/connections?scope=household'),
    /** The household view of debts, with a total over only those. */
    getHouseholdDebts: () => request<DebtsResponse>('GET', '/api/debts?scope=household'),
    /** Owners only: shares a whole bank (every account under it) with the household, or stops. */
    setConnectionSharing: (connectionId: string, isShared: boolean) =>
      request<SharingResult>('PATCH', `/api/connections/${enc(connectionId)}/sharing`, { isShared }),
    /** Owners only: shares one account or debt with the household, or stops. */
    setAccountSharing: (accountId: string, isShared: boolean) =>
      request<SharingResult>('PATCH', `/api/accounts/${enc(accountId)}/sharing`, { isShared }),
    /** Saves the edit form: the terms, then (only when `paidBy` is given) who else pays the debt. */
    saveDebtTerms: async (accountId: string, userId: string, { paidBy, ...terms }: DebtEditInput) => {
      await request<unknown>('PUT', `/api/accounts/${enc(accountId)}/debt-terms`, { userId, ...terms });
      if (paidBy !== undefined) await setDebtResponsibility(accountId, userId, paidBy);
    },
    /** Owners only: records who pays a debt they only cosigned, or clears it (null). */
    setDebtResponsibility,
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
    getProfile: () => request<ProfileData>('GET', '/api/profile'),
    updateProfile: (changes: FinancialProfileUpdate) => request<ProfileData>('PATCH', '/api/profile', changes),
    saveProfile: (profile: FinancialProfileUpdate) => request<ProfileData>('PUT', '/api/profile', profile),
    addProfileAccount: (account: ManualAssetAccountInput) => request<ManualAssetAccount>('POST', '/api/profile/accounts', account),
    updateProfileAccount: (accountId: string, changes: ManualAssetAccountChanges) =>
      request<ManualAssetAccount>('PATCH', `/api/profile/accounts/${enc(accountId)}`, changes),
    deleteProfileAccount: (accountId: string) => request<null>('DELETE', `/api/profile/accounts/${enc(accountId)}`),
    getSpendingSummary: (scope: Scope = 'household', asOf?: string) =>
      request<SpendingSummaryResponse>('GET', `/api/spending/summary?${new URLSearchParams({ scope, ...(asOf ? { asOf } : {}) })}`),
    createCategoryTarget: (target: CategoryTargetInput) => request<CategoryTarget>('POST', '/api/category-targets', target),
    updateCategoryTarget: (targetId: string, changes: CategoryTargetChanges) =>
      request<CategoryTarget>('PATCH', `/api/category-targets/${enc(targetId)}`, changes),
    archiveCategoryTarget: (targetId: string) => request<CategoryTarget>('POST', `/api/category-targets/${enc(targetId)}/archive`, {}),
    unarchiveCategoryTarget: (targetId: string) => request<CategoryTarget>('POST', `/api/category-targets/${enc(targetId)}/unarchive`, {}),
    setCategoryTargetSharing: (targetId: string, isShared: boolean) =>
      request<SharingResult>('PATCH', `/api/category-targets/${enc(targetId)}/sharing`, { isShared }),
    /** The signed-in member's payment plan, rebuilt from current balances on every call. */
    getPayoffPlan: (scope: Scope = 'personal') => request<PayoffPlanView>('GET', `/api/payoff-plan?scope=${enc(scope)}`),
    activatePayoffStrategy: (strategyId: string) => request<PayoffSettings>('PUT', '/api/payoff-plan/strategy', { strategyId }),
    /** Cents to use instead of the derived extra, or null to go back to the derived amount. */
    setExtraOverride: (extraOverrideCents: number | null) => request<PayoffSettings>('PUT', '/api/payoff-plan/extra', { extraOverrideCents }),
    getTransactions: (scope: Scope = 'household', limit = 200) => request<Transaction[]>('GET', `/api/transactions?scope=${enc(scope)}&limit=${limit}`),
    /** Whether a purchase on `asOf` (the local day) fits the category's remaining target and the cash left above the buffer. */
    canIBuy: (amountCents: number, categoryId: string, scope: Scope, asOf: string) =>
      request<CanIBuyResponse>('GET', `/api/spending/can-i-buy?${new URLSearchParams({ amountCents: String(amountCents), categoryId, scope, asOf })}`),
    createManualTransaction: (txn: ManualTransactionInput) => request<Transaction>('POST', '/api/transactions', txn),
    deleteManualTransaction: (transactionId: string) => request<null>('DELETE', `/api/transactions/${enc(transactionId)}`),
    setTransactionSharing: (transactionId: string, isShared: boolean) =>
      request<SharingResult>('PATCH', `/api/transactions/${enc(transactionId)}/sharing`, { isShared }),
    /** Owners only: files a synced or manual transaction under one category (null clears it), or splits it across several. */
    categorizeTransaction: (transactionId: string, categorization: CategorizationInput) =>
      request<Transaction>('PUT', `/api/transactions/${enc(transactionId)}/categorization`, categorization),
    /** The signed-in member's own merchant/description rules (never anyone else's). */
    getCategorizationRules: () => request<CategorizationRule[]>('GET', '/api/categorization-rules'),
    createCategorizationRule: (rule: CategorizationRuleInput) => request<CategorizationRule>('POST', '/api/categorization-rules', rule),
    updateCategorizationRule: (ruleId: string, changes: CategorizationRuleChanges) =>
      request<CategorizationRule>('PATCH', `/api/categorization-rules/${enc(ruleId)}`, changes),
    deleteCategorizationRule: (ruleId: string) => request<null>('DELETE', `/api/categorization-rules/${enc(ruleId)}`),
    /**
     * Owners only: links a payment to one of their debts, or unlinks it (null). On a debt added by hand
     * the payment comes off its balance; a linked payment never counts toward a category. `rule` also
     * saves a payment rule for that debt, in the same request (both are saved, or neither).
     */
    linkTransactionToDebt: (transactionId: string, debtAccountId: string | null, rule?: DebtLinkRuleFromLink) =>
      request<Transaction>('PUT', `/api/transactions/${enc(transactionId)}/debt-link`, rule ? { debtAccountId, rule } : { debtAccountId }),
    /** The signed-in member's own payment rules, which link future synced payments to a debt. */
    getDebtLinkRules: () => request<DebtLinkRule[]>('GET', '/api/debt-link-rules'),
    createDebtLinkRule: (rule: DebtLinkRuleInput) => request<DebtLinkRule>('POST', '/api/debt-link-rules', rule),
    updateDebtLinkRule: (ruleId: string, changes: DebtLinkRuleChanges) =>
      request<DebtLinkRule>('PATCH', `/api/debt-link-rules/${enc(ruleId)}`, changes),
    deleteDebtLinkRule: (ruleId: string) => request<null>('DELETE', `/api/debt-link-rules/${enc(ruleId)}`),
    /**
     * Tracked recurring bills, soonest due first, with their paid / upcoming / due / overdue status on
     * `asOf` (the local day): the signed-in member's own, plus (household) what others shared.
     * `includeDismissed` adds their own dismissed suggestions.
     */
    getRecurringBills: (scope: Scope, asOf: string, includeDismissed = false) =>
      request<RecurringBill[]>('GET', `/api/recurring?${new URLSearchParams({ scope, asOf, ...(includeDismissed ? { includeDismissed: 'true' } : {}) })}`),
    /** Marks a payee, or one of the member's own payments (`transactionId`), recurring. */
    createRecurringBill: (bill: RecurringBillInput) => request<RecurringBill>('POST', '/api/recurring', bill),
    updateRecurringBill: (seriesId: string, changes: RecurringBillChanges) => request<RecurringBill>('PATCH', `/api/recurring/${enc(seriesId)}`, changes),
    setRecurringBillSharing: (seriesId: string, isShared: boolean) =>
      request<SharingResult>('PATCH', `/api/recurring/${enc(seriesId)}/sharing`, { isShared }),
    /** Stops tracking a bill (its payments stay), or deletes a dismissal so the payee can be suggested again. */
    deleteRecurringBill: (seriesId: string) => request<null>('DELETE', `/api/recurring/${enc(seriesId)}`),
    /** Probable bills the server's deterministic rules found in the member's own payments. */
    getRecurringSuggestions: (asOf: string) => request<RecurringSuggestion[]>('GET', `/api/recurring/suggestions?asOf=${enc(asOf)}`),
    confirmRecurringSuggestion: (key: string, asOf: string) => request<RecurringBill>('POST', '/api/recurring/suggestions/confirm', { key, asOf }),
    /** That payee is never suggested again (until the dismissal is deleted). */
    dismissRecurringSuggestion: (key: string, asOf: string) =>
      request<RecurringBill>('POST', '/api/recurring/suggestions/dismiss', { key, asOf }, { keepalive: true }),
    /** The household plan (docs/household-plan.md). Someone who isn't an active member learns only whether one exists. */
    getHouseholdPlan: () => request<HouseholdPlanResponse>('GET', '/api/household-plan'),
    /** Starts the plan, or asks to join the one that exists. */
    joinHouseholdPlan: () => request<HouseholdPlanResponse>('POST', '/api/household-plan/join'),
    approvePlanMember: (userId: string) => request<HouseholdPlanResponse>('POST', `/api/household-plan/members/${enc(userId)}/approve`),
    /** Leaves the plan, takes back a request to join, or refuses someone else's. */
    removePlanMember: (userId: string) => request<null>('DELETE', `/api/household-plan/members/${enc(userId)}`),
    updateHouseholdPlan: (changes: PlanSettingsChanges) => request<HouseholdPlanResponse>('PATCH', '/api/household-plan', changes),
    createPlanIncome: (income: PlanIncomeInput) => request<HouseholdPlanResponse>('POST', '/api/household-plan/incomes', income),
    updatePlanIncome: (incomeId: string, changes: PlanIncomeChanges) =>
      request<HouseholdPlanResponse>('PATCH', `/api/household-plan/incomes/${enc(incomeId)}`, changes),
    deletePlanIncome: (incomeId: string) => request<null>('DELETE', `/api/household-plan/incomes/${enc(incomeId)}`),
    createPlanFund: (fund: PlanFundInput) => request<HouseholdPlanResponse>('POST', '/api/household-plan/funds', fund),
    updatePlanFund: (fundId: string, changes: PlanFundChanges) =>
      request<HouseholdPlanResponse>('PATCH', `/api/household-plan/funds/${enc(fundId)}`, changes),
    /** Records money put into a fund, or taken out (below 0). It moves no real money. */
    addPlanFundEntry: (fundId: string, entry: PlanFundEntryInput) =>
      request<HouseholdPlanResponse>('POST', `/api/household-plan/funds/${enc(fundId)}/entries`, entry),
    createPlanBonus: (bonus: PlanBonusInput) => request<HouseholdPlanResponse>('POST', '/api/household-plan/bonuses', bonus),
    updatePlanBonus: (bonusId: string, changes: PlanBonusChanges) =>
      request<HouseholdPlanResponse>('PATCH', `/api/household-plan/bonuses/${enc(bonusId)}`, changes),
    deletePlanBonus: (bonusId: string) => request<null>('DELETE', `/api/household-plan/bonuses/${enc(bonusId)}`),
    /** Ticks or unticks one item on the payday list of the pay period that began on `periodStart`. */
    setPaydayCheck: (periodStart: string, itemKey: string, done: boolean) =>
      request<HouseholdPlanResponse>('PUT', '/api/household-plan/payday-checks', { periodStart, itemKey, done }),
    /** Compares before and after; saves nothing. */
    runWhatIf: (input: WhatIfInput) => request<WhatIfResult>('POST', '/api/household-plan/what-if', input),
  };
}

export type Api = ReturnType<typeof createApi>;
