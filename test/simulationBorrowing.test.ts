import { describe, expect, it } from 'vitest';
import { amortizedPayment } from '../src/simulation/debts.js';
import { runPath } from '../src/simulation/engine.js';
import { card, earner, type InputsOverrides, loan, makeInputs } from './simulationFixtures.js';

/** Credit scores, planned borrowing and refinancing in the monthly loop (spec steps 9–11). */

const score = (s: number) => ({ scores: [{ userId: null, model: 'FICO 8', score: s }] });

describe('credit score in the monthly loop', () => {
  it('starts from the lowest score entered and rises as card balances fall', () => {
    const inputs = makeInputs({
      debts: [card({ balanceCents: 600_000, creditLimitCents: 1_000_000 })],
      credit: { scores: [...score(760).scores, { userId: null, model: 'FICO 8', score: 700 }] },
    });
    // Avalanche clears the card in month 1: utilization falls from 60% to 0, worth 50 points.
    const avalanche = runPath(inputs, 'avalanche').months[0]!;
    expect(avalanche).toMatchObject({ utilizationBps: 0, creditScore: 750, scoreBand: 'excellent' });
    const minimums = runPath(inputs, 'minimums-only').months[0]!;
    expect(minimums).toMatchObject({ creditScore: 700, scoreBand: 'good' });
  });

  it('drops for a missed payment', () => {
    const inputs = makeInputs({ earners: [earner({ grossSalaryCents: 0 })], debts: [loan()], credit: score(700) });
    const m = runPath(inputs, 'avalanche').months[0]!;
    expect(m.events.missedPayments).toEqual(['loan']);
    expect(m.creditScore).toBe(620);
  });

  it('dips briefly when an installment loan is paid off', () => {
    const inputs = makeInputs({ debts: [loan({ balanceCents: 100_000 })], credit: score(700) });
    const months = runPath(inputs, 'avalanche').months;
    expect(months.slice(0, 4).map((m) => m.creditScore)).toEqual([690, 690, 690, 700]);
  });

  it('has no score when none was entered', () => {
    const m = runPath(makeInputs({ debts: [loan()] }), 'avalanche').months[0]!;
    expect(m).toMatchObject({ creditScore: null, scoreBand: null });
  });
});

type Credit = InputsOverrides['credit'];
const rates = (aprs: Partial<Record<'excellent' | 'good' | 'fair' | 'poor', number>>, loanType: 'auto' | 'personal' = 'auto') =>
  Object.entries(aprs).map(([band, aprBps]) => ({ loanType, band: band as 'good', aprBps: aprBps! }));
const autoLoan = { type: 'auto' as const, amountCents: 2_000_000, month: '2027-03', termMonths: 48 };
const withLoan = (credit: Credit = {}, over: InputsOverrides = {}) =>
  makeInputs({ ...over, credit: { ...score(700), rateTable: rates({ excellent: 500, good: 700, fair: 1100 }), plannedBorrowing: [autoLoan], ...credit } });

describe('planned borrowing', () => {
  it('takes out a planned loan in its month at the rate for the score band then', () => {
    const months = runPath(withLoan(), 'minimums-only').months;
    const [before, opened, next] = [months[1]!, months[2]!, months[3]!];
    expect(before.events.newLoans).toEqual([]);
    expect(opened.events.newLoans).toEqual(['Auto loan (planned)']);
    expect(opened.debts['planned-1']).toMatchObject({ balanceCents: 2_000_000, buckets: [{ aprBps: 700, balanceCents: 2_000_000 }] });
    // Payments start the month after, at the amortized payment over the loan's term.
    expect(next.debts['planned-1']).toMatchObject({ interestCents: 11_667, paidCents: amortizedPayment(2_000_000, 700, 48) });
    expect(next.plannedLoanInterestCents).toBe(11_667);
    // A new loan costs a few points from the month after it opens.
    expect([before, opened, next].map((m) => m.creditScore)).toEqual([700, 700, 690]);
  });

  it('adds the car an auto loan buys, losing value from the month after', () => {
    const months = runPath(withLoan(), 'minimums-only').months;
    expect(months[2]!.collateralCents).toBe(2_000_000);
    expect(months[3]!.collateralCents).toBe(Math.round(2_000_000 * 0.85 ** (1 / 12)));
  });

  it('treats other loans as money spent: net worth falls by the amount', () => {
    const personal = { ...autoLoan, type: 'personal' as const };
    const inputs = withLoan({ plannedBorrowing: [personal], rateTable: rates({ good: 1200 }, 'personal') });
    const without = runPath(withLoan({ plannedBorrowing: [] }), 'minimums-only').months[2]!;
    const opened = runPath(inputs, 'minimums-only').months[2]!;
    expect(opened.collateralCents).toBe(0);
    expect(opened.netWorthCents).toBe(without.netWorthCents - 2_000_000);
  });

  it('uses the nearest worse band with a rate, else the nearest better one', () => {
    const aprAt = (credit: Credit) => runPath(withLoan(credit), 'minimums-only').months[2]!.debts['planned-1']!.buckets[0]!.aprBps;
    expect(aprAt({ rateTable: rates({ excellent: 500, fair: 1100, poor: 1500 }) })).toBe(1100);
    expect(aprAt({ rateTable: rates({ excellent: 500 }) })).toBe(500);
  });

  it('ignores planned loans outside the horizon', () => {
    const inputs = withLoan({ plannedBorrowing: [{ ...autoLoan, month: '2026-06' }, { ...autoLoan, month: '2040-01' }] });
    expect(runPath(inputs, 'minimums-only').months.flatMap((m) => m.events.newLoans)).toEqual([]);
  });
});

describe('before a planned loan', () => {
  // A card at 40% utilization and a car loan in June 2027 (month 6).
  const setup = (preBorrowingMonths: number) =>
    withLoan(
      { plannedBorrowing: [{ ...autoLoan, month: '2027-06' }] },
      { debts: [card({ balanceCents: 400_000, creditLimitCents: 1_000_000 })], settings: { preBorrowingMonths } },
    );

  it('pays cards to just under 10% utilization for the months set, whatever the strategy', () => {
    const months = runPath(setup(3), 'minimums-only').months;
    expect(months[1]!.utilizationBps).toBeGreaterThan(3000);
    expect(months[2]!.utilizationBps).toBe(999);
    expect(months[5]!.utilizationBps).toBeLessThan(1000);
    // 40% utilization cost 30 points; under 10% costs none.
    expect(months[5]!.creditScore).toBe(730);
  });

  it('counts every card’s limit toward the target, including cards with nothing on them', () => {
    // Two $10,000 cards, $1,500 on one: already 7.5% overall, so only the minimum is paid.
    const debts = [card({ balanceCents: 150_000, creditLimitCents: 1_000_000 }), card({ accountId: 'empty', balanceCents: 0, creditLimitCents: 1_000_000 })];
    const paid = (preBorrowingMonths: number) =>
      runPath(withLoan({ plannedBorrowing: [{ ...autoLoan, month: '2027-06' }] }, { debts, settings: { preBorrowingMonths } }), 'minimums-only').months[2]!.debts.card!.paidCents;
    expect(paid(3)).toBe(paid(0));
  });

  it('puts a bonus on cards first too, down to the same target, before the strategy gets the rest', () => {
    // $100 a month nets $92.35 after 7.65% payroll tax: exactly the card's minimum, so only the bonus is left over.
    const inputs = withLoan(
      {},
      {
        earners: [earner({ grossSalaryCents: 120_000, bonusTargetCents: 1_000_000, bonusMonths: [1] })],
        debts: [card({ balanceCents: 400_000, creditLimitCents: 1_000_000, aprBps: 0, minimumRule: 'fixed', minimumPaymentCents: 9_235 })],
      },
    );
    const m0 = runPath(inputs, 'minimums-only').months[0]!;
    // $10,000 less 22% federal and 7.65% payroll tax.
    expect(m0).toMatchObject({ leftoverCents: 0, bonusNetCents: 703_500 });
    // $4,000 falls to 9.99% of the $10,000 limit; minimums-only invests what the bonus has left.
    expect(m0.debts.card).toMatchObject({ balanceCents: 99_900, paidCents: 300_100 });
    expect(m0.taxableCents).toBe(703_500 - (300_100 - 9_235));
  });

  it('leaves cards alone when the setting is 0', () => {
    expect(runPath(setup(0), 'minimums-only').months[2]!.utilizationBps).toBeGreaterThan(3000);
  });
});

describe('refinancing', () => {
  const offer = { label: 'Consolidation loan', minScore: 680, feeBps: 300, aprBps: 1000, termMonths: 36 };
  const fed = { federal: true, repaymentPlan: null, loanStatus: null, pslfPaymentsMade: null, pslfPaymentsRemaining: null };
  // About $400 a month spare after minimums, over ten years.
  const household = (credit: Credit = {}, settings: InputsOverrides['settings'] = {}) =>
    makeInputs({
      earners: [earner({ grossSalaryCents: 2_400_000, retirementAge: 50 })],
      debts: [
        card({ balanceCents: 600_000, creditLimitCents: 1_000_000 }),
        loan({ accountId: 'personal', aprBps: 1800 }),
        loan({ accountId: 'car', aprBps: 2000, secured: true }),
        loan({ accountId: 'federal', aprBps: 2000, student: fed }),
        loan({ accountId: 'cheap', aprBps: 500 }),
      ],
      credit: { ...score(700), refinanceOffers: [offer], ...credit },
      settings: { refinance: 'when_worth_it', refinanceMinSavingsCents: 50_000, ...settings },
    });

  it('moves cards and unsecured loans above the offer’s APR into one loan, fee added', () => {
    const before = runPath(household({}, { refinance: 'never' }), 'minimums-only').months[0]!;
    const months = runPath(household(), 'minimums-only').months;
    const [m0, m1] = [months[0]!, months[1]!];
    expect(m0.events.refinanced).toEqual(['Consolidation loan']);
    expect(m0.debts.card!.balanceCents).toBe(0);
    expect(m0.debts.personal!.balanceCents).toBe(0);
    // Secured loans, federal student loans and debts already below the offer's APR stay.
    for (const id of ['car', 'federal', 'cheap']) expect(m0.debts[id]!.balanceCents).toBe(before.debts[id]!.balanceCents);
    const principal = before.debts.card!.balanceCents + before.debts.personal!.balanceCents;
    const balance = principal + Math.round(principal * 0.03);
    expect(m0.debts['refi-1']).toMatchObject({ balanceCents: balance, buckets: [{ aprBps: 1000, balanceCents: balance }] });
    expect(m1.debts['refi-1']!.paidCents).toBe(amortizedPayment(balance, 1000, 36));
    // Utilization is as of the statement, before the refinance; the card is empty from next month.
    expect(m0.utilizationBps).toBeGreaterThan(5000);
    expect(m1.utilizationBps).toBe(0);
    // Each offer is used once.
    expect(months.flatMap((m) => m.events.refinanced)).toEqual(['Consolidation loan']);
  });

  it('takes only debts it can afford to repay over the offer’s term, highest APR first', () => {
    // 12 months at 0%: a $4,000 card fits in its own minimum plus the ~$380 spare each month; a $10,000 loan doesn't.
    const transfer = { ...offer, label: 'Balance transfer', aprBps: 0, termMonths: 12 };
    const inputs = household({ refinanceOffers: [transfer] }, { refinanceMinSavingsCents: 10_000 });
    inputs.debts[0]!.balanceCents = 400_000;
    const m0 = runPath(inputs, 'minimums-only').months[0]!;
    expect(m0.events.refinanced).toEqual(['Balance transfer']);
    expect(m0.debts.card!.balanceCents).toBe(0);
    expect(m0.debts.personal!.balanceCents).toBeGreaterThan(900_000);
    expect(m0.debts['refi-1']!.balanceCents).toBeLessThan(450_000);
  });

  it('judges savings against what the household already pays, not a fresh schedule', () => {
    // A $6,000 card at 24%: minimums alone would take years, but avalanche clears it within months.
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 2_400_000, retirementAge: 50 })],
      debts: [card({ balanceCents: 600_000, creditLimitCents: 1_000_000 })],
      credit: { ...score(700), refinanceOffers: [offer] },
      settings: { refinance: 'when_worth_it', refinanceMinSavingsCents: 50_000 },
    });
    const refinanced = (strategy: string) => runPath(inputs, strategy).months.flatMap((m) => m.events.refinanced);
    expect(refinanced('minimums-only')).toEqual(['Consolidation loan']);
    expect(refinanced('avalanche')).toEqual([]);
  });

  it('keeps counting a planned loan’s interest after it is refinanced', () => {
    const inputs = makeInputs({
      credit: {
        ...score(700),
        rateTable: rates({ good: 1800 }, 'personal'),
        plannedBorrowing: [{ type: 'personal', amountCents: 1_000_000, month: '2027-02', termMonths: 48 }],
        refinanceOffers: [offer],
      },
      settings: { refinance: 'when_worth_it', preBorrowingMonths: 0 },
    });
    const months = runPath(inputs, 'minimums-only').months;
    const at = months.findIndex((m) => m.events.refinanced.length > 0);
    expect(at).toBe(2);
    const next = months[at + 1]!;
    expect(next.plannedLoanInterestCents).toBeGreaterThan(0);
    expect(next.plannedLoanInterestCents).toBe(next.debts['refi-1']!.interestCents);
  });

  it('waits until the score reaches what the offer needs', () => {
    expect(runPath(household({ refinanceOffers: [{ ...offer, minScore: 701 }] }), 'minimums-only').months[0]!.events.refinanced).toEqual([]);
  });

  it('skips an offer that saves less than the minimum, and never refinances under the "never" policy', () => {
    const flat = (inputs: ReturnType<typeof household>) => runPath(inputs, 'minimums-only').months.flatMap((m) => m.events.refinanced);
    expect(flat(household({}, { refinanceMinSavingsCents: 10_000_000 }))).toEqual([]);
    expect(flat(household({}, { refinance: 'never' }))).toEqual([]);
  });

  it('takes the offer that saves the most', () => {
    const cheaper = { ...offer, label: 'Credit union', aprBps: 800 };
    expect(runPath(household({ refinanceOffers: [offer, cheaper] }), 'minimums-only').months[0]!.events.refinanced).toEqual(['Credit union']);
  });

  it('holds off while lowering card balances before a planned loan', () => {
    const inputs = household(
      { plannedBorrowing: [{ ...autoLoan, month: '2027-04' }], rateTable: rates({ good: 700 }) },
      { preBorrowingMonths: 6 },
    );
    const first = runPath(inputs, 'minimums-only').months.findIndex((m) => m.events.refinanced.length > 0);
    // Not before the loan in April (month 4), though the score qualifies from the start.
    expect(first).toBeGreaterThanOrEqual(4);
  });

  it('counts the debts it moved as paid off when the new loan is', () => {
    const path = runPath(household(), 'avalanche');
    const cleared = path.months.findIndex((m) => m.debts['refi-1']?.balanceCents === 0);
    expect(cleared).toBeGreaterThan(0);
    expect(path.payoffs).toMatchObject({ card: cleared, personal: cleared });
  });
});
