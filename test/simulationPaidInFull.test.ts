import { describe, expect, it } from 'vitest';
import { monthlyInterest } from '../src/simulation/debts.js';
import { runPath } from '../src/simulation/engine.js';
import { ENGINE_NOTES, summarizePath } from '../src/simulation/scorecard.js';
import { card, earner, loan, makeInputs } from './simulationFixtures.js';

/** Cards answered "Paid in full every month": the balance owed at the start is one statement, not revolving debt. */
describe('a card paid in full every month', () => {
  const strategies = makeInputs().strategies.map((s) => s.id);

  it.each(strategies)('accrues no interest and is cleared in the first month under %s', (id) => {
    const inputs = makeInputs({
      debts: [card({ paidInFull: true })],
      spending: { essentialMonthlyCents: 200_000 },
      assets: { cashCents: 600_000 },
    });
    const { months } = runPath(inputs, id);
    expect(months.map((m) => m.interestCents)).toEqual(months.map(() => 0));
    expect(months.map((m) => m.totalDebtCents)).toEqual(months.map(() => 0));
    expect(months[0]!.debts.card!.paidCents).toBe(500_000);
  });

  it('pays the statement once, on top of the month’s spending, and nothing after', () => {
    const inputs = makeInputs({ debts: [card({ paidInFull: true })], spending: { essentialMonthlyCents: 200_000 }, assets: { cashCents: 600_000 } });
    const [first, second] = runPath(inputs, 'minimums-only').months;
    expect(first!.netWorthCents).toBe(600_000 - 500_000 + first!.netPayCents - 200_000);
    expect(second!.netWorthCents - first!.netWorthCents).toBe(second!.netPayCents - 200_000);
    expect(second!.debts.card!.paidCents).toBe(0);
  });

  it('draws on cash and taxable investments when take-home pay falls short, without borrowing', () => {
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 0, planOffersLoans: true })],
      debts: [card({ paidInFull: true })],
      assets: { cashCents: 300_000, taxableCents: 400_000, traditionalCents: 5_000_000 },
    });
    const first = runPath(inputs, 'avalanche').months[0]!;
    expect(first).toMatchObject({ totalDebtCents: 0, cashCents: 0, taxableCents: 200_000, traditionalCents: 5_000_000 });
    expect(first.events).toMatchObject({ shortfallBorrowingCents: 0, tapped401k: false, missedPayments: [] });
  });

  it('carries what cash can’t cover at the card’s APR from the next month, without raiding the 401(k)', () => {
    const inputs = makeInputs({
      earners: [earner({ grossSalaryCents: 1_200_000, planOffersLoans: true })],
      debts: [card({ paidInFull: true })],
      assets: { cashCents: 100_000, traditionalCents: 5_000_000 },
    });
    const [first, second] = runPath(inputs, 'minimums-only').months;
    const carried = 500_000 - 100_000 - first!.netPayCents;
    expect(first).toMatchObject({ interestCents: 0, totalDebtCents: carried, cashCents: 0, traditionalCents: 5_000_000 });
    expect(first!.events).toMatchObject({ shortfallBorrowingCents: 0, tapped401k: false, missedPayments: [] });
    expect(second!.interestCents).toBe(monthlyInterest(carried, 2400));
    // Still a card its owner clears as soon as they can, even under minimums only.
    expect(second!.debts.card!.paidCents).toBe(second!.netPayCents);
  });

  it('isn’t counted as a debt paid off', () => {
    const inputs = makeInputs({ debts: [card({ paidInFull: true }), loan({ balanceCents: 5_000_000 })] });
    const path = runPath(inputs, 'minimums-only');
    expect(Object.keys(path.payoffs)).toEqual(['loan']);
    expect(summarizePath(path, inputs)).toMatchObject({ firstPayoffMonth: null, payoffsYear1: 0 });
  });

  it('leaves other cards revolving', () => {
    const { months } = runPath(makeInputs({ debts: [card({ paidInFull: false })], assets: { cashCents: 600_000 } }), 'minimums-only');
    expect(months[0]!.debts.card).toMatchObject({ interestCents: 10_000, paidCents: 15_100, balanceCents: 494_900 });
  });
});

it('the engine notes list the answers that are collected but not modelled', () => {
  const note = ENGINE_NOTES.find((n) => /not modelled/i.test(n) && /disability/i.test(n)) ?? '';
  for (const input of [/disability benefit and waiting period/i, /out-of-pocket maximum/i, /dependents/i, /prepayment penalty/i, /oldest account age/i, /number of accounts/i]) {
    expect(note).toMatch(input);
  }
});
