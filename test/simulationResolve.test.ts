import { describe, expect, it } from 'vitest';
import { runPath } from '../src/simulation/engine.js';
import type { DerivedDebt, DerivedHousehold } from '../src/simulation/household.js';
import { emptyForm, parseForm, prefillFormFromProfile, type ProfilePrefill, type SimulationForm } from '../src/simulation/form.js';
import { resolveInputs } from '../src/simulation/resolve.js';

const debt = (over: Partial<DerivedDebt> = {}): DerivedDebt => ({
  accountId: 'acc_card',
  ownerUserId: 'u_alex',
  name: 'Venture',
  institutionName: 'Capital One',
  mask: '9999',
  type: 'credit',
  subtype: 'credit card',
  balanceCents: 120_000,
  creditLimitCents: 500_000,
  aprBps: 2499,
  aprSource: 'provider',
  aprs: [{ type: 'purchase_apr', bps: 2499, balanceSubjectCents: 120_000 }],
  minimumPaymentCents: 4_000,
  minimumPaymentSource: 'provider',
  nextPaymentDueDate: '2026-11-20',
  dueDateSource: 'provider',
  statementDay: 25,
  dueDay: 20,
  isOverdue: false,
  paidInFull: false,
  remainingTermMonths: null,
  loanDetails: null,
  ...over,
});

const derived = (over: Partial<DerivedHousehold> = {}): DerivedHousehold => ({
  asOf: '2026-11-07',
  users: [
    { id: 'u_alex', displayName: 'Alex' },
    { id: 'u_sam', displayName: 'Sam' },
  ],
  incomeStreams: [
    {
      key: 'chk:ACME', payer: 'ACME', accountId: 'chk', ownerUserId: 'u_alex', accountName: 'Checking', institutionName: 'Schwab',
      frequency: 'BIWEEKLY', netPayCents: 210_000, monthlyNetCents: 455_000, paychecks: 20, lastDate: '2026-10-30',
      bonuses: [{ date: '2026-03-13', amountCents: 900_000 }],
    },
  ],
  spending: { essentialMonthlyCents: 300_000, discretionaryMonthlyCents: 100_000, monthsOfData: 12, months: [], seasonalBills: [{ month: 12, extraCents: 90_000 }] },
  debts: [debt()],
  assets: {
    cashCents: 1_500_000,
    cashAccounts: [],
    savingsApyBps: 425,
    buckets: { traditional: 0, roth: 0, taxable: 0, hsa: 250_000 },
    investmentAccounts: [],
  },
  credit: { utilizationBps: 2400, anyOverdue: false },
  ...over,
});

/** A form with every required manual answer filled in. */
function completeForm() {
  const form = emptyForm(derived());
  for (const e of form.earners) Object.assign(e, { grossSalaryCents: 9_000_000, age: 52, retirementAge: 65 });
  Object.assign(form.taxes, { filingStatus: 'married_joint', state: 'OH' });
  return form;
}

describe('emptyForm', () => {
  it('has one earner per household member and one row per debt, all blank', () => {
    const form = emptyForm(derived());
    expect(form.earners.map((e) => e.userId)).toEqual(['u_alex', 'u_sam']);
    expect(form.earners[0]!.grossSalaryCents).toBeNull();
    expect(form.debts.map((d) => d.accountId)).toEqual(['acc_card']);
    expect(form.debts[0]!.aprBps).toBeNull();
  });
});

describe('parseForm', () => {
  it('rejects dates that are not on the calendar', () => {
    for (const bad of ['2027-02-30', '2027-99-99', '2026-13-01']) {
      const form = emptyForm(derived());
      form.debts[0]!.promoEndDate = bad;
      expect(() => parseForm(form), bad).toThrow();
    }
    const ok = emptyForm(derived());
    ok.debts[0]!.promoEndDate = '2028-02-29';
    expect(() => parseForm(ok)).not.toThrow();
  });

  it('accepts a blank form and rejects impossible values', () => {
    expect(() => parseForm(emptyForm(derived()))).not.toThrow();
    const bad = emptyForm(derived());
    bad.earners[0]!.age = 7;
    expect(() => parseForm(bad)).toThrow();
  });

  it('accepts a job end date, extra workplace plans and recurring payments', () => {
    const form = emptyForm(derived());
    Object.assign(form.earners[1]!, { jobEndMonth: '2028-05', jobExtensionChanceBps: 3000 });
    form.earners[0]!.additionalPlans = [{ label: '457(b)', kind: '457b', contributionBps: 500 }] as never;
    form.spending.recurringExpenses = [
      { label: "Orthodontics payment plan", monthlyCents: 25_000, startMonth: '2026-11', endMonth: '2031-06', kind: 'essential' },
      { label: "College tuition", monthlyCents: 90_000, startMonth: '2028-01', kind: 'essential' },
    ] as never;

    const parsed = parseForm(form);
    expect(parsed.earners[1]).toMatchObject({ jobEndMonth: '2028-05', jobExtensionChanceBps: 3000 });
    expect(parsed.earners[0]!.additionalPlans).toEqual([
      { label: '457(b)', kind: '457b', contributionBps: 500, traditionalShareBps: null, matchBps: null, matchCapBps: null },
    ]);
    expect(parsed.spending.recurringExpenses![1]).toEqual({ label: "College tuition", monthlyCents: 90_000, startMonth: '2028-01', endMonth: null, kind: 'essential' });
  });

  it('rejects a recurring payment that ends before it starts, and a bad job end month', () => {
    const backwards = emptyForm(derived());
    backwards.spending.recurringExpenses = [{ label: 'Loan', monthlyCents: 1_000, startMonth: '2028-01', endMonth: '2027-12', kind: 'essential' }] as never;
    expect(() => parseForm(backwards)).toThrow(/ends before it starts/);

    const sameMonth = emptyForm(derived());
    sameMonth.spending.recurringExpenses = [{ label: 'Loan', monthlyCents: 1_000, startMonth: '2028-01', endMonth: '2028-01', kind: 'essential' }] as never;
    expect(() => parseForm(sameMonth)).not.toThrow();

    const badMonth = emptyForm(derived());
    (badMonth.earners[0] as Record<string, unknown>).jobEndMonth = '2028-13';
    expect(() => parseForm(badMonth)).toThrow();
  });

  it('loads a form saved before these fields existed, with them blank', () => {
    const old = JSON.parse(JSON.stringify(emptyForm(derived())));
    for (const e of old.earners) {
      delete e.jobEndMonth;
      delete e.jobExtensionChanceBps;
      delete e.additionalPlans;
    }
    delete old.spending.recurringExpenses;

    const parsed = parseForm(old);
    expect(parsed.earners[0]).toMatchObject({ jobEndMonth: null, jobExtensionChanceBps: null, additionalPlans: null });
    expect(parsed.spending.recurringExpenses).toBeNull();
  });

  it('accepts a vesting schedule and the month the job started, blank on forms saved before them', () => {
    const form = emptyForm(derived());
    Object.assign(form.earners[0]!, { vestingYears: 3, vestingSchedule: 'cliff', hireMonth: '2024-05' });
    expect(parseForm(form).earners[0]).toMatchObject({ vestingYears: 3, vestingSchedule: 'cliff', hireMonth: '2024-05' });

    for (const [key, bad] of [['vestingSchedule', 'sometimes'], ['hireMonth', '2024-13'], ['hireMonth', '2024-05-01']] as const) {
      const wrong = emptyForm(derived());
      (wrong.earners[0] as Record<string, unknown>)[key] = bad;
      expect(() => parseForm(wrong), `${key}: ${bad}`).toThrow();
    }

    const old = JSON.parse(JSON.stringify(emptyForm(derived())));
    for (const e of old.earners) {
      delete e.vestingSchedule;
      delete e.hireMonth;
    }
    expect(parseForm(old).earners[0]).toMatchObject({ vestingSchedule: null, hireMonth: null });
  });
});

describe('resolveInputs', () => {
  it('lists the required answers that nobody has given yet', () => {
    const { missing } = resolveInputs(emptyForm(derived()), derived());
    expect(missing.map((m) => m.path)).toEqual([
      'earners.u_alex.grossSalaryCents', 'earners.u_alex.age', 'earners.u_alex.retirementAge',
      'earners.u_sam.grossSalaryCents', 'earners.u_sam.age', 'earners.u_sam.retirementAge',
      'taxes.filingStatus', 'taxes.state',
    ]);
    expect(missing[0]!.label).toBe('Alex: gross salary');
  });

  it('uses what the user typed over bank data, and bank data over defaults', () => {
    const form = completeForm();
    form.debts[0]!.aprBps = 1999; // override the bank's 24.99%
    form.spending.discretionaryMonthlyCents = 80_000;
    form.simulation.runs = 500;
    const { inputs, missing } = resolveInputs(form, derived());
    expect(missing).toEqual([]);

    const card = inputs.debts[0]!;
    expect(card).toMatchObject({ accountId: 'acc_card', aprBps: 1999, minimumPaymentCents: 4_000, balanceCents: 120_000, paidInFull: false });
    expect(inputs.spending).toMatchObject({ essentialMonthlyCents: 300_000, discretionaryMonthlyCents: 80_000, cuttableBps: 5000 });
    expect(inputs.spending.seasonalBills).toEqual([{ month: 12, amountCents: 90_000, label: 'December' }]);
    expect(inputs.simulation).toMatchObject({ runs: 500, seed: 42 });
    expect(inputs.assets).toMatchObject({ cashCents: 1_500_000, savingsApyBps: 425, hsaCents: 250_000 });
  });

  describe('with an APR typed in', () => {
    const apr = (type: string, bps: number, balanceSubjectCents: number | null) => ({ type, bps, balanceSubjectCents });
    /** $9,000 owed: a $6,000 transfer at 0%, $2,000 of purchases at 24.99% and a $1,000 cash advance at 29.99%. */
    const threeAprs = [apr('balance_transfer_apr', 0, 600_000), apr('purchase_apr', 2499, 200_000), apr('cash_apr', 2999, 100_000)];
    const months = (d: Partial<DerivedDebt>, typed: Partial<SimulationForm['debts'][number]>) => {
      const household = derived({ debts: [debt(d)] });
      const form = completeForm();
      Object.assign(form.debts[0]!, typed);
      const { inputs, missing } = resolveInputs(form, household);
      expect(missing).toEqual([]);
      return runPath(inputs, 'minimums-only').months.map((m) => m.debts.acc_card!);
    };
    const interest = (d: Partial<DerivedDebt>, typed: Partial<SimulationForm['debts'][number]>) => months(d, typed)[0]!.interestCents;

    it('charges the typed APR on a card with one reported APR: $41.63 a month, not $104.13', () => {
      const card = { balanceCents: 500_000, aprs: [apr('purchase_apr', 2499, 500_000)] };
      expect(interest(card, {})).toBe(10_413);
      expect(interest(card, { aprBps: 999 })).toBe(4_163);
      // Typed into the debt's saved terms instead of the form; the form wins over those.
      expect(interest({ ...card, aprBps: 999, aprSource: 'manual' }, {})).toBe(4_163);
      expect(interest({ ...card, aprBps: 1999, aprSource: 'manual' }, { aprBps: 999 })).toBe(4_163);
      // 0% is an answer, not a blank.
      expect(interest(card, { aprBps: 0 })).toBe(0);
    });

    it('replaces every rate when the bank reports several', () => {
      const card = { balanceCents: 900_000, aprs: threeAprs };
      expect(interest(card, {})).toBe(4_165 + 2_499);
      expect(interest(card, { aprBps: 999 })).toBe(7_493);
      // A promo with no end date isn't applied, so it doesn't hold a balance at 0% either.
      expect(interest(card, { aprBps: 999, promoAprBps: 0 })).toBe(7_493);
    });

    it('keeps a balance at the typed promo rate until the promo ends, then charges it the typed APR', () => {
      const card = { balanceCents: 900_000, aprs: threeAprs };
      const typed = { aprBps: 999, promoAprBps: 0 };
      // Simulated months start in December 2026.
      const path = months(card, { ...typed, promoEndDate: '2027-01-31' });
      expect(path[0]!.interestCents).toBe(2_498);
      expect(path[0]!.buckets.map((b) => b.aprBps)).toEqual([0, 999]);
      expect(path[2]!.buckets.map((b) => b.aprBps)).toEqual([999, 999]);
      // Already over: everything charges the typed APR.
      expect(interest(card, { ...typed, promoEndDate: '2026-06-30' })).toBe(4_995 + 2_498);
      // Balances reported above what is owed now are still scaled down in proportion.
      expect(interest({ ...card, balanceCents: 450_000 }, { ...typed, promoEndDate: '2027-01-31' })).toBe(1_249);
    });
  });

  it('gives each earner the paychecks assigned to them, by default the account owner', () => {
    const form = completeForm();
    let { inputs } = resolveInputs(form, derived());
    expect(inputs.earners[0]).toMatchObject({ userId: 'u_alex', netMonthlyPayCents: 455_000, payFrequency: 'BIWEEKLY', bonusHistory: [{ date: '2026-03-13', amountCents: 900_000 }] });
    expect(inputs.earners[1]).toMatchObject({ userId: 'u_sam', netMonthlyPayCents: null, payFrequency: null });

    // A joint account: Sam's paycheck lands in the account Alex linked.
    form.incomeAssignments = { 'chk:ACME': 'u_sam' };
    ({ inputs } = resolveInputs(form, derived()));
    expect(inputs.earners[0]!.netMonthlyPayCents).toBeNull();
    expect(inputs.earners[1]!.netMonthlyPayCents).toBe(455_000);
  });

  it('requires APR and minimum payment for a debt when the bank has neither', () => {
    const d = derived({ debts: [debt({ aprBps: null, aprSource: null, minimumPaymentCents: null, minimumPaymentSource: null })] });
    const form = completeForm();
    expect(resolveInputs(form, d).missing.map((m) => m.path)).toEqual(['debts.acc_card.aprBps', 'debts.acc_card.minimumPaymentCents']);
  });

  it('keeps student-loan and mortgage answers when the bank sent no loan details', () => {
    const d = derived({
      debts: [
        debt({ accountId: 'acc_loan', type: 'loan', subtype: 'student', mask: null, name: 'Loan', loanDetails: null }),
        debt({ accountId: 'acc_mtg', type: 'loan', subtype: 'mortgage', mask: null, name: 'Mortgage', loanDetails: null }),
      ],
    });
    const form = completeForm();
    form.debts = emptyForm(d).debts;
    Object.assign(form.debts[0]!, { studentLoanType: 'federal', repaymentPlan: 'IBR', pslfPaymentsMade: 40 });
    Object.assign(form.debts[1]!, { homeValueCents: 50_000_000, pmiMonthlyCents: 12_000, escrowMonthlyCents: 45_000 });
    const { inputs } = resolveInputs(form, d);
    expect(inputs.debts[0]!.student).toMatchObject({ federal: true, repaymentPlan: 'IBR', pslfPaymentsMade: 40 });
    expect(inputs.debts[1]!.mortgage).toMatchObject({ homeValueCents: 50_000_000, pmiMonthlyCents: 12_000, escrowMonthlyCents: 45_000, hasPmi: null });
  });

  it('fills blank split parts: bonus from defaults, refund from the bonus split', () => {
    const form = completeForm();
    form.strategies.bonusSplit = { debtBps: 6000, emergencyBps: 3000, spendBps: 1000 };
    form.strategies.refundSplit = { debtBps: 6000, emergencyBps: null, spendBps: null };
    let { inputs, missing } = resolveInputs(form, derived());
    expect(missing).toEqual([]);
    expect(inputs.strategySettings.refundSplit).toEqual({ debtBps: 6000, emergencyBps: 3000, spendBps: 1000 });

    form.strategies.bonusSplit = { debtBps: 7000, emergencyBps: null, spendBps: null };
    form.strategies.refundSplit = null;
    ({ inputs, missing } = resolveInputs(form, derived()));
    // 70 + default 30 + default 20 doesn't add up, and the refund split follows the bonus split.
    expect(inputs.strategySettings.bonusSplit).toEqual({ debtBps: 7000, emergencyBps: 3000, spendBps: 2000 });
    expect(missing.map((m) => m.path)).toEqual(['strategies.bonusSplit', 'strategies.refundSplit']);
  });

  it('resolves every strategy against the household’s settings', () => {
    const form = completeForm();
    form.strategies.emergencyFundMonths = 6;
    let { inputs } = resolveInputs(form, derived());
    expect(inputs.strategySettings.emergencyFundMonths).toBe(6);
    expect(inputs.strategies.map((s) => s.id)).toEqual(['minimums-only', 'avalanche', 'snowball', 'emergency-first', 'match-first', 'invest-spread', 'hybrid']);
    const hybrid = inputs.strategies.find((s) => s.id === 'hybrid')!;
    expect(hybrid.steps.at(-2)).toEqual({ kind: 'emergency', months: 6 });
    // Nobody's plan offers loans unless the form says so.
    expect(hybrid.shortfallOrder).not.toContain('401k_loan');

    form.earners[1]!.planOffersLoans = true;
    ({ inputs } = resolveInputs(form, derived()));
    expect(inputs.strategies[0]!.shortfallOrder).toContain('401k_loan');
  });

  it('flags chances and splits that do not add up to 100%', () => {
    const form = completeForm();
    form.earners[0]!.bonusRatings = [{ label: 'Meets', probabilityBps: 9000, multiplierBps: 10_000 }];
    form.strategies.bonusSplit = { debtBps: 5000, emergencyBps: 5000, spendBps: 1000 };
    form.strategies.refundSplit = { debtBps: 10_000, emergencyBps: 0, spendBps: 0 };
    expect(resolveInputs(form, derived()).missing).toEqual([
      { path: 'earners.u_alex.bonusRatings', label: 'Alex: bonus rating chances must add up to 100%' },
      { path: 'strategies.bonusSplit', label: 'Bonus split must add up to 100%' },
    ]);
  });

  it('requires the bonus months once a bonus target is set', () => {
    const form = completeForm();
    form.earners[0]!.bonusTargetCents = 1_000_000;
    expect(resolveInputs(form, derived()).missing).toEqual([{ path: 'earners.u_alex.bonusMonths', label: 'Alex: bonus months' }]);
    form.earners[0]!.bonusMonths = [3];
    expect(resolveInputs(form, derived()).missing).toEqual([]);
  });

  it('requires the month the job started once match has a vesting period, and defaults the schedule to graded', () => {
    const hireNeeded = { path: 'earners.u_alex.hireMonth', label: 'Alex: month this job started (for match vesting)' };
    const form = completeForm();
    Object.assign(form.earners[0]!, { matchBps: 5000, matchCapBps: 600, vestingYears: 3 });
    expect(resolveInputs(form, derived()).missing).toEqual([hireNeeded]);

    form.earners[0]!.hireMonth = '2024-05';
    const { inputs, missing } = resolveInputs(form, derived());
    expect(missing).toEqual([]);
    expect(inputs.earners[0]).toMatchObject({ vestingYears: 3, vestingSchedule: 'graded', hireMonth: '2024-05' });
    form.earners[0]!.vestingSchedule = 'cliff';
    expect(resolveInputs(form, derived()).inputs.earners[0]!.vestingSchedule).toBe('cliff');

    // Match only in another workplace plan still vests.
    const other = completeForm();
    other.earners[0]!.vestingYears = 3;
    other.earners[0]!.additionalPlans = [{ label: 'Old 401(k)', kind: 'shared_limit', contributionBps: 200, traditionalShareBps: null, matchBps: 5000, matchCapBps: 200 }];
    expect(resolveInputs(other, derived()).missing).toEqual([hireNeeded]);
  });

  it('needs no hire month without a match, or with match that vests at once', () => {
    const noMatch = completeForm();
    noMatch.earners[0]!.vestingYears = 3;
    expect(resolveInputs(noMatch, derived()).missing).toEqual([]);

    const atOnce = completeForm();
    Object.assign(atOnce.earners[0]!, { matchBps: 5000, matchCapBps: 600, vestingYears: 0 });
    expect(resolveInputs(atOnce, derived()).missing).toEqual([]);
    expect(resolveInputs(atOnce, derived()).inputs.earners[0]).toMatchObject({ vestingYears: 0, hireMonth: null });
  });

  it('requires a credit score for planned loans or refinancing, and rates for each planned loan type', () => {
    const scoreNeeded = { path: 'credit.scores', label: 'Credit score (for planned loans and refinancing)' };
    const form = completeForm();
    const planned = { amountCents: 2_000_000, month: '2028-04', termMonths: 60 };
    form.credit.plannedBorrowing = [
      { type: 'auto', ...planned },
      { type: 'auto', ...planned },
      { type: 'personal', ...planned },
    ];
    expect(resolveInputs(form, derived()).missing).toEqual([
      scoreNeeded,
      { path: 'credit.rateTable.auto', label: 'Loan rates: auto loans' },
      { path: 'credit.rateTable.personal', label: 'Loan rates: personal loans' },
    ]);
    form.credit.scores = [{ userId: null, model: 'FICO 8', score: 700 }];
    form.credit.rateTable = [
      { loanType: 'auto', band: 'good', aprBps: 700 },
      { loanType: 'personal', band: 'fair', aprBps: 1500 },
    ];
    expect(resolveInputs(form, derived()).missing).toEqual([]);

    // Offers only need a score when the refinance policy might take one.
    const refi = completeForm();
    refi.credit.refinanceOffers = [{ label: 'Offer', minScore: 700, feeBps: 300, aprBps: 999, termMonths: 60 }];
    expect(resolveInputs(refi, derived()).missing).toEqual([]);
    refi.strategies.refinance = 'when_worth_it';
    expect(resolveInputs(refi, derived()).missing).toEqual([scoreNeeded]);
  });

  it('refuses an expected return of −100% or less, which the return model cannot use', () => {
    const form = completeForm();
    form.simulation.returnMeanBps = -10_000;
    expect(resolveInputs(form, derived()).missing).toEqual([{ path: 'simulation.returnMeanBps', label: 'Expected return must be above −100%' }]);
    form.simulation.returnMeanBps = -9_000;
    expect(resolveInputs(form, derived()).missing).toEqual([]);
  });

  it('caps the runs so a long horizon stays within the memory and time budget', () => {
    // Ages 52 to 65: 156 months, so at most 1,500,000 / 156 = 9,615 runs.
    const form = completeForm();
    form.simulation.runs = 9_616;
    expect(resolveInputs(form, derived()).missing).toEqual([{ path: 'simulation.runs', label: 'Runs: at most 9,615 for a 13-year horizon' }]);
    form.simulation.runs = 9_615;
    expect(resolveInputs(form, derived()).missing).toEqual([]);
  });

  it.each([
    { state: 'OH', typed: null, used: 275, why: "the state's built-in rate" },
    { state: 'TX', typed: null, used: 0, why: 'no tax in a state without one' },
    { state: 'TX', typed: 715, used: 715, why: 'a typed rate first' },
    { state: 'OH', typed: 0, used: 0, why: 'a typed 0%' },
    { state: 'ZZ', typed: null, used: 500, why: 'the default for a code not in the table' },
  ])('taxes $state income with $why', ({ state, typed, used }) => {
    const form = completeForm();
    Object.assign(form.taxes, { state, stateTaxBps: typed });
    expect(resolveInputs(form, derived()).inputs.taxes.stateTaxBps).toBe(used);
  });

  it.each([
    { state: null, typed: null, filled: { state: 'OR', stateTaxBps: 810 }, why: 'fills both when the state is blank' },
    { state: 'OR', typed: null, filled: { state: 'OR', stateTaxBps: 810 }, why: "fills the rate when the state is the profile's" },
    { state: 'TX', typed: null, filled: { state: 'TX', stateTaxBps: null }, why: 'leaves the rate blank for another state' },
    { state: null, typed: 300, filled: { state: 'OR', stateTaxBps: 300 }, why: 'keeps a typed rate' },
  ])('pre-fills state tax from the profile: $why', ({ state, typed, filled }) => {
    const form = completeForm();
    Object.assign(form.taxes, { state, stateTaxBps: typed });
    const profile: ProfilePrefill = {
      userId: 'u_alex',
      incomeCents: null,
      payFrequency: null,
      bonusCents: null,
      bonusMonths: [],
      taxState: 'OR',
      effectiveStateTaxBps: 810,
      manualAssets: { cashCents: 0, taxableCents: 0, traditionalCents: 0, rothCents: 0, hsaCents: 0 },
    };
    expect(prefillFormFromProfile(form, profile).taxes).toMatchObject(filled);
  });

  it('gives a job a known end only when its month is filled in, with no extension by default', () => {
    const form = completeForm();
    let { inputs } = resolveInputs(form, derived());
    expect(inputs.earners[1]!.jobEnd).toBeNull();

    form.earners[1]!.jobEndMonth = '2028-05';
    ({ inputs } = resolveInputs(form, derived()));
    expect(inputs.earners[1]!.jobEnd).toEqual({ month: '2028-05', extensionChanceBps: 0 });
    // The yearly chance of losing the job still applies on top of the end date.
    expect(inputs.earners[1]!.jobLossProbabilityBps).toBe(300);

    form.earners[1]!.jobExtensionChanceBps = 3000;
    ({ inputs } = resolveInputs(form, derived()));
    expect(inputs.earners[1]!.jobEnd).toEqual({ month: '2028-05', extensionChanceBps: 3000 });
  });

  it('fills in defaults for extra workplace plans and keeps which limit each one uses', () => {
    const form = completeForm();
    expect(resolveInputs(form, derived()).inputs.earners[0]!.additionalPlans).toEqual([]);

    form.earners[0]!.additionalPlans = [
      { label: '457(b)', kind: '457b', contributionBps: 500, traditionalShareBps: null, matchBps: null, matchCapBps: null },
      { label: 'Old 401(k)', kind: 'shared_limit', contributionBps: 200, traditionalShareBps: 0, matchBps: 5000, matchCapBps: 600 },
    ];
    expect(resolveInputs(form, derived()).inputs.earners[0]!.additionalPlans).toEqual([
      { label: '457(b)', kind: '457b', contributionBps: 500, traditionalShareBps: 10_000, matchBps: 0, matchCapBps: 0 },
      { label: 'Old 401(k)', kind: 'shared_limit', contributionBps: 200, traditionalShareBps: 0, matchBps: 5000, matchCapBps: 600 },
    ]);
  });

  it('passes recurring payments through, and has none by default', () => {
    const form = completeForm();
    expect(resolveInputs(form, derived()).inputs.spending.recurringExpenses).toEqual([]);

    const rows = [
      { label: "Orthodontics payment plan", monthlyCents: 25_000, startMonth: '2026-11', endMonth: '2031-06', kind: 'essential' as const },
      { label: 'Swim lessons', monthlyCents: 40_000, startMonth: '2027-05', endMonth: null, kind: 'discretionary' as const },
    ];
    form.spending.recurringExpenses = rows;
    const { inputs, missing } = resolveInputs(form, derived());
    expect(missing).toEqual([]);
    expect(inputs.spending.recurringExpenses).toEqual(rows);
    // They're on top of the monthly spending, not folded into it.
    expect(inputs.spending.essentialMonthlyCents).toBe(300_000);
  });

  it('ignores saved rows for debts and earners that no longer exist', () => {
    const form = completeForm();
    form.debts.push({ ...form.debts[0]!, accountId: 'acc_closed' });
    form.earners.push({ ...form.earners[0]!, userId: 'u_gone' });
    const { inputs } = resolveInputs(form, derived());
    expect(inputs.debts.map((d) => d.accountId)).toEqual(['acc_card']);
    expect(inputs.earners.map((e) => e.userId)).toEqual(['u_alex', 'u_sam']);
  });
});
