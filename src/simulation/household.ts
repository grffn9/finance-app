import type { Db } from '../db.js';
import { isUsd, usdOnly } from '../domain/currency.js';
import { API_KEY_VIEWER, type Viewer, visibleAccounts } from '../domain/ownership.js';
import { localIsoDay } from '../domain/spending.js';
import { DEBT_ACCOUNT_TYPES, type AccountType, isSavingsSubtype, type NormalizedApr, type NormalizedLoanDetails } from '../domain/types.js';
import { type DebtService, paidByHousehold, type TermSource } from '../services/debtService.js';
import {
  cardPaidInFull,
  classifyRetirement,
  detectIncomeStreams,
  type IncomeStream,
  inferAssetBucket,
  monthsUntil,
  type RetirementBucket,
  type SpendingSummary,
  summarizeSpending,
} from './derive.js';

/**
 * Everything the simulation can work out from the bank data a viewer may see: a member's own records
 * plus what other members shared with the household (APP_API_KEY: every user's).
 */
export interface DerivedHousehold {
  asOf: string;
  users: Array<{ id: string; displayName: string }>;
  incomeStreams: Array<IncomeStream & { ownerUserId: string; accountName: string; institutionName: string }>;
  spending: SpendingSummary | null;
  debts: DerivedDebt[];
  assets: {
    /** Checking, savings, money market, CDs and cash management. */
    cashCents: number;
    /** A null balance is one the bank never sent; the totals count it as 0. */
    cashAccounts: Array<{ accountId: string; name: string; institutionName: string; balanceCents: number | null; apyBps: number | null }>;
    /** Balance-weighted APY across cash accounts that report one. */
    savingsApyBps: number | null;
    buckets: Record<RetirementBucket, number>;
    investmentAccounts: Array<{ accountId: string; name: string; institutionName: string; bucket: RetirementBucket; balanceCents: number | null }>;
  };
  credit: {
    /** Total card balances over total card limits. */
    utilizationBps: number | null;
    anyOverdue: boolean;
  };
}

export interface DerivedDebt {
  accountId: string;
  ownerUserId: string;
  name: string;
  institutionName: string;
  mask: string | null;
  type: AccountType;
  subtype: string | null;
  balanceCents: number;
  /** The bank never sent a balance, so `balanceCents` is 0. */
  balanceMissing?: boolean;
  creditLimitCents: number | null;
  aprBps: number | null;
  aprSource: TermSource;
  aprs: NormalizedApr[];
  minimumPaymentCents: number | null;
  minimumPaymentSource: TermSource;
  nextPaymentDueDate: string | null;
  /** Where `nextPaymentDueDate` and `dueDay` come from. */
  dueDateSource: TermSource;
  statementDay: number | null;
  dueDay: number | null;
  isOverdue: boolean | null;
  /** Credit cards: whether the last statement was paid in full. */
  paidInFull: boolean | null;
  remainingTermMonths: number | null;
  loanDetails: NormalizedLoanDetails | null;
}

const CHECKING_SUBTYPES = new Set(['checking', 'cash management']);
const isCash = (subtype: string | null) => CHECKING_SUBTYPES.has(subtype?.toLowerCase() ?? '') || isSavingsSubtype(subtype);
const dayOf = (date: string | null) => (date ? Number(date.slice(8, 10)) : null);

function parseJson<T>(json: string | null | undefined, fallback: T): T {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

/**
 * Loads the stored bank data `viewer` may see and derives simulation inputs from it. A member's
 * household is themselves plus the members whose shared accounts they see; nothing private to
 * another member goes in, nor does money in another currency.
 */
export async function deriveHousehold(db: Db, debts: DebtService, today: Date = new Date(), viewer: Viewer = API_KEY_VIEWER): Promise<DerivedHousehold> {
  const openAccounts = await db.account.findMany({
    where: { AND: [visibleAccounts(viewer), { isClosed: false }] },
    include: { connection: { select: { userId: true, institutionName: true } }, debtProfile: true },
  });
  const accounts = openAccounts.filter(isUsd);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const ownerOf = (a: (typeof accounts)[number]) => a.userId ?? a.connection.userId;
  const owners = new Set(openAccounts.map(ownerOf));
  const users = (await db.user.findMany({ orderBy: { createdAt: 'asc' }, select: { id: true, displayName: true } })).filter(
    (u) => viewer.kind === 'apiKey' || u.id === viewer.userId || owners.has(u.id),
  );

  // The server's local day, as for debts, budgets and bills.
  const asOf = localIsoDay(today);
  const [year, month] = asOf.split('-').map(Number) as [number, number];
  const since = new Date(Date.UTC(year - 1, month - 2, 1)).toISOString().slice(0, 10);
  // Only transactions on accounts the viewer sees whole: one shared on its own, from a private account,
  // would skew income and spending detection with a partial picture.
  const rows = await db.transaction.findMany({
    where: { ...usdOnly, date: { gte: since }, account: { AND: [visibleAccounts(viewer), { ...usdOnly, isClosed: false, type: { in: ['depository', 'credit'] } }] } },
    select: {
      id: true, accountId: true, amountCents: true, date: true, description: true, merchantName: true,
      category: true, categoryDetailed: true, pending: true, linkedDebtAccountId: true,
    },
  });
  const txns = rows.filter((t): t is typeof t & { accountId: string } => t.accountId !== null);

  // How payments on debts the bank doesn't file as loan payments show up (an IRS plan, as a tax payment).
  const paymentMatches = (
    await db.manualDebtTerms.findMany({
      where: { paymentMatch: { not: null }, account: { AND: [visibleAccounts(viewer), { isClosed: false }] } },
      select: { paymentMatch: true },
    })
  ).map((t) => t.paymentMatch!);

  const incomeStreams = detectIncomeStreams(txns, asOf).map((s) => {
    const a = byId.get(s.accountId)!;
    return { ...s, ownerUserId: ownerOf(a), accountName: a.name, institutionName: a.connection.institutionName };
  });

  // Debt terms merged the same way the dashboard shows them (manual entries win).
  // Grouped by member in sign-up order, largest balance first within each (listVisibleDebts sorts by balance).
  const userOrder = new Map(users.map((u, i) => [u.id, i]));
  const views = (await debts.listVisibleDebts(viewer, 'household', today)).filter(isUsd).sort(
    (a, b) => (userOrder.get(a.userId) ?? users.length) - (userOrder.get(b.userId) ?? users.length),
  );
  // Debts somebody else pays aren't the household's to plan for. They stay in `credit`: a cosigned
  // card's balance or a missed payment still shows on the cosigner's report.
  const paidByOthers = new Set(views.filter((v) => !paidByHousehold(v)).map((v) => v.accountId));
  const derivedDebts: DerivedDebt[] = views.map((v) => {
    const a = byId.get(v.accountId);
    const p = a?.debtProfile ?? null;
    const loanDetails = parseJson<NormalizedLoanDetails | null>(p?.loanDetailsJson, null);
    const maturity = loanDetails?.kind === 'mortgage' ? loanDetails.maturityDate : loanDetails?.kind === 'student' ? loanDetails.expectedPayoffDate : null;
    return {
      accountId: v.accountId,
      ownerUserId: a ? ownerOf(a) : v.userId,
      name: v.name,
      institutionName: v.institutionName,
      mask: v.mask,
      type: v.type,
      subtype: a?.subtype ?? null,
      balanceCents: Math.max(0, v.balanceOwedCents ?? 0),
      balanceMissing: v.balanceOwedCents === null,
      creditLimitCents: v.creditLimitCents,
      aprBps: v.aprBps,
      aprSource: v.aprSource,
      aprs: parseJson<NormalizedApr[]>(p?.aprsJson, []),
      minimumPaymentCents: v.minimumPaymentCents,
      minimumPaymentSource: v.minimumPaymentSource,
      nextPaymentDueDate: v.nextPaymentDueDate,
      dueDateSource: v.dueDateSource,
      statementDay: dayOf(p?.lastStatementDate ?? null),
      dueDay: v.manualPaymentDueDay ?? dayOf(v.nextPaymentDueDate),
      isOverdue: v.isOverdue,
      paidInFull: v.type === 'credit' && p ? cardPaidInFull(p) : null,
      remainingTermMonths: monthsUntil(maturity, asOf),
      loanDetails,
    };
  });

  const cashAccounts = accounts
    .filter((a) => a.type === 'depository' && isCash(a.subtype))
    .map((a) => ({
      accountId: a.id, name: a.name, institutionName: a.connection.institutionName, balanceCents: a.currentBalanceCents, apyBps: a.apyBps,
    }));
  const withApy = cashAccounts.flatMap((a) => (a.apyBps !== null && a.balanceCents !== null && a.balanceCents > 0 ? [{ apyBps: a.apyBps, balanceCents: a.balanceCents }] : []));
  const apyWeight = withApy.reduce((s, a) => s + a.balanceCents, 0);

  const investmentAccounts = accounts.flatMap((a) => {
    const bucket = classifyRetirement(a.type, a.subtype);
    return bucket
      ? [{ accountId: a.id, name: a.name, institutionName: a.connection.institutionName, bucket, balanceCents: a.currentBalanceCents }]
      : [];
  });
  const buckets: Record<RetirementBucket, number> = { traditional: 0, roth: 0, taxable: 0, hsa: 0 };
  for (const a of investmentAccounts) buckets[a.bucket] += a.balanceCents ?? 0;

  // Accounts added by hand on Profile belong strictly to their owner and stay live
  // in derived assets rather than being frozen into SimulationForm fields.
  let manualCashCents = 0;
  if (viewer.kind === 'user') {
    const manualAssets = await db.manualAssetAccount.findMany({
      where: { userId: viewer.userId },
      select: { name: true, kind: true, subtype: true, balanceCents: true },
    });
    for (const a of manualAssets) {
      const bucket = inferAssetBucket(a);
      if (bucket === 'cash') manualCashCents += a.balanceCents;
      else buckets[bucket] += a.balanceCents;
    }
  }

  const cards = derivedDebts.filter((d) => d.type === 'credit' && d.creditLimitCents);
  const limit = cards.reduce((s, d) => s + d.creditLimitCents!, 0);

  return {
    asOf,
    users,
    incomeStreams,
    spending: summarizeSpending(txns, asOf, paymentMatches),
    debts: derivedDebts.filter((d) => DEBT_ACCOUNT_TYPES.has(d.type) && !paidByOthers.has(d.accountId)),
    assets: {
      cashCents: cashAccounts.reduce((s, a) => s + (a.balanceCents ?? 0), 0) + manualCashCents,
      cashAccounts,
      savingsApyBps: apyWeight ? Math.round(withApy.reduce((s, a) => s + a.apyBps * a.balanceCents, 0) / apyWeight) : null,
      buckets,
      investmentAccounts,
    },
    credit: {
      utilizationBps: limit ? Math.round((cards.reduce((s, d) => s + d.balanceCents, 0) * 10_000) / limit) : null,
      anyOverdue: derivedDebts.some((d) => d.isOverdue === true),
    },
  };
}
