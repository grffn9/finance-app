import { describe, expect, it } from 'vitest';
import { bandOf, CreditScore } from '../src/simulation/credit.js';
import { type MonthRecord, runPath } from '../src/simulation/engine.js';
import { summarizePath } from '../src/simulation/scorecard.js';
import { earner, makeInputs } from './simulationFixtures.js';

const start = (over: Partial<ConstructorParameters<typeof CreditScore>[0]> = {}) =>
  new CreditScore({ score: 700, utilizationBps: 2000, lateMonths: [], inquiries: 0, ...over });

describe('credit score bands', () => {
  it('puts 740 and up in excellent, 670 good, 580 fair, and below that poor', () => {
    expect([850, 740, 739, 670, 669, 580, 579, 300].map(bandOf)).toEqual(['excellent', 'excellent', 'good', 'good', 'fair', 'fair', 'poor', 'poor']);
  });
});

describe('credit score', () => {
  it('stays at the starting score while nothing changes', () => {
    const c = start();
    expect(c.scoreAt(0, 2000)).toBe(700);
    expect(c.scoreAt(100, 2000)).toBe(700);
  });

  it('moves with card utilization tiers, from where utilization started', () => {
    const c = start({ utilizationBps: 6000 });
    expect(c.scoreAt(0, 6000)).toBe(700);
    expect(c.scoreAt(0, 900)).toBe(750); // under 10%: the 50-point hit at 50–74% is gone
    expect(c.scoreAt(0, 2500)).toBe(740);
    expect(c.scoreAt(0, 4000)).toBe(720);
    expect(c.scoreAt(0, 8000)).toBe(680);
    // No cards at all: utilization doesn't move the score.
    expect(start({ utilizationBps: null }).scoreAt(0, null)).toBe(700);
  });

  it('drops 80 points for a missed payment, recovering to 20 down at two years and fully at seven', () => {
    const c = start();
    c.latePayment(5);
    expect(c.scoreAt(4, 2000)).toBe(700);
    expect(c.scoreAt(5, 2000)).toBe(620);
    expect(c.scoreAt(17, 2000)).toBe(650);
    expect(c.scoreAt(29, 2000)).toBe(680);
    expect(c.scoreAt(59, 2000)).toBe(690);
    expect(c.scoreAt(89, 2000)).toBe(700);
  });

  it('counts all late payments together as at most 150 points', () => {
    const c = start();
    for (let i = 0; i < 3; i++) c.latePayment(5);
    expect(c.scoreAt(5, 2000)).toBe(550);
  });

  it('raises the score as late payments from before the start age', () => {
    // A payment missed in the month before the start is already in the score; it recovers from there.
    const c = start({ lateMonths: [-1] });
    expect(c.scoreAt(11, 2000)).toBe(730);
    expect(c.scoreAt(23, 2000)).toBe(760);
    expect(c.scoreAt(83, 2000)).toBe(780);
  });

  it('lets hard inquiries already on file fade out over a year', () => {
    const c = start({ inquiries: 4 });
    expect(c.scoreAt(5, 2000)).toBe(710);
    expect(c.scoreAt(11, 2000)).toBe(720);
    expect(c.scoreAt(40, 2000)).toBe(720);
  });

  it('takes 10 points for a year after a new loan opens, from the month after', () => {
    const c = start();
    c.newLoan(3);
    expect(c.scoreAt(3, 2000)).toBe(700);
    expect(c.scoreAt(4, 2000)).toBe(690);
    expect(c.scoreAt(15, 2000)).toBe(690);
    expect(c.scoreAt(16, 2000)).toBe(700);
  });

  it('dips 10 points for three months when an installment loan is paid off', () => {
    const c = start();
    c.payoff(3);
    expect([2, 3, 4, 5, 6].map((m) => c.scoreAt(m, 2000))).toEqual([700, 690, 690, 690, 700]);
  });

  it('stays between 300 and 850', () => {
    expect(start({ score: 840, utilizationBps: 9000 }).scoreAt(0, 0)).toBe(850);
    const low = start({ score: 320 });
    low.latePayment(0);
    expect(low.scoreAt(0, 2000)).toBe(300);
  });
});

describe('a missed 401(k) loan payment', () => {
  // No income: the first repair takes a 401(k) loan, and the second leaves $1 for its $2.06 payment.
  const inputs = makeInputs({
    earners: [earner({ grossSalaryCents: 0, planOffersLoans: true })],
    assets: { traditionalCents: 20_000 },
    spending: {
      plannedExpenses: [
        { label: 'Repair', month: '2027-01', amountCents: 10_000 },
        { label: 'Repair', month: '2027-02', amountCents: 7_900 },
      ],
    },
    credit: { scores: [{ userId: null, model: 'FICO 8', score: 760 }] },
  });

  it('leaves the score alone but still counts as a missed payment', () => {
    const path = runPath(inputs, 'minimums-only');
    const [m0, m1] = path.months as [MonthRecord, MonthRecord];
    expect(m0).toMatchObject({ creditScore: 760, events: { missedPayments: [] } });
    expect(m1).toMatchObject({ creditScore: 760, events: { missedPayments: ['401k-loan'] } });
    expect(summarizePath(path, inputs).missedPayment).toBe(true);
  });
});
