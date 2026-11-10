import { describe, expect, it } from 'vitest';
import {
  buildStrategies,
  type DebtForOrdering,
  defineStrategies,
  orderDebtsForExtra,
  type StrategySettings,
  STRATEGY_TEMPLATES,
  type StrategyTemplate,
  summarizeStrategies,
} from '../src/simulation/strategies.js';

const settings = (over: Partial<StrategySettings> = {}): StrategySettings => ({
  emergencyFundMonths: 3,
  investSpreadThresholdAprBps: 700,
  bonusRule: 'same',
  bonusSplit: { debtBps: 5000, emergencyBps: 3000, spendBps: 2000 },
  refundRule: 'same_as_bonus',
  refundSplit: { debtBps: 5000, emergencyBps: 3000, spendBps: 2000 },
  refinance: 'never',
  refinanceMinSavingsCents: 50_000,
  preBorrowingMonths: 6,
  ...over,
});

const context = (over: Partial<StrategySettings> = {}, planOffersLoans = [true, false]) => ({
  settings: settings(over),
  earners: planOffersLoans.map((p) => ({ planOffersLoans: p })),
});

const byId = (strategies: ReturnType<typeof buildStrategies>, id: string) => strategies.find((s) => s.id === id)!;

const debt = (accountId: string, balanceCents: number, aprBps: number, isMortgage = false): DebtForOrdering => ({
  accountId,
  balanceCents,
  aprBps,
  isMortgage,
});

const household = [
  debt('card_a', 300_000, 2499),
  debt('card_b', 80_000, 2499),
  debt('car', 1_200_000, 690),
  debt('store', 40_000, 2999),
  debt('paid_off', 0, 3500),
  debt('mortgage', 25_000_000, 650, true),
  debt('student', 900_000, 450),
];

const debtsStep = (over: Partial<Parameters<typeof orderDebtsForExtra>[1]> = {}) => ({
  kind: 'debts' as const,
  order: 'avalanche' as const,
  minAprBps: null,
  includeMortgage: false,
  ...over,
});

const template = (over: Partial<StrategyTemplate> = {}): StrategyTemplate => ({
  id: 'test-strategy',
  label: 'Test',
  description: 'A strategy made up for a test.',
  steps: [{ kind: 'invest' }],
  ...over,
});

describe('strategy templates', () => {
  it('has one strategy per leftover rule in the spec, each ending by investing whatever is left', () => {
    expect(STRATEGY_TEMPLATES.map((t) => t.id)).toEqual([
      'minimums-only',
      'avalanche',
      'snowball',
      'emergency-first',
      'match-first',
      'invest-spread',
      'hybrid',
    ]);
    for (const t of STRATEGY_TEMPLATES) {
      expect(t.steps.at(-1), t.id).toEqual({ kind: 'invest' });
      expect(t.label, t.id).not.toBe('');
      expect(t.description, t.id).not.toBe('');
    }
  });

  it('rejects templates the engine could not run', () => {
    expect(() => defineStrategies([template({ steps: [{ kind: 'match' }] })])).toThrow(/test-strategy.*must end with an invest step/);
    expect(() => defineStrategies([template({ steps: [] })])).toThrow(/must end with an invest step/);
    expect(() => defineStrategies([template({ steps: [{ kind: 'invest' }, { kind: 'match' }] })])).toThrow(/must end with an invest step/);
    expect(() => defineStrategies([template(), template()])).toThrow(/Duplicate strategy id "test-strategy"/);
    expect(() => defineStrategies([template({ steps: [{ kind: 'debts', order: 'alphabetical' } as never, { kind: 'invest' }] })])).toThrow(
      /unknown debt order "alphabetical"/,
    );
    expect(() => defineStrategies([template({ id: 'Not Kebab' })])).toThrow(/lowercase-kebab/);
  });
});

describe('which debts get extra payments, and in what order', () => {
  it('avalanche: highest APR first, smaller balance on a tie, skipping paid-off debts and the mortgage', () => {
    expect(orderDebtsForExtra(household, debtsStep())).toEqual(['store', 'card_b', 'card_a', 'car', 'student']);
  });

  it('snowball: smallest balance first, higher APR on a tie', () => {
    const tied = [...household, debt('medical', 80_000, 0)];
    expect(orderDebtsForExtra(tied, debtsStep({ order: 'snowball' }))).toEqual(['store', 'card_b', 'medical', 'card_a', 'student', 'car']);
  });

  it('breaks a full tie by account id, so every run orders debts the same way', () => {
    const twins = [debt('b', 100, 1000), debt('a', 100, 1000)];
    expect(orderDebtsForExtra(twins, debtsStep())).toEqual(['a', 'b']);
  });

  it('with a minimum APR, only debts charging more than it get extra', () => {
    expect(orderDebtsForExtra(household, debtsStep({ minAprBps: 690 }))).toEqual(['store', 'card_b', 'card_a']);
  });

  it('can include the mortgage when a strategy asks for it', () => {
    expect(orderDebtsForExtra(household, debtsStep({ includeMortgage: true }))).toEqual(['store', 'card_b', 'card_a', 'car', 'mortgage', 'student']);
  });
});

describe('resolving templates against the household', () => {
  it('fills each step and setting from the household, so every strategy runs on the same terms', () => {
    const strategies = buildStrategies(context());
    expect(strategies.map((s) => s.id)).toEqual(STRATEGY_TEMPLATES.map((t) => t.id));
    expect(byId(strategies, 'hybrid').steps).toEqual([
      { kind: 'match' },
      { kind: 'emergency', months: 1 },
      { kind: 'debts', order: 'avalanche', minAprBps: null, includeMortgage: false },
      { kind: 'emergency', months: 3 },
      { kind: 'invest' },
    ]);
    expect(byId(strategies, 'invest-spread').steps[0]).toEqual({ kind: 'debts', order: 'avalanche', minAprBps: 700, includeMortgage: false });
    for (const s of strategies) {
      expect(s, s.id).toMatchObject({
        emergencyFundMonths: 3,
        bonus: { rule: 'leftover' },
        refund: { rule: 'leftover' },
        refinance: { policy: 'never' },
        preBorrowingMonths: 6,
      });
    }
  });

  it('carries fixed bonus and refund splits and the refinance threshold', () => {
    const bonusSplit = { debtBps: 7000, emergencyBps: 2000, spendBps: 1000 };
    const refundSplit = { debtBps: 10_000, emergencyBps: 0, spendBps: 0 };
    const [split] = buildStrategies(context({ bonusRule: 'split', bonusSplit, refundRule: 'split', refundSplit, refinance: 'when_worth_it' }));
    expect(split).toMatchObject({
      bonus: { rule: 'split', split: bonusSplit },
      refund: { rule: 'split', split: refundSplit },
      refinance: { policy: 'when_worth_it', minSavingsCents: 50_000 },
    });

    const [sameAsBonus] = buildStrategies(context({ bonusRule: 'split', bonusSplit, refundSplit }));
    expect(sameAsBonus!.refund).toEqual({ rule: 'split', split: bonusSplit });
  });

  it('covers a shortfall in the spec order, skipping the 401(k) loan when no plan offers one', () => {
    expect(buildStrategies(context())[0]!.shortfallOrder).toEqual(['cash_above_floor', 'cash', '401k_loan', 'emergency_card', '401k_withdrawal']);
    expect(buildStrategies(context({}, [false, false]))[0]!.shortfallOrder).toEqual(['cash_above_floor', 'cash', 'emergency_card', '401k_withdrawal']);
  });

  it('lets a new template override household settings, for trying variants quickly', () => {
    const variants = defineStrategies([
      {
        id: 'avalanche-big-cushion',
        label: 'Avalanche, 6-month cushion',
        description: 'Build six months of essentials, then avalanche.',
        steps: [{ kind: 'emergency' }, { kind: 'debts', order: 'avalanche', includeMortgage: true }, { kind: 'invest' }],
        settings: { emergencyFundMonths: 6, bonusRule: 'split', shortfallOrder: ['cash', 'emergency_card'] },
      },
    ]);
    const [s] = buildStrategies(context(), variants);
    expect(s).toMatchObject({
      emergencyFundMonths: 6,
      steps: [{ kind: 'emergency', months: 6 }, { kind: 'debts', includeMortgage: true }, { kind: 'invest' }],
      bonus: { rule: 'split', split: settings().bonusSplit },
      preBorrowingMonths: 6,
      shortfallOrder: ['cash', 'emergency_card'],
    });
    expect(summarizeStrategies(settings(), variants)[0]!.steps[0]).toBe('Emergency fund to 6 months of essentials');
  });

  it('describes each strategy in words for the simulation page', () => {
    const summaries = summarizeStrategies(settings());
    expect(summaries.map((s) => s.id)).toEqual(STRATEGY_TEMPLATES.map((t) => t.id));
    expect(summaries.find((s) => s.id === 'hybrid')).toEqual({
      id: 'hybrid',
      label: 'Hybrid',
      description: expect.stringContaining('match'),
      steps: [
        'Get the full employer match',
        'Emergency fund to 1 month of essentials',
        'Extra payments on debts, highest APR first',
        'Emergency fund to 3 months of essentials',
        'Save or invest the rest',
      ],
    });
    expect(summaries.find((s) => s.id === 'invest-spread')!.steps[0]).toBe('Extra payments on debts above 7% APR, highest APR first');
    expect(summarizeStrategies(settings({ investSpreadThresholdAprBps: 650 })).find((s) => s.id === 'invest-spread')!.steps[0]).toBe(
      'Extra payments on debts above 6.5% APR, highest APR first',
    );
  });
});
