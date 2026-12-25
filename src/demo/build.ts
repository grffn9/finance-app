/**
 * Turns the demo profile into database rows, dated back from `today`: 13 months of transactions,
 * a year of monthly balance snapshots, and debt terms with due and statement dates around today.
 * Pure: no database access, and a fixed random seed, so the same day always gives the same rows.
 */
import type { Prisma } from '@prisma/client';
import { MANUAL_PROVIDER } from '../domain/types.js';
import { normalizePayer, summarizeSpending } from '../simulation/derive.js';
import { parseForm, type SimulationForm } from '../simulation/form.js';
import {
  CONNECTIONS, type DemoAccount, type DemoConnection, formAnswers, INCOME, ORTHODONTICS_PLAN_CENTS, type Owner, PAYROLL_ACCOUNT, PEOPLE, SPENDING,
} from './profile.js';

export const DEMO_ID_PREFIX = 'demo_';

export const userId = (owner: Owner) => `${DEMO_ID_PREFIX}${owner}`;
export const accountId = (key: string) => `${DEMO_ID_PREFIX}acc_${key}`;
const connectionId = (key: string) => `${DEMO_ID_PREFIX}conn_${key}`;

export interface DemoRows {
  users: Prisma.UserCreateManyInput[];
  connections: Prisma.ConnectionCreateManyInput[];
  accounts: Prisma.AccountCreateManyInput[];
  debtProfiles: Prisma.DebtProfileCreateManyInput[];
  manualTerms: Prisma.ManualDebtTermsCreateManyInput[];
  snapshots: Prisma.BalanceSnapshotCreateManyInput[];
  transactions: Prisma.TransactionCreateManyInput[];
}

/** The household's filled-in simulation form, answered against the bank data built for the same day. */
export function buildDemoForm(rows: DemoRows, today: Date): SimulationForm {
  const spending = summarizeSpending(
    rows.transactions.map((t) => ({
      id: t.id!, accountId: t.accountId!, amountCents: t.amountCents, date: t.date, description: t.description,
      merchantName: t.merchantName ?? null, category: t.category ?? null, categoryDetailed: t.categoryDetailed ?? null, pending: t.pending ?? false,
      linkedDebtAccountId: t.linkedDebtAccountId ?? null,
    })),
    iso(today.getTime()), // the UTC day, like the rest of the demo data
    rows.manualTerms.flatMap((m) => (m.paymentMatch ? [m.paymentMatch] : [])),
  );
  if (!spending) throw new Error('Demo data has no spending to summarize');
  return parseForm(
    formAnswers({
      userId,
      accountId,
      today,
      samStreamKey: `${accountId(PAYROLL_ACCOUNT)}:${normalizePayer({ merchantName: null, description: INCOME.sam.payer })}`,
      derivedEssentialCents: spending.essentialMonthlyCents,
      derivedDiscretionaryCents: spending.discretionaryMonthlyCents,
      derivedSeasonal: spending.seasonalBills,
    }),
  );
}

// ─── Dates ──────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const utcDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
/** Day `day` of month `m` (0-based, may overflow), clamped to short months. */
const dateIn = (y: number, m: number, day: number) => {
  const first = new Date(Date.UTC(y, m, 1));
  return Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(day, daysIn(first.getUTCFullYear(), first.getUTCMonth())));
};
/** The latest date on day-of-month `day` that is on or before `t`. */
function lastOn(day: number, t: number): number {
  const d = new Date(t);
  const here = dateIn(d.getUTCFullYear(), d.getUTCMonth(), day);
  return here <= t ? here : dateIn(d.getUTCFullYear(), d.getUTCMonth() - 1, day);
}
/** The earliest date on day-of-month `day` that is on or after `t`. */
function nextOn(day: number, t: number): number {
  const d = new Date(t);
  const here = dateIn(d.getUTCFullYear(), d.getUTCMonth(), day);
  return here >= t ? here : dateIn(d.getUTCFullYear(), d.getUTCMonth() + 1, day);
}

/** US federal holidays that fall on weekdays and cost a contractor a day's pay. */
function holidays(year: number): number[] {
  const nth = (m: number, weekday: number, n: number) => {
    const first = new Date(Date.UTC(year, m, 1)).getUTCDay();
    return Date.UTC(year, m, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7);
  };
  const lastMonday = (m: number) => {
    const last = Date.UTC(year, m + 1, 0);
    return last - ((new Date(last).getUTCDay() + 6) % 7) * DAY_MS;
  };
  return [Date.UTC(year, 0, 1), lastMonday(4), Date.UTC(year, 6, 4), nth(8, 1, 1), nth(10, 4, 4), Date.UTC(year, 11, 25)].filter((t) => {
    const wd = new Date(t).getUTCDay();
    return wd !== 0 && wd !== 6;
  });
}

// ─── Randomness ─────────────────────────────────────────────────────────────

/** mulberry32: small, fast and reproducible. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// ─── Payroll ────────────────────────────────────────────────────────────────

const bps = (cents: number, rate: number) => Math.round((cents * rate) / 10_000);

/** Year-to-date wage tracking, so Social Security stops at the wage base and extra Medicare starts at $200k. */
class Payroll {
  private year = 0;
  private ficaYtd = 0;

  fica(date: number, wages: number): number {
    const W = INCOME.withholding;
    const y = new Date(date).getUTCFullYear();
    if (y !== this.year) [this.year, this.ficaYtd] = [y, 0];
    const ssWages = Math.max(0, Math.min(wages, W.socialSecurityWageBaseCents - this.ficaYtd));
    const extraWages = Math.max(0, this.ficaYtd + wages - Math.max(W.additionalMedicareThresholdCents, this.ficaYtd));
    this.ficaYtd += wages;
    return bps(ssWages, W.socialSecurityBps) + bps(wages, W.medicareBps) + bps(extraWages, W.additionalMedicareBps);
  }
}

interface Deposit {
  date: number;
  cents: number;
}

/** Alex's biweekly net pay plus the March bonus, from January of the first year shown (for year-to-date caps). */
function alexPay(from: number, to: number): Deposit[] {
  const A = INCOME.alex;
  const W = INCOME.withholding;
  const payroll = new Payroll();
  const gross = Math.round(A.salaryCents / 26);
  const anchor = Date.parse(`${A.anchorPayday}T00:00:00Z`);
  const yearStart = Date.UTC(new Date(from).getUTCFullYear(), 0, 1);
  let t = anchor - Math.ceil((anchor - yearStart) / (14 * DAY_MS)) * 14 * DAY_MS;
  const out: Deposit[] = [];
  const bonusPaid = new Set<number>();
  for (; t <= to; t += 14 * DAY_MS) {
    const d = new Date(t);
    // The bonus is paid on its own, with the first paycheck on or after the 10th of the bonus month.
    if (d.getUTCMonth() + 1 === A.bonusMonth && d.getUTCDate() >= 10 && !bonusPaid.has(d.getUTCFullYear())) {
      bonusPaid.add(d.getUTCFullYear());
      const b = A.bonusCents;
      const net = b - bps(b, W.federalSupplementalBps) - bps(b, W.stateSupplementalBps) - payroll.fica(t, b);
      if (t >= from) out.push({ date: t, cents: net });
    }
    const deferral = bps(gross, A.deferralBps);
    const taxable = gross - deferral - A.healthPremiumCents;
    const fica = payroll.fica(t, gross - A.healthPremiumCents);
    const net = taxable - bps(taxable, W.federalBps) - bps(taxable, W.stateBps) - fica;
    if (t >= from) out.push({ date: t, cents: net });
  }
  return out;
}

/** Sam's weekly net pay: hourly, one week in arrears, short weeks around holidays and the odd sick day. */
function samPay(from: number, to: number, random: () => number): Deposit[] {
  const S = INCOME.sam;
  const W = INCOME.withholding;
  const payroll = new Payroll();
  const anchor = Date.parse(`${INCOME.alex.anchorPayday}T00:00:00Z`);
  const yearStart = Date.UTC(new Date(from).getUTCFullYear(), 0, 1);
  let t = anchor - Math.ceil((anchor - yearStart) / (7 * DAY_MS)) * 7 * DAY_MS;
  const out: Deposit[] = [];
  for (; t <= to; t += 7 * DAY_MS) {
    const worked = (h: number) => h >= t - 13 * DAY_MS && h <= t - 7 * DAY_MS;
    const y = new Date(t).getUTCFullYear();
    const holiday = [...holidays(y - 1), ...holidays(y)].some(worked);
    const hours = holiday ? S.holidayWeekHours : random() < 0.05 ? S.hoursPerWeek - 4 : S.hoursPerWeek;
    const gross = hours * S.hourlyCents;
    const net = gross - bps(gross, W.federalBps) - bps(gross, W.stateBps) - payroll.fica(t, gross);
    if (t >= from) out.push({ date: t, cents: net });
  }
  return out;
}

// ─── Rows ───────────────────────────────────────────────────────────────────

const allAccounts = () => CONNECTIONS.flatMap((c) => c.accounts.map((a) => ({ connection: c, account: a })));
const isDebt = (a: DemoAccount) => a.type === 'credit' || a.type === 'loan';

function debtRows(c: DemoConnection, a: DemoAccount, today: number, rows: DemoRows) {
  const t = a.terms;
  if (!t) return;
  if (!c.linked) {
    // No aggregator reaches these: added by hand on the dashboard, terms and all.
    rows.manualTerms.push({
      accountId: accountId(a.key), aprBps: t.aprBps, minimumPaymentCents: t.minimumPaymentCents, paymentDueDay: t.dueDay,
      paymentMatch: a.payment?.match ?? null, notes: 'Added by hand from the paper statement',
    });
    return;
  }
  const statement = t.statementDay ? lastOn(t.statementDay, today) : null;
  // Paid a few days after the statement, unless that's still ahead; the overdue card skipped its last payment.
  const paidAfterStatement = statement !== null && statement + 4 * DAY_MS <= today && !t.isOverdue;
  const lastPayment = paidAfterStatement ? statement! + 4 * DAY_MS : lastOn(t.dueDay, today - 32 * DAY_MS);
  rows.debtProfiles.push({
    accountId: accountId(a.key),
    aprBps: t.aprBps,
    aprsJson: t.aprs ? JSON.stringify(t.aprs) : null,
    minimumPaymentCents: t.minimumPaymentCents,
    nextPaymentDueDate: iso(nextOn(t.dueDay, today)),
    lastStatementBalanceCents: statement !== null ? a.balanceCents - a.monthlyChangeCents : null,
    lastStatementDate: statement !== null ? iso(statement) : null,
    lastPaymentCents: t.minimumPaymentCents || null,
    lastPaymentDate: t.minimumPaymentCents ? iso(lastPayment) : null,
    isOverdue: t.isOverdue ?? false,
    loanDetailsJson: t.loanDetails ? JSON.stringify(t.loanDetails) : null,
  });
}

const PAYMENT_DETAIL: Record<string, string> = {
  'credit card': 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT',
  mortgage: 'LOAN_PAYMENTS_MORTGAGE_PAYMENT',
  auto: 'LOAN_PAYMENTS_CAR_PAYMENT',
  student: 'LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT',
};

export function buildDemoRows(todayDate: Date): DemoRows {
  const today = utcDay(todayDate);
  const now = todayDate;
  const ty = new Date(today).getUTCFullYear();
  const tm = new Date(today).getUTCMonth();
  // 13 months back, so the 12 full months the spending summary looks at are all covered.
  const start = Date.UTC(ty, tm - 13, 1);
  const random = rng(20_261_107);

  const rows: DemoRows = { users: [], connections: [], accounts: [], debtProfiles: [], manualTerms: [], snapshots: [], transactions: [] };

  (Object.keys(PEOPLE) as Owner[]).forEach((owner, i) => {
    // Fixed creation times keep Alex before Sam, which is the order the form lists earners in.
    rows.users.push({ id: userId(owner), displayName: PEOPLE[owner].displayName, createdAt: new Date(Date.UTC(2020, 0, 1) + i * 1000) });
  });

  // The demo household shares everything, so either member sees (and simulates) the whole
  // household: each linked bank whole, and each debt added by hand on its own (the "Added by hand"
  // connection itself is never shared, so a debt added later starts private). Real members' records
  // start private.
  for (const c of CONNECTIONS) {
    rows.connections.push(
      c.linked
        ? {
            id: connectionId(c.key), userId: userId(c.owner), provider: 'plaid', externalId: `demo-item-${c.key}`,
            institutionId: null, institutionName: c.institutionName,
            // Not a real token: syncing a demo login fails, which is harmless in the demo database.
            accessTokenCiphertext: 'demo-not-a-real-token', status: 'active', lastSyncedAt: now, isShared: true,
          }
        : {
            // The same login the app makes for debts added by hand, so ones added through dev:demo join it.
            id: connectionId(c.key), userId: userId(c.owner), provider: MANUAL_PROVIDER, externalId: `${MANUAL_PROVIDER}:${userId(c.owner)}`,
            institutionId: null, institutionName: c.institutionName, accessTokenCiphertext: null, status: 'active',
          },
    );
  }

  const ownerOf = new Map(allAccounts().map(({ connection: c, account: a }) => [accountId(a.key), userId(c.owner)]));
  for (const { connection: c, account: a } of allAccounts()) {
    const id = accountId(a.key);
    rows.accounts.push({
      id, connectionId: connectionId(c.key), userId: userId(c.owner), isShared: !c.linked, externalId: `demo-${a.key}`, name: a.name, officialName: a.officialName ?? null, mask: a.mask,
      type: a.type, subtype: a.subtype, currentBalanceCents: a.balanceCents, availableBalanceCents: a.type === 'depository' ? a.balanceCents : null,
      creditLimitCents: a.limitCents ?? null, apyBps: a.apyBps ?? null, balanceAsOf: now,
    });
    if (isDebt(a)) debtRows(c, a, today, rows);
    if (a.manualTerms) rows.manualTerms.push({ accountId: id, ...a.manualTerms });
    for (let i = 12; i >= 0; i--) {
      const balance = a.balanceCents - a.monthlyChangeCents * i;
      rows.snapshots.push({
        accountId: id, currentCents: balance, availableCents: a.type === 'depository' ? balance : null,
        limitCents: a.limitCents ?? null, capturedAt: new Date(dateIn(ty, tm - i, new Date(today).getUTCDate()) + 12 * 3600_000),
      });
    }
  }

  // ── Transactions ──
  let n = 0;
  const txn = (account: string, date: number, cents: number, description: string, category: string, categoryDetailed: string, merchantName: string | null = null, paysDebt: string | null = null) => {
    if (date < start || date > today) return;
    const id = `${DEMO_ID_PREFIX}txn_${String(n++).padStart(5, '0')}`;
    rows.transactions.push({
      id, accountId: accountId(account), userId: ownerOf.get(accountId(account))!, externalId: id, amountCents: cents, date: iso(date), description, merchantName, category, categoryDetailed,
      pending: date >= today - DAY_MS && account !== PAYROLL_ACCOUNT,
      ...(paysDebt ? { linkedDebtAccountId: accountId(paysDebt), debtLinkSource: 'user' } : {}),
    });
  };

  for (const p of alexPay(start, today)) txn(PAYROLL_ACCOUNT, p.date, -p.cents, INCOME.alex.employer, 'INCOME', 'INCOME_WAGES');
  for (const p of samPay(start, today, random)) {
    txn(PAYROLL_ACCOUNT, p.date, -p.cents, INCOME.sam.payer, 'INCOME', 'INCOME_WAGES');
    // Sam keeps some spending money in a separate checking account.
    txn(PAYROLL_ACCOUNT, p.date + DAY_MS, 30_000, 'TRANSFER TO SAM CHECKING', 'TRANSFER_OUT', 'TRANSFER_OUT_ACCOUNT_TRANSFER');
    txn('sam_checking', p.date + DAY_MS, -30_000, 'TRANSFER FROM JOINT CHECKING', 'TRANSFER_IN', 'TRANSFER_IN_ACCOUNT_TRANSFER');
  }

  for (let m = 0; m <= 13; m++) {
    const y = new Date(Date.UTC(ty, tm - 13 + m, 1)).getUTCFullYear();
    const mo = new Date(Date.UTC(ty, tm - 13 + m, 1)).getUTCMonth();
    const days = daysIn(y, mo);

    for (const p of SPENDING) {
      if (p.months && !p.months.includes(mo + 1)) continue;
      const dates = p.day !== undefined ? [p.day] : Array.from({ length: p.perMonth ?? 1 }, () => 1 + Math.floor(random() * days));
      for (const day of dates) {
        const cents = Math.round(p.cents * (1 + ((random() * 2 - 1) * (p.jitterBps ?? 0)) / 10_000));
        txn(p.account, dateIn(y, mo, day), cents, p.description, p.category, p.categoryDetailed, p.merchantName ?? null);
      }
    }

    // Debt payments out of the joint account. Bank data files these as loan payments, not spending.
    for (const { connection: c, account: a } of allAccounts()) {
      const t = a.terms;
      if (!isDebt(a) || !t?.minimumPaymentCents) continue;
      const due = dateIn(y, mo, t.dueDay);
      if (t.isOverdue && due > today - 40 * DAY_MS) continue;
      const paid = due - 3 * DAY_MS;
      const detail = PAYMENT_DETAIL[a.subtype] ?? 'LOAN_PAYMENTS_OTHER_PAYMENT';
      const label = c.linked ? `${c.institutionName.toUpperCase()} PAYMENT` : `${a.name.toUpperCase()} PAYMENT`;
      if (a.payment) txn(PAYROLL_ACCOUNT, paid, t.minimumPaymentCents, a.payment.description, a.payment.category, a.payment.categoryDetailed, null, a.key);
      else txn(PAYROLL_ACCOUNT, paid, t.minimumPaymentCents, label, 'LOAN_PAYMENTS', detail, null, a.key);
      if (c.linked && a.type === 'credit') txn(a.key, paid, -t.minimumPaymentCents, 'PAYMENT - THANK YOU', 'LOAN_PAYMENTS', detail);
    }
    const storeCard = CONNECTIONS.flatMap((c) => c.accounts).find((a) => a.key === 'store_card')!;
    txn(PAYROLL_ACCOUNT, dateIn(y, mo, 9), storeCard.manualTerms!.minimumPaymentCents!, 'MEADOW RETAIL BANK PAYMENT', 'LOAN_PAYMENTS', PAYMENT_DETAIL['credit card']!, null, 'store_card');
    txn(PAYROLL_ACCOUNT, dateIn(y, mo, 20), ORTHODONTICS_PLAN_CENTS, 'BRIGHT SMILES PAYMENT PLAN', 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_OTHER_PAYMENT');
  }

  rows.transactions.sort((a, b) => a.date.localeCompare(b.date) || a.id!.localeCompare(b.id!));
  return rows;
}
