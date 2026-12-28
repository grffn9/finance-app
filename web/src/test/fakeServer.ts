import { vi } from 'vitest';
import { buildPayoffPlan, isPayoffStrategyId, reservedMinimumCents } from '../../../src/domain/payoff';
import { matchKey, RULE_FIELDS, type RuleField, spendingExclusion, splitError } from '../../../src/domain/categorization';
import { isUsd } from '../../../src/domain/currency';
import { cycleStatus, linkedPayments, paymentCents } from '../../../src/domain/debtPayments';
import {
  addCadence, billStanding, defaultToleranceCents, detectRecurring, payeeKey, payeeOf, pickSeries, RECURRING_CADENCES, type RecurringCadence,
  scheduleFromOccurrences, seriesMatches,
} from '../../../src/domain/recurring';
import { debtPaydownCapacity, isIsoCalendarDay, localIsoDay, monthlyEquivalentCents, periodBounds, spendingTotals, targetNameKey, targetPeriod } from '../../../src/domain/spending';
import { estimateMonthlyAfterTaxCents } from '../../../src/simulation/tax';
import { effectiveStateTaxBps, stateTaxRateBps } from '../../../src/simulation/taxTables';
import type { CategorizationRule, CategoryTarget, Debt, DebtLinkRule, DebtsResponse, FinancialProfile, ManualAssetAccount, ProfileData, RecurringBill, Scope, TargetCadence, Transaction } from '../types';
import { fakePlan, planRoutes } from './fakePlan';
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
  /** Whether initial accounts start with one-time setup completed. Default: true (for existing dashboard tests). */
  setupCompleted?: boolean;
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
  const profiles = new Map<string, ProfileData>();
  const completedDefault = options.setupCompleted ?? true;
  const profileFor = (userId: string): ProfileData => {
    let entry = profiles.get(userId);
    if (!entry) {
      entry = {
        profile: {
          userId,
          incomeCents: null,
          payFrequency: null,
          bonusCents: null,
          bonusMonths: [],
          taxState: null,
          taxRateOverrideBps: null,
          builtinStateTaxBps: null,
          effectiveStateTaxBps: null,
          setupStep: 0,
          setupCompletedAt: completedDefault ? '2026-01-01T00:00:00.000Z' : null,
        },
        accounts: [],
      };
      profiles.set(userId, entry);
    }
    return entry;
  };
  const targets: CategoryTarget[] = [];
  const transactions: Transaction[] = [];
  const rules: CategorizationRule[] = [];
  const debtLinkRules: DebtLinkRule[] = [];
  const payoffPlans = new Map<string, FakePayoffSettings>();
  const bills: FakeBill[] = [];
  const plan = fakePlan();
  const spending = spendingRoutes(session, profileFor, targets, transactions, () => table);
  const recurring = recurringRoutes(session, accounts, transactions, bills, spending);
  const table: Routes = {
    ...defaultRoutes(), ...authRoutes(session, accounts), ...profileRoutes(session, profileFor),
    ...spending,
    ...categorizationRoutes(session, targets, transactions, rules),
    ...debtLinkRoutes(session, transactions, debtLinkRules, () => table),
    ...responsibilityRoutes(session, () => table),
    ...payoffRoutes(session, profileFor, targets, payoffPlans, () => table), ...recurring.routes, ...planRoutes(session, plan), ...routes,
  };
  const requests: FakeRequest[] = [];

  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const path = new URL(url, window.location.href).pathname;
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

    const exact = table[`${method} ${path}`];
    const param = exact === undefined ? path.match(/^\/api\/(profile\/accounts|accounts|category-targets|transactions|categorization-rules|debt-link-rules|recurring|household-plan\/(?:members|incomes|funds|bonuses))\/[^/]+/) : null;
    const route = exact ?? (param ? table[`${method} /api/${param[1]}/:${param[1] === 'profile/accounts' ? 'accountId' : 'id'}${path.slice(param[0].length)}`] : undefined);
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
    profiles,
    targets,
    transactions,
    /** Every member's categorization rules (the routes only ever show the signed-in member's own). */
    rules,
    /** Every member's payment rules that link synced payments to a debt (the routes show only the signed-in member's own). */
    debtLinkRules,
    /** Each member's stored Debt Payoff strategy and extra override. */
    payoffPlans,
    /** Every member's recurring bills and dismissed suggestions (the routes show only what the signed-in member may see). */
    bills,
    /** The household plan (`view` is null until someone starts one). */
    plan,
    /** What a bank sync does to bills: links each posted payment that matches its owner's bill and moves that bill's due date. */
    syncBills: recurring.sync,
    /** Requests other than the initial page loads (GETs). */
    mutations: () => requests.filter((r) => r.method !== 'GET'),
  };
}

function profileRoutes(session: { user: FakeAccount | null }, profileFor: (userId: string) => ProfileData): Routes {
  let seq = 1;
  const update: Handler = (req) => {
    const data = profileFor(session.user!.id);
    const b = req.body ?? {};
    const p: FinancialProfile = { ...data.profile };
    if ('incomeCents' in b) p.incomeCents = (b.incomeCents as number | null) ?? null;
    if ('payFrequency' in b) p.payFrequency = (b.payFrequency as FinancialProfile['payFrequency']) ?? null;
    if ('bonusCents' in b) p.bonusCents = (b.bonusCents as number | null) ?? null;
    if ('bonusMonths' in b) p.bonusMonths = Array.isArray(b.bonusMonths) ? (b.bonusMonths as number[]) : [];
    if ('taxState' in b) p.taxState = typeof b.taxState === 'string' ? b.taxState.toUpperCase() : null;
    if ('taxRateOverrideBps' in b) p.taxRateOverrideBps = (b.taxRateOverrideBps as number | null) ?? null;
    if (typeof b.setupStep === 'number') p.setupStep = b.setupStep;
    if (b.completeSetup) p.setupCompletedAt = p.setupCompletedAt ?? '2026-11-05T12:00:00.000Z';
    p.builtinStateTaxBps = stateTaxRateBps(p.taxState);
    p.effectiveStateTaxBps = effectiveStateTaxBps(p.taxState, p.taxRateOverrideBps);
    data.profile = p;
    return { profile: { ...p }, accounts: [...data.accounts] };
  };
  return {
    'GET /api/profile': () => {
      const data = profileFor(session.user!.id);
      return { profile: { ...data.profile }, accounts: [...data.accounts] };
    },
    'PATCH /api/profile': update,
    'PUT /api/profile': update,
    'POST /api/profile/accounts': (req: FakeRequest) => {
      const data = profileFor(session.user!.id);
      const b = req.body ?? {};
      const created: ManualAssetAccount = {
        id: `asset_${seq++}`,
        userId: session.user!.id,
        name: String(b.name ?? ''),
        kind: b.kind as ManualAssetAccount['kind'],
        subtype: (b.subtype as ManualAssetAccount['subtype']) ?? null,
        balanceCents: Number(b.balanceCents ?? 0),
        createdAt: '2026-11-05T12:00:00.000Z',
        updatedAt: '2026-11-05T12:00:00.000Z',
      };
      data.accounts.push(created);
      return reply(201, created);
    },
    'PATCH /api/profile/accounts/:accountId': (req: FakeRequest) => {
      const data = profileFor(session.user!.id);
      const id = req.path.split('/').pop()!;
      const idx = data.accounts.findIndex((a) => a.id === id);
      if (idx === -1) return reply(404, { error: 'Account not found' });
      const b = req.body ?? {};
      const prev = data.accounts[idx]!;
      const next: ManualAssetAccount = {
        ...prev,
        ...(b.name !== undefined ? { name: String(b.name) } : {}),
        ...(b.kind !== undefined ? { kind: b.kind as ManualAssetAccount['kind'] } : {}),
        ...(b.subtype !== undefined ? { subtype: (b.subtype as ManualAssetAccount['subtype']) ?? null } : {}),
        ...(b.balanceCents !== undefined ? { balanceCents: Number(b.balanceCents) } : {}),
      };
      data.accounts[idx] = next;
      return next;
    },
    'DELETE /api/profile/accounts/:accountId': (req: FakeRequest) => {
      const data = profileFor(session.user!.id);
      const id = req.path.split('/').pop()!;
      const before = data.accounts.length;
      data.accounts = data.accounts.filter((a) => a.id !== id);
      return data.accounts.length < before ? reply(204) : reply(404, { error: 'Account not found' });
    },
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

function spendingRoutes(
  session: { user: FakeAccount | null },
  profileFor: (userId: string) => ProfileData,
  targets: CategoryTarget[],
  transactions: Transaction[],
  getTable: () => Routes,
): Routes {
  let seq = 1;
  const NOW = '2026-12-17T12:00:00.000Z';
  const me = () => session.user!;
  const query = (req: FakeRequest) => new URLSearchParams(req.url.split('?')[1] ?? '');
  const scopeOf = (req: FakeRequest): Scope => (query(req).get('scope') === 'personal' ? 'personal' : 'household');
  const idOf = (req: FakeRequest) => req.path.split('/')[3]!;
  const sees = (r: { userId: string; isShared: boolean; accountShared?: boolean }, scope: Scope = 'household') =>
    r.userId === me().id || (scope === 'household' && (r.isShared || Boolean(r.accountShared)));
  /** Only the owner changes a target; others get a 404 (can't see it) or 403 (shared with them). */
  const owned = (req: FakeRequest, then: (t: CategoryTarget) => unknown) => {
    const t = targets.find((x) => x.id === idOf(req));
    if (!t || !sees(t)) return reply(404, { error: 'Category target not found' });
    return t.userId === me().id ? then(t) : reply(403, { error: 'Only its owner can change this category target' });
  };
  /** Like the server's unique (userId, activeNameKey) index: one active target per name per owner. */
  const duplicate = (t: Pick<CategoryTarget, 'userId' | 'name'>, exceptId?: string) =>
    targets.some((x) => x.userId === t.userId && x.id !== exceptId && !x.isArchived && targetNameKey(x.name) === targetNameKey(t.name))
      ? reply(409, { error: `An active target named "${t.name}" already exists` })
      : null;
  const archive = (isArchived: boolean) => (req: FakeRequest) =>
    owned(req, (t) => (!isArchived && duplicate(t, t.id)) || Object.assign(t, { isArchived, archivedAt: isArchived ? NOW : null }));
  /** Like RecordsService: a purchase shows its target only to viewers who may read that target. */
  const txView = (tx: Transaction): Transaction => {
    const t = targets.find((x) => x.id === tx.categoryTargetId);
    const show = t !== undefined && sees(t);
    const splits = tx.splits.map((line) => {
      const lt = targets.find((x) => x.id === line.categoryTargetId);
      const visible = lt !== undefined && sees(lt);
      return { categoryTargetId: visible ? lt.id : null, categoryTargetName: visible ? lt.name : null, amountCents: line.amountCents };
    });
    return { ...tx, categoryTargetId: show ? t.id : null, categoryTargetName: show ? t.name : null, splits };
  };

  return {
    'POST /api/category-targets': (req: FakeRequest) => {
      const b = req.body ?? {};
      const name = String(b.name ?? '').trim();
      const cadence = (b.cadence === 'weekly' ? 'weekly' : 'monthly') as TargetCadence;
      const amountCents = Number(b.amountCents ?? 0);
      const created: CategoryTarget = {
        id: `ct_${seq++}`, userId: me().id, ownerDisplayName: me().displayName, name, cadence, amountCents,
        monthlyEquivalentCents: monthlyEquivalentCents(cadence, amountCents), isArchived: false, archivedAt: null,
        isShared: Boolean(b.isShared), createdAt: NOW, updatedAt: NOW,
      };
      return duplicate(created) ?? (targets.push(created), reply(201, created));
    },
    'PATCH /api/category-targets/:id': (req: FakeRequest) =>
      owned(req, (t) => {
        const { name, cadence, amountCents, isShared } = (req.body ?? {}) as Partial<CategoryTarget>;
        const next = { ...t, ...(name === undefined ? {} : { name: name.trim() }), ...(cadence && { cadence }), ...(amountCents === undefined ? {} : { amountCents }), ...(isShared === undefined ? {} : { isShared }) };
        if (!next.isArchived && duplicate(next, t.id)) return duplicate(next, t.id);
        return { ...Object.assign(t, next, { monthlyEquivalentCents: monthlyEquivalentCents(next.cadence, next.amountCents), updatedAt: NOW }) };
      }),
    'PATCH /api/category-targets/:id/sharing': (req: FakeRequest) =>
      owned(req, (t) => {
        t.isShared = req.body?.isShared === true;
        return { id: t.id, kind: 'categoryTarget', userId: t.userId, isShared: t.isShared };
      }),
    'POST /api/category-targets/:id/archive': archive(true),
    'POST /api/category-targets/:id/unarchive': archive(false),
    'GET /api/transactions': (req: FakeRequest) =>
      transactions.filter((tx) => sees(tx, scopeOf(req))).sort((a, b) => b.date.localeCompare(a.date)).map(txView),
    'POST /api/transactions': (req: FakeRequest) => {
      const b = req.body ?? {};
      const targetId = typeof b.categoryTargetId === 'string' ? b.categoryTargetId : null;
      const target = targets.find((t) => t.id === targetId && t.userId === me().id);
      if (targetId && !target) return reply(404, { error: 'Category target not found' });
      if (target?.isArchived) return reply(400, { error: 'That category target is archived; restore it first' });
      if (b.date !== undefined && !(typeof b.date === 'string' && isIsoCalendarDay(b.date))) return reply(400, { error: 'Use a real date written YYYY-MM-DD' });
      const created: Transaction = {
        id: `tx_${seq++}`, userId: me().id, accountId: null, accountName: null, amountCents: Number(b.amountCents ?? 0), currency: 'USD',
        date: typeof b.date === 'string' ? b.date : localIsoDay(), description: String(b.description ?? ''), merchantName: null,
        // Like the server: the target's name is never copied onto the purchase.
        category: typeof b.category === 'string' && b.category.trim() ? b.category.trim() : null,
        categoryTargetId: targetId, categoryTargetName: target?.name ?? null, splits: [], categorySource: target ? 'user' : null, spendingExclusion: null,
        linkedDebtAccountId: null, linkedDebtName: null, debtLinkSource: null, recurringSeriesId: null, recurringCadence: null, pending: false, isShared: Boolean(b.isShared), accountShared: false, isManual: true,
      };
      created.spendingExclusion = spendingExclusion(created);
      transactions.push(created);
      return reply(201, created);
    },
    'PATCH /api/transactions/:id/sharing': (req: FakeRequest) => {
      const tx = transactions.find((x) => x.id === idOf(req));
      if (!tx || !sees(tx)) return reply(404, { error: 'Transaction not found' });
      if (tx.userId !== me().id) return reply(403, { error: 'Only its owner can change this transaction' });
      tx.isShared = req.body?.isShared === true;
      return { id: tx.id, kind: 'transaction', userId: tx.userId, isShared: tx.isShared };
    },
    'DELETE /api/transactions/:id': async (req: FakeRequest) => {
      const tx = transactions.find((x) => x.id === idOf(req) && x.userId === me().id && x.isManual);
      if (!tx) return reply(404, { error: 'Transaction not found' });
      // Like the server: what a linked payment took off a manual debt goes back on.
      if (tx.linkedDebtAccountId !== null) await (getTable()['PUT /api/transactions/:id/debt-link'] as Handler)({ ...req, body: { debtAccountId: null } });
      transactions.splice(transactions.indexOf(tx), 1);
      return reply(204);
    },
    'GET /api/spending/summary': async (req: FakeRequest) => {
      const scope = scopeOf(req);
      const asOf = query(req).get('asOf') ?? localIsoDay();
      const bounds = periodBounds(asOf);
      const shown = targets.filter((t) => sees(t, scope)).map((t) => {
        const { periodStart } = targetPeriod(bounds, t.cadence, 0, 0);
        // Like the server: transfers and debt payments never count; a split counts each line toward its own target.
        const spent = transactions
          .filter((tx) => !tx.pending && sees(tx, scope) && tx.date >= periodStart && tx.date <= asOf && spendingExclusion(tx) === null)
          .reduce((s, tx) => {
            if (tx.splits.length > 0) return s + tx.splits.reduce((sum, line) => sum + (line.categoryTargetId === t.id ? line.amountCents : 0), 0);
            const byName = tx.categoryTargetId === null && tx.categorySource === null && tx.userId === t.userId && tx.category !== null && targetNameKey(tx.category) === targetNameKey(t.name);
            return tx.categoryTargetId === t.id || byName ? s + tx.amountCents : s;
          }, 0);
        return { ...t, ...targetPeriod(bounds, t.cadence, t.amountCents, spent) };
      });
      const active = shown.filter((t) => !t.isArchived);
      return {
        asOf, scope, ...bounds, targets: active, archivedTargets: shown.filter((t) => t.isArchived), totals: spendingTotals(active),
        capacity: await capacityFor(me().id, req, asOf, profileFor, targets, getTable),
      };
    },
  };
}

/**
 * Categorizing transactions and the signed-in member's private rules, checked the way the server
 * checks them: only the owner, only into their own active targets, splits that add up.
 */
function categorizationRoutes(session: { user: FakeAccount | null }, targets: CategoryTarget[], transactions: Transaction[], rules: CategorizationRule[]): Routes {
  let seq = 1;
  const NOW = '2026-12-17T12:00:00.000Z';
  const me = () => session.user!;
  const idOf = (req: FakeRequest) => req.path.split('/')[3]!;
  const ownTarget = (targetId: unknown) => targets.find((t) => t.id === targetId && t.userId === me().id && !t.isArchived);
  return {
    'PUT /api/transactions/:id/categorization': (req: FakeRequest) => {
      const tx = transactions.find((x) => x.id === idOf(req));
      if (!tx || (tx.userId !== me().id && !tx.isShared && !tx.accountShared)) return reply(404, { error: 'Transaction not found' });
      if (tx.userId !== me().id) return reply(403, { error: 'Only its owner can change this transaction' });
      if (spendingExclusion(tx) !== null) return reply(400, { error: "Transfers and debt payments don't count toward a category" });
      const b = req.body ?? {};
      if (Array.isArray(b.splits)) {
        const lines = b.splits as Array<{ categoryTargetId: string; amountCents: number }>;
        const error = splitError(tx.amountCents, lines);
        if (error) return reply(400, { error });
        if (lines.some((l) => !ownTarget(l.categoryTargetId))) return reply(404, { error: 'Category target not found' });
        tx.splits = lines.map((l) => ({ categoryTargetId: l.categoryTargetId, categoryTargetName: ownTarget(l.categoryTargetId)!.name, amountCents: l.amountCents }));
        tx.categoryTargetId = null;
        tx.categoryTargetName = null;
      } else {
        const id = (b.categoryTargetId as string | null | undefined) ?? null;
        const target = id === null ? null : ownTarget(id);
        if (id !== null && !target) return reply(404, { error: 'Category target not found' });
        tx.splits = [];
        tx.categoryTargetId = target?.id ?? null;
        tx.categoryTargetName = target?.name ?? null;
      }
      tx.categorySource = 'user';
      return { ...tx };
    },
    'GET /api/categorization-rules': () => rules.filter((r) => r.userId === me().id),
    'POST /api/categorization-rules': (req: FakeRequest) => {
      const b = req.body ?? {};
      const pattern = String(b.pattern ?? '').trim();
      const field = (RULE_FIELDS as readonly string[]).includes(String(b.field)) ? (b.field as RuleField) : 'any';
      if (!pattern) return reply(400, { error: 'Enter the text to look for' });
      const target = ownTarget(b.categoryTargetId);
      if (!target) return reply(404, { error: 'Category target not found' });
      if (rules.some((r) => r.userId === me().id && r.field === field && matchKey(r.pattern) === matchKey(pattern))) {
        return reply(409, { error: `You already have a rule for "${pattern}"` });
      }
      const created: CategorizationRule = {
        id: `rule_${seq++}`, userId: me().id, field, pattern, categoryTargetId: target.id, categoryTargetName: target.name, createdAt: NOW, updatedAt: NOW,
      };
      rules.push(created);
      return reply(201, created);
    },
    'DELETE /api/categorization-rules/:id': (req: FakeRequest) => {
      const idx = rules.findIndex((r) => r.id === idOf(req) && r.userId === me().id);
      if (idx === -1) return reply(404, { error: 'Rule not found' });
      rules.splice(idx, 1);
      return reply(204);
    },
  };
}

/**
 * Linking payments to debts and the signed-in member's private payment rules, checked the way the
 * server checks them: only the owner, only to their own debts, only payments. Debts are the objects
 * the fake's debt route returns; linking to a manual one lowers its balance (never below 0) and
 * unlinking puts back what was taken off, and both update its paid-this-cycle and paid-off status.
 */
function debtLinkRoutes(session: { user: FakeAccount | null }, transactions: Transaction[], rules: DebtLinkRule[], getTable: () => Routes): Routes {
  let seq = 1;
  const NOW = '2026-12-17T12:00:00.000Z';
  const me = () => session.user!;
  const idOf = (req: FakeRequest) => req.path.split('/')[3]!;
  /** What each link took off a manual debt's balance, by transaction id. */
  const applied = new Map<string, number>();
  const myDebts = async (req: FakeRequest) => {
    const key = getTable()[`GET /api/users/${me().id}/debts`] ? `GET /api/users/${me().id}/debts` : 'GET /api/debts';
    return ((await routeBody<DebtsResponse>(getTable, key, req))?.debts ?? []).filter((d) => d.userId === me().id);
  };
  /** Paid-this-cycle status from the payments linked to `d`, like DebtService. */
  const refresh = (d: Debt) => {
    const payments = linkedPayments(transactions.filter((t) => t.linkedDebtAccountId === d.accountId), d.accountId);
    const status = cycleStatus(d, payments, localIsoDay());
    Object.assign(d, { cycleStart: status.start, cycleEnd: status.end, paidThisCycleCents: status.paidThisCycleCents, paidThisCycle: status.paidThisCycle });
  };
  const setBalance = (d: Debt, cents: number) => {
    const before = d.balanceOwedCents ?? 0;
    d.balanceOwedCents = cents;
    if (cents > 0) d.paidOffAt = null;
    else if (before > 0 && d.paidOffAt === null) d.paidOffAt = NOW;
    d.paidOff = d.paidOffAt !== null && cents <= 0;
  };
  return {
    'PUT /api/transactions/:id/debt-link': async (req: FakeRequest) => {
      const tx = transactions.find((x) => x.id === idOf(req));
      if (!tx || (tx.userId !== me().id && !tx.isShared && !tx.accountShared)) return reply(404, { error: 'Transaction not found' });
      if (tx.userId !== me().id) return reply(403, { error: 'Only its owner can change this transaction' });
      const debts = await myDebts(req);
      const wanted = (req.body?.debtAccountId as string | null | undefined) ?? null;
      const debt = wanted === null ? null : debts.find((d) => d.accountId === wanted);
      if (wanted !== null && !debt) return reply(404, { error: 'Debt not found' });
      if (debt && paymentCents(tx, debt.accountId) === null) return reply(400, { error: 'Only payments can be linked to a debt' });
      // A rule sent along is saved with the link, or (a duplicate) neither is.
      const rule = req.body?.rule as Partial<DebtLinkRule> | undefined;
      if (rule) {
        if (!debt) return reply(400, { error: 'A rule needs the debt to link payments to' });
        const saved = await (getTable()['POST /api/debt-link-rules'] as Handler)({ ...req, body: { ...rule, debtAccountId: debt.accountId } });
        if (isReply(saved) && saved.status !== 201) return saved;
      }
      if (!debt || tx.linkedDebtAccountId !== debt.accountId) {
        const previous = debts.find((d) => d.accountId === tx.linkedDebtAccountId);
        const back = applied.get(tx.id) ?? 0;
        applied.delete(tx.id);
        Object.assign(tx, { linkedDebtAccountId: null, linkedDebtName: null, spendingExclusion: spendingExclusion({ ...tx, linkedDebtAccountId: null }) });
        if (previous) {
          if (back > 0) setBalance(previous, (previous.balanceOwedCents ?? 0) + back);
          refresh(previous);
        }
        if (debt) {
          const owed = debt.balanceOwedCents ?? 0;
          const took = debt.isManual && owed > 0 ? Math.min(owed, paymentCents(tx, debt.accountId)!) : 0;
          if (took > 0) {
            applied.set(tx.id, took);
            setBalance(debt, owed - took);
          }
          Object.assign(tx, { linkedDebtAccountId: debt.accountId, linkedDebtName: debt.name, spendingExclusion: 'debtPayment' });
          refresh(debt);
        }
      }
      tx.debtLinkSource = 'user';
      return { ...tx };
    },
    'GET /api/debt-link-rules': () => rules.filter((r) => r.userId === me().id),
    'POST /api/debt-link-rules': async (req: FakeRequest) => {
      const b = req.body ?? {};
      const pattern = String(b.pattern ?? '').trim();
      const field = (RULE_FIELDS as readonly string[]).includes(String(b.field)) ? (b.field as RuleField) : 'any';
      if (!pattern) return reply(400, { error: 'Enter the text to look for' });
      const debt = (await myDebts(req)).find((d) => d.accountId === b.debtAccountId);
      if (!debt) return reply(404, { error: 'Debt not found' });
      if (rules.some((r) => r.userId === me().id && r.field === field && matchKey(r.pattern) === matchKey(pattern))) {
        return reply(409, { error: `You already have a payment rule for "${pattern}"` });
      }
      const created: DebtLinkRule = {
        id: `drule_${seq++}`, userId: me().id, debtAccountId: debt.accountId, debtName: debt.name, field, pattern,
        amountCents: typeof b.amountCents === 'number' ? b.amountCents : null,
        amountToleranceCents: typeof b.amountToleranceCents === 'number' ? b.amountToleranceCents : 0, createdAt: NOW, updatedAt: NOW,
      };
      rules.push(created);
      return reply(201, created);
    },
    'DELETE /api/debt-link-rules/:id': (req: FakeRequest) => {
      const idx = rules.findIndex((r) => r.id === idOf(req) && r.userId === me().id);
      if (idx === -1) return reply(404, { error: 'Rule not found' });
      rules.splice(idx, 1);
      return reply(204);
    },
  };
}

/** A recurring bill as the fake stores it: the server's view without the parts worked out on read. */
export type FakeBill = Omit<RecurringBill, 'paymentStatus' | 'daysUntilDue' | 'occurrences' | 'ownerDisplayName'> & { payeeKey: string; dueDateBeforePaid?: string | null };

/** A stored bill (Alex's, monthly, active, private unless overridden). */
export function fakeBill(b: Partial<FakeBill> & Pick<FakeBill, 'id' | 'payee' | 'expectedAmountCents'>): FakeBill {
  return {
    userId: ALEX.id, cadence: 'monthly', amountToleranceCents: defaultToleranceCents(b.expectedAmountCents), status: 'active', source: 'user',
    lastPaidDate: null, lastPaidCents: null, nextDueDate: '2027-01-01', isShared: false, createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z', payeeKey: payeeKey(b.payee), ...b,
  };
}

/**
 * Recurring bills and the detector's suggestions, with the server's own rules (src/domain/recurring.ts):
 * bills are private to their owner until shared, only the owner changes one, suggestions come from the
 * signed-in member's own posted payments, and a dismissed payee is never suggested again.
 */
function recurringRoutes(session: { user: FakeAccount | null }, accounts: FakeAccount[], transactions: Transaction[], bills: FakeBill[], spending: Routes) {
  let seq = 1;
  const NOW = '2026-12-17T12:00:00.000Z';
  const me = () => session.user!;
  const query = (req: FakeRequest) => new URLSearchParams(req.url.split('?')[1] ?? '');
  const idOf = (req: FakeRequest) => req.path.split('/')[3]!;
  const asOfOf = (req: FakeRequest) => query(req).get('asOf') ?? (typeof req.body?.asOf === 'string' ? req.body.asOf : localIsoDay());
  const activeOf = (userId: string) => bills.filter((b) => b.userId === userId && b.status === 'active');
  const view = (b: FakeBill, asOf: string): RecurringBill => {
    const { payeeKey: _key, dueDateBeforePaid: _before, ...rest } = b;
    const standing = b.status === 'active' && b.nextDueDate !== null ? billStanding({ cadence: b.cadence, lastPaidDate: b.lastPaidDate, nextDueDate: b.nextDueDate }, asOf) : null;
    return {
      ...rest, ownerDisplayName: accounts.find((a) => a.id === b.userId)?.displayName ?? '', paymentStatus: standing?.status ?? null,
      daysUntilDue: standing?.daysUntilDue ?? null, occurrences: transactions.filter((t) => t.recurringSeriesId === b.id).length,
    };
  };
  /** Like refreshSeries: last paid and next due from the latest posted payment linked to the bill. */
  const refresh = (b: FakeBill) => {
    const occurrences = transactions.filter((t) => t.recurringSeriesId === b.id && !t.pending).sort((x, y) => y.date.localeCompare(x.date));
    const latest = occurrences[0];
    if ((latest?.date ?? null) === b.lastPaidDate && (latest?.amountCents ?? null) === b.lastPaidCents) return;
    const dueDateBeforePaid = b.lastPaidDate === null ? b.nextDueDate : (b.dueDateBeforePaid ?? null);
    Object.assign(b, scheduleFromOccurrences(b.cadence, occurrences, b.nextDueDate, dueDateBeforePaid), { dueDateBeforePaid });
  };
  const link = (t: Transaction, b: FakeBill) => Object.assign(t, { recurringSeriesId: b.id, recurringCadence: b.cadence });
  /** Like linkOccurrences: the owner's unlinked posted payments whose best match is `b` (or `also`, when it matches). */
  const linkMatching = (b: FakeBill, also: string[] = []) => {
    for (const t of transactions) {
      if (t.userId !== b.userId || t.recurringSeriesId !== null || t.pending || t.amountCents <= 0) continue;
      const best = also.includes(t.id) ? (seriesMatches(b, t) ? b : null) : pickSeries(activeOf(b.userId), t);
      if (best?.id === b.id) link(t, b);
    }
    refresh(b);
  };
  const owned = (req: FakeRequest, then: (b: FakeBill) => unknown) => {
    const b = bills.find((x) => x.id === idOf(req));
    if (!b || (b.userId !== me().id && !(b.isShared && b.status === 'active'))) return reply(404, { error: 'Bill not found' });
    return b.userId === me().id ? then(b) : reply(403, { error: 'Only its owner can change this bill' });
  };
  const suggestionsFor = (userId: string, asOf: string) =>
    detectRecurring(
      transactions.filter((t) => t.userId === userId && spendingExclusion(t) === null),
      asOf,
      bills.filter((b) => b.userId === userId),
    );
  const fromSuggestion = (req: FakeRequest, status: 'active' | 'dismissed') => {
    const s = suggestionsFor(me().id, asOfOf(req)).find((x) => x.key === req.body?.key);
    if (!s) return reply(404, { error: 'That suggestion is no longer offered; reload to see the current ones' });
    const b: FakeBill = {
      id: `bill_${seq++}`, userId: me().id, payee: s.payee, payeeKey: s.payeeKey, cadence: s.cadence, expectedAmountCents: s.expectedAmountCents,
      amountToleranceCents: s.amountToleranceCents, status, source: 'detected', lastPaidDate: null, lastPaidCents: null,
      nextDueDate: null, isShared: req.body?.isShared === true, createdAt: NOW, updatedAt: NOW,
    };
    bills.push(b);
    if (status === 'active') {
      linkMatching(b, s.transactionIds);
      b.nextDueDate ??= s.nextDueDate;
    }
    return reply(201, view(b, asOfOf(req)));
  };

  const routes: Routes = {
    'GET /api/recurring': (req: FakeRequest) => {
      const q = query(req);
      const personal = q.get('scope') === 'personal';
      return bills
        .filter((b) => (b.userId === me().id ? b.status === 'active' || q.get('includeDismissed') === 'true' : !personal && b.isShared && b.status === 'active'))
        .sort((a, b) => Number(a.status !== 'active') - Number(b.status !== 'active') || (a.nextDueDate ?? '').localeCompare(b.nextDueDate ?? '') || a.payee.localeCompare(b.payee))
        .map((b) => view(b, asOfOf(req)));
    },
    'POST /api/recurring': (req: FakeRequest) => {
      const body = req.body ?? {};
      const cadence = body.cadence as RecurringCadence;
      if (!(RECURRING_CADENCES as readonly string[]).includes(cadence)) return reply(400, { error: 'Choose weekly, monthly or annual' });
      const tx = typeof body.transactionId === 'string' ? transactions.find((t) => t.id === body.transactionId && t.userId === me().id) : undefined;
      if (body.transactionId !== undefined && !tx) return reply(404, { error: 'Transaction not found' });
      if (tx && tx.amountCents <= 0) return reply(400, { error: 'Only payments (money out) can be marked recurring' });
      if (tx?.recurringSeriesId) return reply(409, { error: 'This payment is already part of a recurring bill' });
      const payee = typeof body.payee === 'string' ? body.payee.trim() : tx ? payeeOf(tx) : '';
      const expectedAmountCents = typeof body.expectedAmountCents === 'number' ? body.expectedAmountCents : tx?.amountCents;
      if (!payee || expectedAmountCents === undefined) return reply(400, { error: 'Send a transactionId, or a payee and expectedAmountCents' });
      const b: FakeBill = {
        id: `bill_${seq++}`, userId: me().id, payee, payeeKey: payeeKey(payee), cadence, expectedAmountCents,
        amountToleranceCents: typeof body.amountToleranceCents === 'number' ? body.amountToleranceCents : defaultToleranceCents(expectedAmountCents),
        status: 'active', source: 'user', lastPaidDate: null, lastPaidCents: null, nextDueDate: typeof body.nextDueDate === 'string' ? body.nextDueDate : null,
        isShared: body.isShared === true, createdAt: NOW, updatedAt: NOW,
      };
      if (tx && !seriesMatches(b, tx)) return reply(400, { error: `The payee and amount must match this payment` });
      if (activeOf(me().id).some((x) => x.payeeKey === b.payeeKey && Math.abs(x.expectedAmountCents - expectedAmountCents) <= Math.max(x.amountToleranceCents, b.amountToleranceCents))) {
        return reply(409, { error: `You already track a bill for "${payee}" at about that amount` });
      }
      for (let i = bills.length - 1; i >= 0; i--) if (bills[i]!.userId === me().id && bills[i]!.payeeKey === b.payeeKey && bills[i]!.status === 'dismissed') bills.splice(i, 1);
      bills.push(b);
      linkMatching(b, tx ? [tx.id] : []);
      b.nextDueDate = typeof body.nextDueDate === 'string' ? body.nextDueDate : (b.nextDueDate ?? localIsoDay());
      b.dueDateBeforePaid = typeof body.nextDueDate === 'string' ? body.nextDueDate : null;
      return reply(201, view(b, localIsoDay()));
    },
    'PATCH /api/recurring/:id': (req: FakeRequest) =>
      owned(req, (b) => {
        const body = req.body ?? {};
        const newCadence = typeof body.cadence === 'string' && body.cadence !== b.cadence;
        const typedDueDate = typeof body.nextDueDate === 'string' && body.nextDueDate !== b.nextDueDate ? body.nextDueDate : undefined;
        if (newCadence || typedDueDate !== undefined) {
          b.dueDateBeforePaid = typeof body.nextDueDate === 'string' ? body.nextDueDate : null;
        }
        if (newCadence && b.lastPaidDate && body.nextDueDate === undefined) {
          b.nextDueDate = addCadence(b.lastPaidDate, body.cadence as RecurringCadence);
        }
        for (const k of ['cadence', 'expectedAmountCents', 'amountToleranceCents', 'nextDueDate'] as const) if (body[k] !== undefined) Object.assign(b, { [k]: body[k] });
        if (typeof body.payee === 'string') Object.assign(b, { payee: body.payee.trim(), payeeKey: payeeKey(body.payee) });
        linkMatching(b);
        if (typedDueDate !== undefined) b.nextDueDate = typedDueDate;
        return view(b, localIsoDay());
      }),
    'PATCH /api/recurring/:id/sharing': (req: FakeRequest) =>
      owned(req, (b) => {
        b.isShared = req.body?.isShared === true;
        return { id: b.id, kind: 'recurringSeries', userId: b.userId, isShared: b.isShared };
      }),
    'DELETE /api/recurring/:id': (req: FakeRequest) =>
      owned(req, (b) => {
        bills.splice(bills.indexOf(b), 1);
        for (const t of transactions) if (t.recurringSeriesId === b.id) Object.assign(t, { recurringSeriesId: null, recurringCadence: null });
        return reply(204);
      }),
    'GET /api/recurring/suggestions': (req: FakeRequest) => suggestionsFor(me().id, asOfOf(req)),
    'POST /api/recurring/suggestions/confirm': (req: FakeRequest) => fromSuggestion(req, 'active'),
    'POST /api/recurring/suggestions/dismiss': (req: FakeRequest) => fromSuggestion(req, 'dismissed'),
    // A purchase logged by hand pays a bill like a synced one; deleting it puts the bill back.
    'POST /api/transactions': async (req: FakeRequest) => {
      const out = await (spending['POST /api/transactions'] as Handler)(req);
      const created = isReply(out) && out.status === 201 ? transactions.find((t) => t.id === (out.body as Transaction).id) : undefined;
      const b = created ? pickSeries(activeOf(created.userId), created) : null;
      if (!created || !b) return out;
      link(created, b);
      refresh(b);
      return reply(201, { ...created });
    },
    'DELETE /api/transactions/:id': async (req: FakeRequest) => {
      const b = bills.find((x) => x.id === transactions.find((t) => t.id === idOf(req))?.recurringSeriesId);
      const out = await (spending['DELETE /api/transactions/:id'] as Handler)(req);
      if (b) refresh(b);
      return out;
    },
  };

  /** Returns how many payments paid a bill. */
  const sync = () => {
    let paid = 0;
    for (const t of transactions) {
      if (t.recurringSeriesId !== null || t.pending) continue;
      const b = pickSeries(activeOf(t.userId), t);
      if (!b) continue;
      link(t, b);
      refresh(b);
      paid++;
    }
    return paid;
  };
  return { routes, sync };
}

/** Runs a route from the table, as the app would get it. */
async function routeBody<T>(getTable: () => Routes, key: string, req: FakeRequest): Promise<T | undefined> {
  const route = getTable()[key];
  return (typeof route === 'function' ? await (route as Handler)(req) : route) as T | undefined;
}

/** Who pays a cosigned debt. Updates the debt in every debts route that is a plain body (not a handler). */
function responsibilityRoutes(session: { user: FakeAccount | null }, getTable: () => Routes): Routes {
  return {
    'PUT /api/accounts/:id/responsibility': (req: FakeRequest) => {
      const accountId = req.path.split('/')[3]!;
      const paidBy = typeof req.body?.paidBy === 'string' ? req.body.paidBy.trim() : req.body?.paidBy;
      if (paidBy !== null && !(typeof paidBy === 'string' && paidBy.length >= 1 && paidBy.length <= 80)) return reply(400, { error: 'paidBy must be 1 to 80 characters, or null' });
      const table = getTable();
      let updated: Debt | null = null;
      for (const [key, body] of Object.entries(table)) {
        if (!/^GET \/api\/(users\/[^/]+\/)?debts$/.test(key) || typeof body === 'function') continue;
        const { debts } = body as DebtsResponse;
        const found = debts.find((d) => d.accountId === accountId);
        if (!found) continue;
        if (found.userId !== session.user!.id) return reply(403, { error: 'Only its owner can change this account' });
        const next: Debt = { ...found, responsibility: paidBy === null ? null : { paidBy } };
        updated = next;
        table[key] = debtsResponse(debts.map((d) => (d === found ? next : d)));
      }
      return updated ?? reply(404, { error: 'Debt not found' });
    },
  };
}

/** Like SpendingService's capacity: take-home from the profile minus own active targets and own debts' minimums. */
async function capacityFor(
  userId: string,
  req: FakeRequest,
  asOf: string,
  profileFor: (userId: string) => ProfileData,
  targets: CategoryTarget[],
  getTable: () => Routes,
) {
  const { profile } = profileFor(userId);
  const debts = await routeBody<DebtsResponse>(getTable, getTable()[`GET /api/users/${userId}/debts`] ? `GET /api/users/${userId}/debts` : 'GET /api/debts', req);
  const minimumDebtPaymentsCents = (debts?.debts ?? []).filter((d) => d.userId === userId && d.responsibility === null && isUsd(d)).reduce((s, d) => s + reservedMinimumCents(d), 0);
  const activeTargetsMonthlyCents = targets.filter((t) => t.userId === userId && !t.isArchived).reduce((s, t) => s + t.monthlyEquivalentCents, 0);
  // Taxed for the summary's own day, like the server: a new year can change take-home.
  const takeHome = profile.incomeCents === null ? null : estimateMonthlyAfterTaxCents(profile.incomeCents, profile.effectiveStateTaxBps, asOf).monthlyNetCents;
  return {
    userId, monthlyGrossIncomeCents: profile.incomeCents, estimatedMonthlyTakeHomeCents: takeHome, minimumDebtPaymentsCents,
    activeTargetsMonthlyCents, ...debtPaydownCapacity(takeHome, minimumDebtPaymentsCents, activeTargetsMonthlyCents),
  };
}

/** A member's stored Debt Payoff choices (the server's PayoffPlan row). */
export interface FakePayoffSettings {
  activeStrategyId: string | null;
  extraOverrideCents: number | null;
}

/**
 * The Debt Payoff routes, built with the server's own plan code (src/domain/payoff.ts) over the
 * debts the fake's debt routes return, so a test changes a balance by changing those routes.
 */
function payoffRoutes(
  session: { user: FakeAccount | null },
  profileFor: (userId: string) => ProfileData,
  targets: CategoryTarget[],
  plans: Map<string, FakePayoffSettings>,
  getTable: () => Routes,
): Routes {
  const me = () => session.user!;
  const settingsOf = (userId: string) => plans.get(userId) ?? { activeStrategyId: null, extraOverrideCents: null };
  const save = (changes: Partial<FakePayoffSettings>) => {
    const next = { ...settingsOf(me().id), ...changes };
    plans.set(me().id, next);
    return { userId: me().id, ...next };
  };
  return {
    'GET /api/payoff-plan': async (req: FakeRequest) => {
      const scope: Scope = new URLSearchParams(req.url.split('?')[1] ?? '').get('scope') === 'personal' ? 'personal' : 'household';
      const asOf = localIsoDay();
      const key = scope === 'personal' && getTable()[`GET /api/users/${me().id}/debts`] ? `GET /api/users/${me().id}/debts` : 'GET /api/debts';
      const all = (await routeBody<DebtsResponse>(getTable, key, req))?.debts ?? [];
      const debts = all.filter((d) => d.responsibility === null && isUsd(d) && (d.userId === me().id || (scope === 'household' && (d.isShared || d.connectionShared))));
      const settings = settingsOf(me().id);
      return buildPayoffPlan({
        userId: me().id, scope, asOf, debts, sources: await capacityFor(me().id, req, asOf, profileFor, targets, getTable),
        strategyId: settings.activeStrategyId, overrideCents: settings.extraOverrideCents,
      });
    },
    'PUT /api/payoff-plan/strategy': (req: FakeRequest) => {
      const strategyId = String(req.body?.strategyId ?? '');
      if (!isPayoffStrategyId(strategyId)) return reply(400, { error: `Unknown payoff strategy "${strategyId}"` });
      return save({ activeStrategyId: strategyId });
    },
    'PUT /api/payoff-plan/extra': (req: FakeRequest) => {
      const cents = req.body?.extraOverrideCents;
      if (cents !== null && !(typeof cents === 'number' && Number.isInteger(cents) && cents >= 0)) return reply(400, { error: 'extraOverrideCents must be whole cents of 0 or more' });
      return save({ extraOverrideCents: cents });
    },
  };
}

/** A promise you resolve by hand, to hold a fake API response open. */
export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
