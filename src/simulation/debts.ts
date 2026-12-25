import type { SimulationInputs } from './resolve.js';

/**
 * One debt as the engine carries it month to month. A card can hold several balances at different
 * APRs (purchase, balance transfer, cash advance, a promo), so the balance lives in buckets.
 * Months are indexes from the first simulated month (0).
 */

type DebtInput = SimulationInputs['debts'][number];

export interface Bucket {
  /** The rate this balance charges once any promo is over. */
  aprBps: number;
  balanceCents: number;
  /** On the promo rate until the debt's promo ends. */
  promo: boolean;
  /** Deferred-interest promos: interest at `aprBps` that comes due if the promo ends unpaid. */
  deferredCents: number;
}

export interface DebtState {
  id: string;
  name: string;
  isCard: boolean;
  /**
   * A card its owner pays in full every month: the balance at the start is one statement, still in
   * its grace period, and any part cash can't cover is carried as ordinary card debt (engine.ts).
   */
  paidInFull: boolean;
  isMortgage: boolean;
  /** A 401(k) loan: owed to yourself, so its payments go back into the account. */
  internal: boolean;
  /** A refinance offer may take it: not secured, not a mortgage, not a federal student loan, not a 401(k) loan. */
  refinanceable: boolean;
  creditLimitCents: number | null;
  /** Which interest deduction its interest can count toward, if it's flagged tax-deductible. */
  deduction: 'student' | 'mortgage' | null;
  /** Interest accrued and not yet paid: payments go to it first, and only paid interest is deductible. */
  unpaidInterestCents: number;
  /** The household member who owes it, when known: whose return its deduction goes on. */
  ownerUserId: string | null;
  regularAprBps: number;
  penalty: { aprBps: number | null; active: boolean; onTimeStreak: number; lateFeeCents: number };
  promo: { aprBps: number; lastMonth: number; deferredInterest: boolean } | null;
  /** Mortgages: escrow (taxes, insurance) and PMI, paid as spending rather than to the loan. */
  escrowCents: number;
  pmiCents: number;
  /** When PMI comes off: once the balance falls to `ltvBps` of the home's value as entered. */
  pmiDrop: { homeValueCents: number; ltvBps: number } | null;
  minimum: { rule: 'fixed' | 'percent' | 'percent_plus_interest'; fixedCents: number; percentBps: number; floorCents: number };
  buckets: Bucket[];
  /** Month index the balance first reached zero. */
  paidOffAt: number | null;
}

export const balanceOf = (d: DebtState) => d.buckets.reduce((s, b) => s + b.balanceCents, 0);

/** Monthly interest on a balance at an APR, rounded to the cent. */
export const monthlyInterest = (balanceCents: number, aprBps: number) => Math.round((balanceCents * aprBps) / 120_000);

/** A typical card late fee, when none was typed in. */
export const DEFAULT_CARD_LATE_FEE_CENTS = 3_000;
/** Payments in a row that end a penalty APR (the CARD Act's six-month review). */
const PENALTY_CURE_PAYMENTS = 6;

/** Turns YYYY-MM(-DD) into a month index from the first simulated month. */
export type MonthIndexOf = (date: string) => number;

export function createDebt(input: DebtInput, monthIndexOf: MonthIndexOf): DebtState {
  const aprBps = input.aprBps ?? 0;
  const buckets = splitBalance(input.balanceCents, aprBps, input.aprs);
  let promo: DebtState['promo'] = null;
  if (input.promoAprBps !== null && input.promoEndDate) {
    const lastMonth = monthIndexOf(input.promoEndDate);
    // The promo covers the balance reported at the promo rate (a 0% transfer), or else all of it.
    const atPromoRate = buckets.filter((b) => b.aprBps === input.promoAprBps);
    if (lastMonth >= 0) {
      for (const b of atPromoRate.length ? atPromoRate : buckets) Object.assign(b, { promo: true, aprBps });
      promo = { aprBps: input.promoAprBps, lastMonth, deferredInterest: input.deferredInterest };
    } else {
      // Over before the first simulated month: the reported promo rate no longer applies.
      for (const b of atPromoRate) b.aprBps = aprBps;
    }
  }
  const escrowCents = input.mortgage?.escrowMonthlyCents ?? 0;
  const pmiCents = input.mortgage?.pmiMonthlyCents ?? 0;
  const homeValueCents = input.mortgage?.homeValueCents ?? input.collateralValueCents;
  const ltvBps = input.mortgage?.pmiDropLtvBps;
  const isCard = input.type === 'credit';
  return {
    id: input.accountId,
    name: input.name,
    isCard,
    paidInFull: isCard && input.paidInFull === true,
    isMortgage: input.mortgage !== null,
    internal: false,
    // Refinancing federal student loans gives up their protections (income-driven plans, PSLF).
    refinanceable: !input.secured && input.mortgage === null && !input.student?.federal,
    creditLimitCents: input.creditLimitCents,
    deduction: deductionOf(input),
    unpaidInterestCents: 0,
    ownerUserId: input.ownerUserId,
    regularAprBps: aprBps,
    penalty: {
      aprBps: input.penaltyAprBps,
      active: input.isOverdue,
      onTimeStreak: 0,
      lateFeeCents: input.lateFeeCents ?? (isCard ? DEFAULT_CARD_LATE_FEE_CENTS : 0),
    },
    promo,
    escrowCents,
    pmiCents,
    pmiDrop: pmiCents > 0 && homeValueCents && ltvBps ? { homeValueCents, ltvBps } : null,
    minimum: {
      rule: input.minimumRule,
      // A mortgage payment includes escrow and PMI; only principal and interest reach the loan.
      fixedCents: Math.max(0, (input.minimumPaymentCents ?? 0) - escrowCents - pmiCents),
      percentBps: input.minimumPercentBps ?? 0,
      floorCents: input.minimumFloorCents ?? 0,
    },
    buckets,
    paidOffAt: input.balanceCents > 0 ? null : -1,
  };
}

const HOME_EQUITY_SUBTYPES = new Set(['home equity', 'home equity loan']);

/** Student loans and home loans flagged tax-deductible; other flagged debts have no deduction modelled. */
function deductionOf(input: DebtInput): DebtState['deduction'] {
  if (!input.taxDeductible) return null;
  if (input.student !== null || input.subtype === 'student') return 'student';
  if (input.mortgage !== null || HOME_EQUITY_SUBTYPES.has(input.subtype ?? '')) return 'mortgage';
  return null;
}

/**
 * Splits a balance by the per-balance APRs the bank reports. Whatever the reported balances don't
 * cover charges the debt's APR; if they add up to more than the balance, they're scaled down.
 */
function splitBalance(balanceCents: number, aprBps: number, aprs: DebtInput['aprs']): Bucket[] {
  const reported = aprs.filter((a) => (a.balanceSubjectCents ?? 0) > 0);
  const total = reported.reduce((s, a) => s + a.balanceSubjectCents!, 0);
  const scale = total > balanceCents ? balanceCents / total : 1;
  const buckets: Bucket[] = [];
  const add = (rate: number, cents: number) => {
    if (cents <= 0) return;
    const same = buckets.find((b) => b.aprBps === rate);
    if (same) same.balanceCents += cents;
    else buckets.push({ aprBps: rate, balanceCents: cents, promo: false, deferredCents: 0 });
  };
  let assigned = 0;
  for (const a of reported) {
    const cents = Math.round(a.balanceSubjectCents! * scale);
    add(a.bps, cents);
    assigned += cents;
  }
  add(aprBps, balanceCents - assigned);
  return buckets.length ? buckets : [{ aprBps, balanceCents: 0, promo: false, deferredCents: 0 }];
}

/**
 * A debt the household takes on mid-simulation: a 401(k) loan (`internal`) or a shortfall loan.
 * Starts empty; `borrow` adds to it.
 */
export function newLoan(id: string, name: string, aprBps: number, minimum: DebtState['minimum'], internal: boolean): DebtState {
  return {
    id, name, isCard: false, paidInFull: false, isMortgage: false, internal, refinanceable: !internal, creditLimitCents: null, deduction: null, unpaidInterestCents: 0, ownerUserId: null, regularAprBps: aprBps,
    penalty: { aprBps: null, active: false, onTimeStreak: 0, lateFeeCents: 0 },
    promo: null, escrowCents: 0, pmiCents: 0, pmiDrop: null, minimum,
    buckets: [{ aprBps, balanceCents: 0, promo: false, deferredCents: 0 }],
    paidOffAt: null,
  };
}

/** The rate a bucket charges in month `m`: a penalty APR overrides everything, then any promo. */
export function rateOf(d: DebtState, b: Bucket, m: number): number {
  if (d.penalty.active && d.penalty.aprBps !== null) return Math.max(d.penalty.aprBps, b.aprBps);
  return b.promo && d.promo && m <= d.promo.lastMonth ? d.promo.aprBps : b.aprBps;
}

/** Unused credit on a card; 0 for anything else. */
export const roomOf = (d: DebtState) => (d.isCard && d.creditLimitCents ? Math.max(0, d.creditLimitCents - balanceOf(d)) : 0);

/** Adds new borrowing at `aprBps` (a cash advance, a loan top-up). */
export function borrow(d: DebtState, cents: number, aprBps: number) {
  const same = d.buckets.find((b) => b.aprBps === aprBps && !b.promo);
  if (same) same.balanceCents += cents;
  else d.buckets.push({ aprBps, balanceCents: cents, promo: false, deferredCents: 0 });
}

/** The level monthly payment that clears `balanceCents` in `months` at `aprBps`, rounded up to the cent. */
export function amortizedPayment(balanceCents: number, aprBps: number, months: number): number {
  const r = aprBps / 120_000;
  return Math.ceil(r === 0 ? balanceCents / months : (balanceCents * r) / (1 - (1 + r) ** -months));
}

/**
 * Interest paid clearing `balanceCents` at `aprBps` with a level monthly `paymentCents` (closed
 * form, fractional last month); Infinity when the payment never gets past the interest.
 */
export function interestToRepay(balanceCents: number, aprBps: number, paymentCents: number): number {
  if (balanceCents <= 0 || aprBps === 0) return 0;
  const r = aprBps / 120_000;
  if (paymentCents <= balanceCents * r) return Infinity;
  const months = -Math.log(1 - (r * balanceCents) / paymentCents) / Math.log(1 + r);
  return paymentCents * months - balanceCents;
}

/** A minimum went unpaid: the late fee is added, and the penalty APR starts. */
export function missPayment(d: DebtState) {
  const regular = d.buckets.find((b) => !b.promo) ?? d.buckets[0]!;
  regular.balanceCents += d.penalty.lateFeeCents;
  Object.assign(d.penalty, { active: true, onTimeStreak: 0 });
}

/** A minimum was paid on time: enough of them in a row ends a penalty APR. */
export function paidOnTime(d: DebtState) {
  d.penalty.onTimeStreak += 1;
  if (d.penalty.onTimeStreak >= PENALTY_CURE_PAYMENTS) d.penalty.active = false;
}

/** The highest rate any remaining balance charges this month: what ordering by APR looks at. */
export function currentAprBps(d: DebtState, m: number): number {
  const owed = d.buckets.filter((b) => b.balanceCents > 0);
  return owed.length ? Math.max(...owed.map((b) => rateOf(d, b, m))) : d.regularAprBps;
}

/** The balance-weighted rate across buckets this month: what a refinance compares against. */
export function blendedAprBps(d: DebtState, m: number): number {
  const balance = balanceOf(d);
  if (!balance) return d.regularAprBps;
  return Math.round(d.buckets.reduce((s, b) => s + b.balanceCents * rateOf(d, b, m), 0) / balance);
}

/**
 * Adds month `m`'s interest to every bucket and returns the interest charged. When a promo has
 * ended, a deferred-interest promo with a balance left charges all the interest it deferred first.
 * A paid-in-full card's starting balance is in its grace period in the first month, so it's charged
 * nothing then; a balance it still has later was carried, and accrues like any other.
 */
export function accrue(d: DebtState, m: number): number {
  if (d.paidInFull && m === 0) return 0;
  let interest = 0;
  for (const b of d.buckets) {
    if (b.promo && d.promo && m > d.promo.lastMonth) {
      if (b.balanceCents > 0) {
        b.balanceCents += b.deferredCents;
        interest += b.deferredCents;
      }
      Object.assign(b, { promo: false, deferredCents: 0 });
    }
    if (b.promo && d.promo?.deferredInterest) b.deferredCents += monthlyInterest(b.balanceCents, b.aprBps);
    const i = monthlyInterest(b.balanceCents, rateOf(d, b, m));
    b.balanceCents += i;
    interest += i;
  }
  return interest;
}

/**
 * The minimum due this month, after `interestCents` has been added. Card minimums follow the
 * balance down (spec pitfall: a fixed minimum overstates how fast the baseline pays off).
 * Never more than the balance.
 */
export function minimumDue(d: DebtState, interestCents: number): number {
  const balance = balanceOf(d);
  const { rule, fixedCents, percentBps, floorCents } = d.minimum;
  const share = Math.round((balance * percentBps) / 10_000);
  const due = rule === 'fixed' ? fixedCents : Math.max(floorCents, rule === 'percent' ? share : share + interestCents);
  return Math.min(balance, due);
}

/**
 * Pays up to `cents` toward the debt in month `m`; returns what was applied. Issuers put the
 * minimum on the lowest-APR balance; anything above it must go to the highest-APR balance first
 * (CARD Act).
 */
export function pay(d: DebtState, cents: number, kind: 'minimum' | 'extra', m: number): number {
  let left = cents;
  const order = [...d.buckets].sort((a, b) => (kind === 'minimum' ? rateOf(d, a, m) - rateOf(d, b, m) : rateOf(d, b, m) - rateOf(d, a, m)));
  for (const b of order) {
    const x = Math.min(left, b.balanceCents);
    b.balanceCents -= x;
    left -= x;
  }
  return cents - left;
}
