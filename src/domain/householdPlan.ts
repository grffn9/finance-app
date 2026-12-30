// The household plan's arithmetic (docs/household-plan.md): paydays, the pay period, what is safe to spend, the
// payday list, the monthly picture, funds, card watch, warnings and what-if. Pure: plain inputs and an ISO `today`,
// no database. Money is integer cents and days are YYYY-MM-DD. Wherever the data is ambiguous, it takes the reading
// that makes less money look safe to spend.

import { spendingExclusion } from './categorization.js';
import { cycleStatus, shiftDueDate } from './debtPayments.js';
import type {
  CardWatch,
  HouseholdPlanView,
  MonthlyPicture,
  PaydayItem,
  PlanBonusView,
  PlanFundKind,
  PlanFundView,
  PlanIncomeView,
  PlanMemberView,
  PlanPayFrequency,
  PlanStrategyId,
  PlanWarning,
  SafeToSpend,
  WhatIfInput,
  WhatIfOutcome,
  WhatIfResult,
} from './householdPlanTypes.js';
import { afterPayment, allocatePayments, type PlanDebt, planMonth, type PlanTerms, simulatePlan, strategyOrder, toPlanDebt } from './payoff.js';
import { addCadence, addDays, addMonths, daysBetween, defaultToleranceCents, OVERDUE_GRACE_DAYS, type RecurringCadence } from './recurring.js';
import { paycheckMonthlyCents } from './spending.js';

/** Days the projection looks ahead (today included), or up to the next payday when that is later. */
export const PROJECTION_DAYS = 35;
/** A card this far above its starting balance is reported as filling back up. */
export const CARD_RISE_CENTS = 2_500;
const INCOME_ENDING_MONTHS = 18;

// ─── Inputs ───────────────────────────────────────────────────────────────────

export interface IncomeInput {
  id: string;
  userId: string;
  ownerDisplayName: string;
  label: string;
  netCents: number;
  payFrequency: PlanPayFrequency;
  anchorPayday: string;
  endsOn: string | null;
}

export interface FundInput {
  id: string;
  name: string;
  kind: PlanFundKind;
  targetCents: number;
  dueDate: string | null;
  monthlyCents: number;
  savedCents: number;
  /**
   * `savedCents` as the checking balance already shows it: without contributions ticked since the balance was
   * read (the projection still takes those off), and with money taken out since then put back.
   */
  settledSavedCents: number;
}

export interface BillPayment {
  date: string;
  description: string;
  merchantName: string | null;
  category: string | null;
  linkedDebtAccountId: string | null;
  categoryTargetId: string | null;
}

export interface BillInput {
  id: string;
  payee: string;
  cadence: RecurringCadence;
  expectedAmountCents: number;
  amountToleranceCents: number;
  lastPaidDate: string | null;
  lastPaidCents: number | null;
  nextDueDate: string;
  /** Payments linked to the bill, latest first. */
  payments: readonly BillPayment[];
}

/** A shared debt: a DebtView (src/services/debtService.ts) plus the payments linked to it, each counted once (`linkedPayments`). */
export interface HouseholdDebt extends PlanTerms {
  name: string;
  nextPaymentDueDate: string | null;
  /** "manual" when the due date is the owner's "due on the Nth" rule, which moves on by itself once it passes. */
  dueDateSource: 'provider' | 'manual' | null;
  /** That rule's N; `nextPaymentDueDate` may clamp it (31 → 28). Null for any other date. */
  manualPaymentDueDay: number | null;
  paymentMatch: string | null;
  cycleEnd: string;
  cycleStart: string;
  paidThisCycleCents: number;
  paidThisCycle: boolean;
  responsibility?: { paidBy: string } | null;
  payments: ReadonlyArray<{ date: string; cents: number }>;
}

export interface CardInput {
  accountId: string;
  name: string;
  ownerDisplayName: string;
  balanceCents: number;
  startBalanceCents: number | null;
}

export interface CheckInput {
  periodStart: string;
  itemKey: string;
  amountCents: number;
  doneBy: string;
  /** Local day it was ticked. */
  day: string;
  /** The checking balances were read after it was ticked, so they already show the payment. */
  settled: boolean;
}

/** A transaction on a shared bank account or card. */
export interface BankTransaction extends Omit<BillPayment, 'categoryTargetId'> {
  accountId: string;
  onCard: boolean;
  /** Positive = money out. */
  amountCents: number;
  pending: boolean;
}

export interface PlanInput {
  today: string;
  startDate: string;
  cushionCents: number;
  extraDebtMonthlyCents: number;
  strategyId: PlanStrategyId;
  incomes: readonly IncomeInput[];
  /** Shared checking money; null without a shared checking account. */
  checkingCents: number | null;
  /** Whether a checking account is shared, with or without a known balance. */
  checkingShared: boolean;
  savingsCents: number;
  /** Funds in use (not archived). */
  funds: readonly FundInput[];
  bills: readonly BillInput[];
  debts: readonly HouseholdDebt[];
  /** Shared, active everyday targets and their monthly equivalents. */
  targets: ReadonlyArray<{ id: string; monthlyCents: number }>;
  checks: readonly CheckInput[];
  cards: readonly CardInput[];
  transactions: readonly BankTransaction[];
  /** Day of the oldest shared bank transaction, however old; null without one. */
  dataSince: string | null;
  /** Shared banks whose connection isn't working. */
  staleBanks: readonly string[];
  /** Shared accounts whose bank never sent a balance, which count as 0. */
  missingBalances: readonly string[];
  /** Shared accounts whose bank left the balance out of its last sync, so an earlier one is used. */
  oldBalances: readonly string[];
}

const sum = <T>(items: readonly T[], cents: (item: T) => number) => items.reduce((s, i) => s + cents(i), 0);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const laterOf = (a: string, b: string) => (a > b ? a : b);
const earlierOf = (a: string, b: string) => (a < b ? a : b);

// ─── Paydays ──────────────────────────────────────────────────────────────────

type Schedule = Pick<IncomeInput, 'payFrequency' | 'anchorPayday' | 'endsOn'>;

const dayOfMonth = (iso: string) => Number(iso.slice(8));
const monthStart = (iso: string) => `${iso.slice(0, 7)}-01`;
/** Day `day` of the month starting `first`, clamped to its last day. */
const clampedDay = (first: string, day: number) => earlierOf(addDays(first, day - 1), addDays(addMonths(first, 1), -1));

/** The two days of the month a semi-monthly income pays on; 31 is the last day. */
function semiMonthlyDays(anchor: string): [number, number] {
  const day = dayOfMonth(anchor);
  const isLastDay = addDays(anchor, 1).endsWith('-01');
  if (day === 15 || isLastDay) return [15, 31];
  return day < 15 ? [day, day + 15] : [day - 15, day];
}

/** Every scheduled payday from `from` to `to`, oldest first, none after `endsOn`. The anchor is one of them, and the schedule runs both ways from it. */
export function paydaysBetween(income: Schedule, from: string, to: string): string[] {
  const last = income.endsOn === null ? to : earlierOf(income.endsOn, to);
  const out: string[] = [];
  if (income.payFrequency === 'WEEKLY' || income.payFrequency === 'BIWEEKLY') {
    const step = income.payFrequency === 'WEEKLY' ? 7 : 14;
    const first = Math.ceil(daysBetween(income.anchorPayday, from) / step) * step;
    for (let day = addDays(income.anchorPayday, first); day <= last; day = addDays(day, step)) out.push(day);
    return out;
  }
  const days = income.payFrequency === 'MONTHLY' ? [dayOfMonth(income.anchorPayday)] : semiMonthlyDays(income.anchorPayday);
  for (let month = monthStart(from); month <= last; month = addMonths(month, 1)) {
    for (const d of days) {
      const day = clampedDay(month, d);
      if (day >= from && day <= last) out.push(day);
    }
  }
  return out;
}

/** Paydays still to come from `from` on. An anchor ahead of today is the first one: a new job doesn't pay before it. */
const upcomingPaydays = (income: Schedule, today: string, from: string, to: string) =>
  paydaysBetween(income, income.anchorPayday > today ? laterOf(from, income.anchorPayday) : from, to);

/** First payday on or after `from` (itself today or later); null once the income has ended. */
export function nextPayday(income: Schedule, today: string, from: string = today): string | null {
  const start = income.anchorPayday > today ? laterOf(from, income.anchorPayday) : from;
  return paydaysBetween(income, start, addDays(start, 31))[0] ?? null;
}

const lastPayday = (income: Schedule, before: string) => paydaysBetween(income, addDays(before, -31), before).at(-1) ?? null;

/** Already paying: its anchor has passed, or is no more than one pay cycle ahead (somebody typed in their next payday). */
export const hasStarted = (income: Schedule, today: string) =>
  income.anchorPayday <= today || (lastPayday({ ...income, endsOn: null }, addDays(income.anchorPayday, -1)) ?? income.anchorPayday) <= today;

const latestOf = (days: ReadonlyArray<string | null>) => days.reduce<string | null>((a, b) => (b !== null && (a === null || b > a) ? b : a), null);
const soonestOf = (days: ReadonlyArray<string | null>) => days.reduce<string | null>((a, b) => (b !== null && (a === null || b < a) ? b : a), null);

export interface PlanPeriod {
  start: string;
  end: string;
  nextPayday: string;
  /** First day of the period before it; null when there was none. */
  previousStart: string | null;
}

/** The latest payday of any income to the day before the next one; null when no payday is ahead. */
export function currentPeriod(incomes: readonly IncomeInput[], today: string): PlanPeriod | null {
  const next = soonestOf(incomes.map((i) => nextPayday(i, today, addDays(today, 1))));
  if (next === null) return null;
  const paying = incomes.filter((i) => hasStarted(i, today));
  const latest = (before: string) => latestOf(paying.map((i) => lastPayday(i, before))) ?? latestOf(incomes.map((i) => lastPayday(i, before)));
  const start = latest(today) ?? today;
  return { start, end: addDays(next, -1), nextPayday: next, previousStart: latest(addDays(start, -1)) };
}

/** A monthly amount's share of `days` days. */
export const prorateCents = (monthlyCents: number, days: number) => Math.round((monthlyCents * 12 * days) / 365);

// ─── Debts and bills ──────────────────────────────────────────────────────────

/** Debts the household pays, without the ones somebody else pays. */
export const householdDebts = <D extends Pick<HouseholdDebt, 'responsibility'>>(debts: readonly D[]) => debts.filter((d) => (d.responsibility ?? null) === null);

/** The minimum on what is owed: 0 when nothing is owed or no minimum is known. A debt with no balance reported still counts. */
function minimumDue(d: Pick<HouseholdDebt, 'balanceOwedCents' | 'minimumPaymentCents'>): number {
  const minimum = Math.max(0, d.minimumPaymentCents ?? 0);
  return d.balanceOwedCents === null ? minimum : Math.min(minimum, Math.max(0, d.balanceOwedCents));
}

/**
 * Bills to count, without the ones that are payments on a debt whose minimum the plan already counts. A bill is a
 * debt's payment when a payment on it is linked to the debt, or its text contains the debt's payment text, or its
 * payments are filed as loan payments and its amount is about that debt's minimum. A loan payment that fits no
 * counted debt stays a bill, so it is never dropped.
 */
export function billsWithoutDebtPayments(bills: readonly BillInput[], debts: readonly HouseholdDebt[]): BillInput[] {
  const counted = householdDebts(debts).filter((d) => minimumDue(d) > 0);
  const claimed = new Set<string>();
  const unmatched = bills.filter((b) => {
    const texts = [{ description: b.payee, merchantName: null }, ...b.payments];
    const debt = counted.find((d) => {
      if (b.payments.some((p) => p.linkedDebtAccountId === d.accountId)) return true;
      const match = d.paymentMatch?.trim().toLowerCase();
      return !!match && texts.some((t) => spendingExclusion({ ...t, category: null, linkedDebtAccountId: null }, [match]) === 'debtPayment');
    });
    if (debt) claimed.add(debt.accountId);
    return !debt;
  });
  return unmatched.filter((b) => {
    if (b.payments[0]?.category !== 'LOAN_PAYMENTS') return true;
    const tolerance = Math.max(b.amountToleranceCents, defaultToleranceCents(b.expectedAmountCents));
    const debt = counted.find((d) => !claimed.has(d.accountId) && Math.abs((d.minimumPaymentCents ?? 0) - b.expectedAmountCents) <= tolerance);
    if (debt) claimed.add(debt.accountId);
    return !debt;
  });
}

/** One payment the household owes: a bill or a debt minimum on one due date. */
interface Due {
  key: string;
  kind: 'bill' | 'debt';
  label: string;
  amountCents: number;
  /** Null when no due date is known. */
  dueDate: string | null;
  /** Day the projection takes it off checking: the due date, or today when that has passed or isn't known. */
  chargeOn: string;
  paidByBank: boolean;
  /** Ticked in this period or, for one already due before it, in an earlier one. */
  ticked: boolean;
}

interface DueContext {
  today: string;
  startDate: string;
  period: PlanPeriod;
  horizon: string;
  checks: readonly CheckInput[];
  incomes: readonly IncomeInput[];
}

/**
 * The last day a tick covers: the end of the pay period it was made in, because that period's list asked for
 * everything due by then and nothing later. Only the period's start is stored, so the end comes from the paydays as
 * they are set up now; when they give none, it is the day of the tick.
 */
function tickCoversThrough(check: CheckInput, { incomes, today }: Pick<DueContext, 'incomes' | 'today'>): string {
  const from = addDays(check.day, 1);
  const next = soonestOf(incomes.filter((i) => hasStarted(i, today)).map((i) => paydaysBetween(i, from, addDays(from, 31))[0] ?? null));
  return next === null ? check.day : addDays(next, -1);
}

/**
 * A bill's unpaid due dates up to the horizon. Every one missed since the plan started counts (each could have been
 * ticked), and at most one from before it.
 */
function billDues(bill: BillInput, { today, startDate, horizon, checks }: DueContext): Due[] {
  const cycleDays = { weekly: 7, monthly: 31, annual: 366 }[bill.cadence];
  let n = Math.max(0, Math.floor(daysBetween(bill.nextDueDate, startDate) / cycleDays) - 1);
  const days: string[] = [];
  for (let due = addCadence(bill.nextDueDate, bill.cadence, n); due <= horizon; due = addCadence(bill.nextDueDate, bill.cadence, ++n)) days.push(due);
  const early = days.filter((d) => d < startDate && d < today);
  return days.slice(Math.max(0, early.length - 1)).map((due) => {
    const key = `bill:${bill.id}:${due}`;
    return {
      key, kind: 'bill', label: bill.payee, amountCents: bill.expectedAmountCents, dueDate: due, chargeOn: laterOf(due, today),
      paidByBank: false, ticked: checks.some((c) => c.itemKey === key),
    };
  });
}

/** A debt's minimums up to the horizon, with the current one's paid state from the debt's own payment cycle. */
function debtDues(debt: HouseholdDebt, ctx: DueContext): Due[] {
  const { today, startDate, period, horizon, checks } = ctx;
  const minimum = minimumDue(debt);
  if (minimum === 0) return [];
  const key = `debt:${debt.accountId}`;
  const ticks = checks.filter((c) => c.itemKey === key);
  const tickedNow = ticks.some((c) => c.periodStart === period.start);
  const tickedEarlier = (due: string) => ticks.some((c) => tickCoversThrough(c, ctx) >= due);
  const dueAway = (due: string, months: number) => shiftDueDate(due, months, debt.manualPaymentDueDay);
  const isTicked = (due: string) => due <= period.end && (tickedNow || (due < period.start && tickedEarlier(due)));
  const make = (dueDate: string | null, chargeOn: string, paidByBank: boolean, ticked: boolean, amountCents = minimum): Due => ({
    key, kind: 'debt', label: debt.name, amountCents, dueDate, chargeOn: laterOf(chargeOn, today), paidByBank, ticked,
  });
  /** What is left of the minimum after a part payment; the whole minimum once it is paid, to show what was due. */
  const rest = (paid: boolean, paidCents: number) => (paid ? minimum : Math.max(1, minimum - paidCents));
  const partly = rest(debt.paidThisCycle, debt.paidThisCycleCents);
  const due = debt.nextPaymentDueDate;

  if (due === null) {
    // No due date: one minimum per calendar month, wanted now, and the next on the first of each month.
    const out = [make(null, today, debt.paidThisCycle, tickedNow || tickedEarlier(debt.cycleStart), partly)];
    const nextCycle = addDays(debt.cycleEnd, 1);
    for (let n = 0, day = nextCycle; day <= horizon; day = addMonths(nextCycle, ++n)) out.push(make(day, day, false, isTicked(day)));
    return out;
  }

  // The payment cycle runs from just after `previous` to `current`.
  const passed = due < today;
  const previous = passed ? due : dueAway(due, -1);
  const ownCycle = cycleStatus({ ...debt, nextPaymentDueDate: previous }, debt.payments, previous);
  const previousPaid = ownCycle.paidThisCycle;
  // A payment that posts up to a few days after a due date nobody had paid was for that date, not the next one.
  const graceEnd = addDays(previous, OVERDUE_GRACE_DAYS);
  const inGrace = previousPaid ? 0 : sum(debt.payments.filter((p) => p.date > previous && p.date <= graceEnd), (p) => p.cents);
  const paidLate = !previousPaid && (passed ? debt.paidThisCycle : inGrace > 0 && ownCycle.paidThisCycleCents + inGrace >= minimum);
  const currentPaid = debt.paidThisCycle && !(paidLate && (passed || debt.paidThisCycleCents - inGrace < minimum));

  const out: Due[] = [];
  // A bank's date that moved on says the old one is dealt with. A "due on the Nth" date moves on whether or not it was paid.
  if (passed || (debt.dueDateSource === 'manual' && previous >= earlierOf(startDate, period.start))) {
    out.push(make(previous, today, previousPaid || paidLate, isTicked(previous), rest(previousPaid || paidLate, ownCycle.paidThisCycleCents)));
  }
  for (let n = passed ? 1 : 0, day = dueAway(due, n); day <= horizon; day = dueAway(due, ++n)) {
    if (day < today) continue;
    const isCurrent = n === (passed ? 1 : 0);
    out.push(make(day, day, isCurrent && currentPaid, isTicked(day), isCurrent && !currentPaid && inGrace === 0 && (!passed || previousPaid) ? partly : minimum));
  }
  return out;
}

const isOpen = (d: Due) => !d.paidByBank && !d.ticked;

// ─── The payday list ──────────────────────────────────────────────────────────

/** Card purchases since the plan started. Earlier ones are part of the balance it starts from, not new spending to pay back. */
const purchasesBetween = (input: PlanInput, from: string, to: string) =>
  input.transactions.filter((t) => t.onCard && isPurchase(t) && t.date >= laterOf(from, input.startDate) && t.date <= to);
/** Money spent rather than moved. Money in never cancels it: on a card it could as well be a payment as a refund. */
const isPurchase = (t: BankTransaction, matches: readonly string[] = []) => t.amountCents > 0 && spendingExclusion(t, matches) === null;

/** What a fund takes for `days` days, never past its target. */
const contribution = (fund: Pick<FundInput, 'monthlyCents'>, days: number, roomCents: number) => Math.min(prorateCents(fund.monthlyCents, days), Math.max(0, roomCents));
const fundRoom = (f: FundInput) => f.targetCents - f.savedCents;
/** Tax first: it is owed whatever else happens. */
const fundOrder = <F extends Pick<FundInput, 'kind'>>(funds: readonly F[]) => [...funds].sort((a, b) => Number(b.kind === 'tax') - Number(a.kind === 'tax'));

const toPlanDebts = (debts: readonly HouseholdDebt[]): PlanDebt[] => debts.map(toPlanDebt);
const owedCents = (debts: readonly HouseholdDebt[]) => sum(debts, (d) => Math.max(0, d.balanceOwedCents ?? 0));

function targetDebt(debts: readonly HouseholdDebt[], strategy: PlanStrategyId) {
  const id = strategyOrder(toPlanDebts(debts), strategy)?.[0]?.accountId;
  return debts.find((d) => d.accountId === id) ?? null;
}

interface Schedules {
  period: PlanPeriod;
  horizon: string;
  dues: Due[];
}

function schedules(input: PlanInput, period: PlanPeriod): Schedules {
  const horizon = laterOf(addDays(input.today, PROJECTION_DAYS - 1), period.nextPayday);
  const ctx: DueContext = { today: input.today, startDate: input.startDate, period, horizon, checks: input.checks, incomes: input.incomes };
  const dues = [
    ...billsWithoutDebtPayments(input.bills, input.debts).flatMap((b) => billDues(b, ctx)),
    ...householdDebts(input.debts).flatMap((d) => debtDues(d, ctx)),
  ];
  return { period, horizon, dues };
}

/** What to pay from this paycheck, in order. */
export function paydayList(input: PlanInput, { period, dues }: Schedules): PaydayItem[] {
  const checks = new Map(input.checks.filter((c) => c.periodStart === period.start).map((c) => [c.itemKey, c]));
  const items: PaydayItem[] = [];
  const add = (item: Omit<PaydayItem, 'done' | 'doneBy' | 'paidByBank'>, paidByBank = false) => {
    const check = checks.get(item.key);
    items.push({ ...item, amountCents: check?.amountCents ?? item.amountCents, done: paidByBank || check !== undefined, paidByBank, doneBy: check?.doneBy ?? null });
  };

  const listed = dues.filter((d) => d.dueDate === null ? d.chargeOn === input.today : d.dueDate <= period.end);
  for (const key of new Set(listed.map((d) => d.key))) {
    const all = listed.filter((d) => d.key === key);
    const open = all.filter(isOpen);
    const paid = all.filter((d) => d.paidByBank);
    // Ticked in an earlier period and nothing new due: that list already showed it.
    if (open.length === 0 && paid.length === 0 && !checks.has(key)) continue;
    const shown = open.length > 0 ? open : paid.length > 0 ? paid : all;
    const { kind, label, dueDate } = shown[0]!;
    add({ key, kind, label, dueDate, amountCents: sum(shown, (d) => d.amountCents) }, all.every((d) => d.paidByBank));
  }
  for (const b of billsWithoutDebtPayments(input.bills, input.debts)) {
    if (b.lastPaidDate === null || b.lastPaidDate < period.start || b.lastPaidDate > input.today) continue;
    const key = `bill:${b.id}:${b.lastPaidDate}`;
    if (!items.some((i) => i.key === key)) add({ key, kind: 'bill', label: b.payee, dueDate: b.lastPaidDate, amountCents: b.lastPaidCents ?? b.expectedAmountCents }, true);
  }
  for (const d of householdDebts(input.debts)) {
    // Ticked, and its due date has since moved past this period.
    const key = `debt:${d.accountId}`;
    if (checks.has(key) && !items.some((i) => i.key === key)) add({ key, kind: 'debt', label: d.name, dueDate: null, amountCents: 0 });
  }
  items.sort((a, b) => byText(a.dueDate ?? input.today, b.dueDate ?? input.today) || byText(a.label, b.label) || byText(a.key, b.key));

  const days = daysBetween(period.start, period.nextPayday);
  const cards = period.previousStart === null ? 0 : sum(purchasesBetween(input, period.previousStart, addDays(period.start, -1)), (t) => t.amountCents);
  if (cards > 0 || checks.has('cards')) add({ key: 'cards', kind: 'cards', label: 'Pay back new card purchases', amountCents: cards, dueDate: null });
  for (const f of fundOrder(input.funds)) {
    const amountCents = contribution(f, days, fundRoom(f));
    if (amountCents > 0 || checks.has(`fund:${f.id}`)) add({ key: `fund:${f.id}`, kind: 'fund', label: f.name, amountCents, dueDate: null });
  }
  const debts = householdDebts(input.debts);
  const target = targetDebt(debts, input.strategyId);
  const extra = target ? Math.min(prorateCents(input.extraDebtMonthlyCents, days), owedCents(debts)) : 0;
  if (extra > 0 || checks.has('extra')) add({ key: 'extra', kind: 'extra', label: target ? `Extra to ${target.name}` : 'Extra to debt', amountCents: extra, dueDate: null });
  return items;
}

// ─── Safe to spend ────────────────────────────────────────────────────────────

/** Ticked items whose money the checking balance still shows, because it was read before they were ticked. */
function unsettledCents(input: PlanInput, period: PlanPeriod, items: readonly PaydayItem[]): number {
  const seenByBank = (c: CheckInput) => {
    if (c.periodStart === period.start && items.some((i) => i.key === c.itemKey && i.paidByBank)) return true;
    const [kind, id, due] = c.itemKey.split(':');
    const bill = kind === 'bill' ? input.bills.find((b) => b.id === id) : undefined;
    return bill !== undefined && due !== undefined && bill.nextDueDate > due;
  };
  return sum(input.checks.filter((c) => !c.settled && !seenByBank(c)), (c) => c.amountCents);
}

export function safeToSpend(input: PlanInput, plan: Schedules | null, items: readonly PaydayItem[]): SafeToSpend {
  const { today } = input;
  const base = {
    checkingShared: input.checkingShared,
    checkingCents: input.checkingCents ?? 0,
    cushionCents: input.cushionCents,
    fundsHeldInCheckingCents: Math.max(0, sum(input.funds, (f) => Math.max(0, f.settledSavedCents)) - Math.max(0, input.savingsCents)),
    newCardPurchasesCents: plan === null ? 0 : sum(purchasesBetween(input, plan.period.start, today), (t) => t.amountCents),
  };
  if (plan === null || input.checkingCents === null) return { ...base, amountCents: null, shortCents: 0, through: plan?.period.end ?? null, tightestDay: null };

  const { period, horizon, dues } = plan;
  const change = new Map<string, number>();
  const move = (day: string, cents: number) => change.set(day, (change.get(day) ?? 0) + cents);

  // Today's paycheck isn't added: it may already be in the balance.
  const paydays = new Set<string>();
  for (const i of input.incomes) {
    for (const day of upcomingPaydays(i, today, addDays(today, 1), horizon)) {
      move(day, i.netCents);
      paydays.add(day);
    }
  }
  for (const d of dues) if (isOpen(d)) move(d.chargeOn, -d.amountCents);
  for (const i of items) if ((i.kind === 'cards' || i.kind === 'fund' || i.kind === 'extra') && !i.done) move(today, -i.amountCents);
  move(today, -unsettledCents(input, period, items));

  // Funds and extra debt money again on each payday, for the period it starts.
  const planned = (key: string) => items.find((i) => i.key === key && !i.done)?.amountCents ?? 0;
  const room = new Map(input.funds.map((f) => [f.id, fundRoom(f) - planned(`fund:${f.id}`)]));
  let extraRoom = owedCents(householdDebts(input.debts)) - planned('extra');
  for (const day of [...paydays].sort()) {
    const next = soonestOf(input.incomes.map((i) => nextPayday(i, today, addDays(day, 1))));
    const days = next === null ? 31 : daysBetween(day, next);
    for (const f of input.funds) {
      const cents = contribution(f, days, room.get(f.id)!);
      room.set(f.id, room.get(f.id)! - cents);
      move(day, -cents);
    }
    const extra = Math.max(0, Math.min(prorateCents(input.extraDebtMonthlyCents, days), extraRoom));
    extraRoom -= extra;
    move(day, -extra);
  }

  // Until the next payday, everyday spending comes out of the figure itself.
  const everydayCents = sum(input.targets, (t) => t.monthlyCents);
  let balance = input.checkingCents;
  let lowest = Number.POSITIVE_INFINITY;
  let tightestDay = today;
  for (let day = today; day <= horizon; day = addDays(day, 1)) {
    balance += change.get(day) ?? 0;
    const everyday = day < period.nextPayday ? 0 : Math.ceil((everydayCents * 12 * (daysBetween(period.nextPayday, day) + 1)) / 365);
    if (balance - everyday < lowest) {
      lowest = balance - everyday;
      tightestDay = day;
    }
  }
  const left = lowest - base.cushionCents - base.fundsHeldInCheckingCents - base.newCardPurchasesCents;
  return { ...base, amountCents: Math.max(0, left), shortCents: Math.max(0, -left), through: period.end, tightestDay };
}

// ─── Monthly picture, funds and cards ─────────────────────────────────────────

const billMonthlyCents = (b: BillInput) =>
  b.cadence === 'weekly' ? Math.ceil((b.expectedAmountCents * 52) / 12) : b.cadence === 'annual' ? Math.ceil(b.expectedAmountCents / 12) : b.expectedAmountCents;

/** Paying now: started, and with a payday still to come. */
const isPaying = (i: IncomeInput, today: string) => hasStarted(i, today) && nextPayday(i, today) !== null;

/** Averages over up to three complete months that the shared bank data covers from their first day. */
export function actualMonths(input: PlanInput): MonthlyPicture['actual'] {
  const thisMonth = monthStart(input.today);
  let months = 0;
  while (months < 3 && input.dataSince !== null && input.dataSince <= addMonths(thisMonth, -(months + 1))) months++;
  if (months === 0) return null;
  const from = addMonths(thisMonth, -months);
  const rows = input.transactions.filter((t) => !t.pending && t.date >= from && t.date < thisMonth);
  const matches = input.debts.flatMap((d) => d.paymentMatch?.trim().toLowerCase() || []);
  const average = (cents: number) => Math.round(cents / months);
  return {
    months,
    moneyInCents: average(sum(rows.filter((t) => !t.onCard && t.amountCents < 0 && spendingExclusion(t, matches) === null), (t) => -t.amountCents)),
    spendingCents: average(sum(rows.filter((t) => isPurchase(t, matches)), (t) => t.amountCents)),
    // Paid from bank accounts only: the same payment also shows on the card it went to.
    debtPaymentsCents: average(sum(rows.filter((t) => !t.onCard && t.amountCents > 0 && spendingExclusion(t, matches) === 'debtPayment'), (t) => t.amountCents)),
    newCardPurchasesCents: average(sum(rows.filter((t) => t.onCard && isPurchase(t)), (t) => t.amountCents)),
  };
}

export function monthlyPicture(input: PlanInput, counted = billsWithoutDebtPayments(input.bills, input.debts)): MonthlyPicture {
  const debts = householdDebts(input.debts);
  const targetIds = new Set(input.targets.map((t) => t.id));
  const bills = counted.filter((b) => !targetIds.has(b.payments[0]?.categoryTargetId ?? ''));
  const figures = {
    incomeCents: sum(input.incomes.filter((i) => isPaying(i, input.today)), (i) => paycheckMonthlyCents(i.payFrequency, i.netCents)),
    debtMinimumsCents: sum(debts, minimumDue),
    billsCents: sum(bills, billMonthlyCents),
    everydayTargetsCents: sum(input.targets, (t) => t.monthlyCents),
    fundsCents: sum(input.funds.filter((f) => fundRoom(f) > 0), (f) => f.monthlyCents),
    extraDebtCents: owedCents(debts) > 0 ? input.extraDebtMonthlyCents : 0,
  };
  const { incomeCents, ...out } = figures;
  return { ...figures, leftCents: incomeCents - sum(Object.values(out), (c) => c), actual: actualMonths(input) };
}

export function fundView(f: FundInput, today: string): PlanFundView {
  const room = Math.max(0, fundRoom(f));
  // Under a month away (or past due), all of it is needed now.
  const neededMonthlyCents = f.dueDate === null ? null : Math.ceil((room * 365) / Math.max(365, daysBetween(today, f.dueDate) * 12));
  const { settledSavedCents: _, ...fund } = f;
  return { ...fund, neededMonthlyCents, onTrack: room === 0 || neededMonthlyCents === null || f.monthlyCents >= neededMonthlyCents };
}

// ─── Warnings ─────────────────────────────────────────────────────────────────

const dollars = (cents: number) => `$${(Math.ceil(cents / 100)).toLocaleString('en-US')}`;
const names = (list: readonly string[]) => (list.length <= 3 ? list.join(', ') : `${list.slice(0, 3).join(', ')} and ${list.length - 3} more`);

export function planWarnings(input: PlanInput, safe: SafeToSpend, cards: readonly CardWatch[], funds: readonly PlanFundView[], yourUnsharedAccounts: number): PlanWarning[] {
  const out: PlanWarning[] = [];
  const warn = (kind: PlanWarning['kind'], message: string) => out.push({ kind, message });
  if (safe.shortCents > 0) warn('short', `Checking is ${dollars(safe.shortCents)} short of what is planned. The tightest day is ${safe.tightestDay}.`);
  for (const c of cards) if ((c.changeCents ?? 0) > CARD_RISE_CENTS) warn('card-rising', `${c.name} is up ${dollars(c.changeCents!)} since the plan started.`);
  if (!input.funds.some((f) => f.kind === 'tax')) warn('tax-fund-missing', 'There is no tax fund yet. Setting some aside each payday means April is already covered.');
  for (const f of funds) if (!f.onTrack) warn('fund-behind', `${f.name} needs ${dollars(f.neededMonthlyCents!)} a month to be ready by ${f.dueDate}. It gets ${dollars(f.monthlyCents)} now.`);
  const soon = addMonths(input.today, INCOME_ENDING_MONTHS);
  for (const i of input.incomes) if (i.endsOn !== null && i.endsOn >= input.today && i.endsOn <= soon) warn('income-ending', `${i.label} is expected to end on ${i.endsOn}.`);
  const missing = householdDebts(input.debts).filter((d) => (d.balanceOwedCents === null || d.balanceOwedCents > 0) && (d.aprBps === null || d.minimumPaymentCents === null));
  if (missing.length > 0) warn('missing-terms', `Add the interest rate and minimum payment for ${names(missing.map((d) => d.name))}. Until then the plan leaves out part of what they cost.`);
  for (const bank of input.staleBanks) warn('stale-bank', `${bank} may need reconnecting. Until then its numbers can be out of date.`);
  if (input.missingBalances.length > 0) warn('missing-balance', `The bank sent no balance for ${names(input.missingBalances)}. Until it does, the plan's totals leave that out.`);
  if (input.oldBalances.length > 0) warn('old-balance', `The bank's last update had no balance for ${names(input.oldBalances)}. The plan uses the last one it sent, which can be out of date.`);
  if (yourUnsharedAccounts > 0) {
    warn('not-shared', yourUnsharedAccounts === 1 ? "One of your accounts isn't shared, so the plan leaves it out." : `${yourUnsharedAccounts} of your accounts aren't shared, so the plan leaves them out.`);
  }
  return out;
}

// ─── The whole plan, and what-if ──────────────────────────────────────────────

function payoffOutcome(debts: readonly PlanDebt[], extraCents: number, strategy: PlanStrategyId, today: string) {
  const outcome = simulatePlan(debts, extraCents, strategy);
  const months = outcome.months;
  return {
    totalOwedCents: sum(debts, (d) => d.balanceCents),
    debtFreeMonth: months === null || months === 0 ? null : planMonth(today.slice(0, 7), months),
    totalInterestCents: outcome.totalInterestCents,
  };
}

export interface PlanExtras {
  members: PlanMemberView[];
  bonuses: PlanBonusView[];
  yourUnsharedAccounts: number;
}

/** The plan as one member sees it. Only `yourUnsharedAccounts` and the not-shared warning depend on who is looking. */
export function buildHouseholdPlan(input: PlanInput, { members, bonuses, yourUnsharedAccounts }: PlanExtras): HouseholdPlanView {
  const { today } = input;
  const period = currentPeriod(input.incomes, today);
  const plan = period && schedules(input, period);
  const payday = plan ? paydayList(input, plan) : [];
  const safe = safeToSpend(input, plan, payday);
  const funds = fundOrder(input.funds).map((f) => fundView(f, today));
  const debts = householdDebts(input.debts);
  const target = targetDebt(debts, input.strategyId);
  const sinceStart = purchasesBetween(input, period?.start ?? input.startDate, today);
  const cards = input.cards.map((c): CardWatch => ({
    ...c,
    changeCents: c.startBalanceCents === null ? null : c.balanceCents - c.startBalanceCents,
    newPurchasesCents: sum(sinceStart.filter((t) => t.accountId === c.accountId), (t) => t.amountCents),
  }));
  return {
    asOf: today,
    startDate: input.startDate,
    cushionCents: input.cushionCents,
    extraDebtMonthlyCents: input.extraDebtMonthlyCents,
    strategyId: input.strategyId,
    members,
    incomes: input.incomes.map((i): PlanIncomeView => ({ ...i, nextPayday: nextPayday(i, today), monthlyCents: paycheckMonthlyCents(i.payFrequency, i.netCents) })),
    safeToSpend: safe,
    period: period && { start: period.start, end: period.end, nextPayday: period.nextPayday },
    payday,
    monthly: monthlyPicture(input),
    debt: {
      ...payoffOutcome(toPlanDebts(debts), input.extraDebtMonthlyCents, input.strategyId, today),
      cosignedCents: owedCents(input.debts) - owedCents(debts),
      target: target && { accountId: target.accountId, name: target.name },
    },
    cards,
    funds,
    bonuses,
    warnings: planWarnings(input, safe, cards, funds, yourUnsharedAccounts),
    yourUnsharedAccounts,
  };
}

/** Before and after. Ids that aren't in the plan are ignored here; the service refuses them. */
export function whatIf(input: PlanInput, change: WhatIfInput): WhatIfResult {
  // A payment on a debt that is gone afterwards isn't a bill either, so both sides use the same bills.
  const bills = billsWithoutDebtPayments(input.bills, input.debts);
  const outcome = (i: PlanInput, spendingCutCents: number, lumpSumCents: number): WhatIfOutcome & { lumpUsedCents: number } => {
    let debts = toPlanDebts(householdDebts(i.debts));
    const lumpUsedCents = Math.min(lumpSumCents, sum(debts, (d) => d.balanceCents));
    if (lumpUsedCents > 0) {
      // The lump sum goes to the target debt, and on to the next ones once that is paid.
      const paid = allocatePayments(debts.map((d) => ({ ...d, minimumPaymentCents: 0 })), lumpUsedCents, i.strategyId);
      // It comes on top of the minimums, so all of it goes to a card's highest APR first.
      debts = debts.map((d) => ({ ...afterPayment({ ...d, minimumPaymentCents: 0 }, paid.get(d.accountId) ?? 0), minimumPaymentCents: d.minimumPaymentCents }));
    }
    const balances = new Map(debts.map((d) => [d.accountId, d.balanceCents]));
    // Someone else's debts aren't in `balances`, and never count; a debt with no balance reported stays unknown.
    const after = i.debts.map((d) => ({ ...d, balanceOwedCents: d.balanceOwedCents === null ? null : (balances.get(d.accountId) ?? d.balanceOwedCents) }));
    const monthly = monthlyPicture({ ...i, debts: after }, bills);
    const cut = Math.min(spendingCutCents, monthly.billsCents + monthly.everydayTargetsCents);
    return { monthlyLeftCents: monthly.leftCents + cut, ...payoffOutcome(debts, i.extraDebtMonthlyCents, i.strategyId, i.today), lumpUsedCents };
  };
  const removed = new Set(change.removeDebts?.map((d) => d.accountId));
  const ended = new Set(change.endIncomeIds);
  const { lumpUsedCents: _, ...before } = outcome(input, 0, 0);
  const { lumpUsedCents, ...after } = outcome(
    {
      ...input,
      debts: input.debts.filter((d) => !removed.has(d.accountId)),
      incomes: input.incomes.filter((i) => !ended.has(i.id)),
      extraDebtMonthlyCents: input.extraDebtMonthlyCents + (change.extraDebtMonthlyCents ?? 0),
    },
    change.cutSpendingMonthlyCents ?? 0,
    change.lumpSumCents ?? 0,
  );
  return { before, after, cashNeededCents: sum(change.removeDebts ?? [], (d) => d.cashCostCents) + lumpUsedCents };
}
