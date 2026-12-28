import { horizonMonths } from './engine.js';
import { alignForm, GOALS, type LOAN_TYPES, type SimulationForm } from './form.js';
import type { DerivedDebt, DerivedHousehold } from './household.js';
import { buildStrategies, type StrategySettings } from './strategies.js';
import { stateTaxRateBps } from './taxTables.js';

/**
 * Turns the form plus derived bank data into the simulation engine's inputs. Precedence per field:
 * what the user typed → what bank data says → an assumption default (spec tag A).
 */

export interface MissingInput {
  /** Dotted path into the form, keyed by userId / accountId rather than array index. */
  path: string;
  label: string;
}

/**
 * Work a run may take on: runs × months simulated. Every strategy's runs are held in memory until
 * the scorecard is built, and the run happens inside the server, so this bounds both memory and
 * time (about two minutes at the limit).
 */
export const MAX_RUNS = 10_000;
export const MAX_RUN_MONTHS = 1_500_000;

const LOAN_TYPE_PLURALS: Record<(typeof LOAN_TYPES)[number], string> = {
  auto: 'auto loans',
  mortgage: 'mortgages',
  personal: 'personal loans',
  student: 'student loans',
  heloc: 'HELOCs',
  other: 'other loans',
};

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Assumption defaults. The form shows these as placeholders so the user can see and change them. */
export const DEFAULTS = {
  earner: {
    annualRaiseBps: 300,
    bonusRatings: [
      { label: 'Below expectations', probabilityBps: 1000, multiplierBps: 5000 },
      { label: 'Meets expectations', probabilityBps: 7000, multiplierBps: 10_000 },
      { label: 'Exceeds expectations', probabilityBps: 2000, multiplierBps: 13_000 },
    ],
    companyFactors: [
      { label: 'Normal year', probabilityBps: 8000, multiplierBps: 10_000 },
      { label: 'Weak year', probabilityBps: 2000, multiplierBps: 5000 },
    ],
    jobLossProbabilityBps: 300,
    jobLossMonths: 4,
    traditionalShareBps: 10_000,
    vestingSchedule: 'graded' as const,
  },
  spending: { cuttableBps: 5000, expenseInflationBps: 300 },
  assets: { minimumCheckingCents: 100_000, savingsApyBps: 0 },
  taxes: { dependents: 0, stateTaxBps: 500, localTaxBps: 0, deduction: 'auto' as const, retirementTaxRateBps: 1500 },
  simulation: {
    returnMeanBps: 700,
    returnSdBps: 1500,
    feesBps: 20,
    inflationBps: 250,
    shortfallAprBps: 2500,
    correlationMarketLayoffBps: 3000,
    correlationMarketBonusBps: 4000,
    correlationLayoffBonusBps: 3000,
    runs: 1000,
    seed: 42,
    goalWeight: 5,
  },
  strategies: {
    emergencyFundMonths: 3,
    investSpreadThresholdAprBps: 700,
    bonusRule: 'same' as const,
    bonusSplit: { debtBps: 5000, emergencyBps: 3000, spendBps: 2000 },
    refundRule: 'same_as_bonus' as const,
    refinance: 'never' as const,
    refinanceMinSavingsCents: 50_000,
    preBorrowingMonths: 6,
  },
  /** Typical card minimum: 1% of the balance plus interest, at least $25. */
  cardMinimum: { rule: 'percent_plus_interest' as const, percentBps: 100, floorCents: 2500 },
};

const SECURED_SUBTYPES = new Set(['auto', 'mortgage', 'home equity', 'home equity loan']);
const DEDUCTIBLE_SUBTYPES = new Set(['student', 'mortgage', 'home equity', 'home equity loan']);

const pick = <T>(...values: Array<T | null | undefined>): T | null => {
  for (const v of values) if (v !== null && v !== undefined) return v;
  return null;
};

function debtLabel(d: DerivedDebt) {
  return d.mask ? `${d.name} ••${d.mask}` : d.name;
}

function isFederalStudentLoan(d: DerivedDebt): boolean | null {
  if (d.loanDetails?.kind !== 'student') return null;
  const text = `${d.loanDetails.guarantor ?? ''} ${d.loanDetails.loanName ?? ''}`;
  if (/dept\.? of ed|department of education|direct|stafford|perkins|federal/i.test(text)) return true;
  return null;
}

/**
 * The rates a debt's reported balances charge. An APR the user typed, on the form or in the debt's
 * saved terms, replaces every rate the bank reports, as in the payoff plan (`toPlanDebt` in
 * src/domain/payoff.ts). A balance at the promo rate typed on the form keeps it until the promo
 * ends: that rate was typed too. Balances keep their amounts, so scaling them down works the same.
 */
function effectiveAprs(d: DerivedDebt, f: SimulationForm['debts'][number]): DerivedDebt['aprs'] {
  const typed = pick(f.aprBps, d.aprSource === 'manual' ? d.aprBps : null);
  if (typed === null) return d.aprs;
  const promoAprBps = f.promoEndDate ? f.promoAprBps : null;
  return d.aprs.map((a) => (a.bps === promoAprBps ? a : { ...a, bps: typed }));
}

/** Checks that a list of chances adds up to 100%. */
function sumsTo100(rows: Array<{ probabilityBps: number }>) {
  return rows.reduce((s, r) => s + r.probabilityBps, 0) === 10_000;
}

export function resolveInputs(rawForm: SimulationForm, derived: DerivedHousehold) {
  const form = alignForm(rawForm, derived);
  const missing: MissingInput[] = [];
  const need = <T>(value: T | null, path: string, label: string): T | null => {
    if (value === null) missing.push({ path, label });
    return value;
  };
  const userName = new Map(derived.users.map((u) => [u.id, u.displayName]));

  // ─── Earners ──────────────────────────────────────────────────────────────
  const streamsFor = (userId: string) =>
    derived.incomeStreams.filter((s) => (form.incomeAssignments[s.key] ?? s.ownerUserId) === userId);

  const earners = form.earners.map((e) => {
    const name = userName.get(e.userId) ?? e.userId;
    const p = `earners.${e.userId}`;
    const streams = streamsFor(e.userId);
    const known = streams.filter((s) => s.monthlyNetCents !== null);
    const main = known[0] ?? null;
    const bonusRatings = e.bonusRatings ?? DEFAULTS.earner.bonusRatings;
    const companyFactors = e.companyFactors ?? DEFAULTS.earner.companyFactors;
    if (!sumsTo100(bonusRatings)) missing.push({ path: `${p}.bonusRatings`, label: `${name}: bonus rating chances must add up to 100%` });
    if (!sumsTo100(companyFactors)) missing.push({ path: `${p}.companyFactors`, label: `${name}: company-performance chances must add up to 100%` });
    if ((e.bonusTargetCents ?? 0) > 0 && !e.bonusMonths?.length) missing.push({ path: `${p}.bonusMonths`, label: `${name}: bonus months` });
    // Vesting counts service from the job's start.
    const matched = (e.matchBps ?? 0) > 0 || (e.additionalPlans ?? []).some((plan) => (plan.matchBps ?? 0) > 0);
    if (matched && (e.vestingYears ?? 0) > 0 && !e.hireMonth) {
      missing.push({ path: `${p}.hireMonth`, label: `${name}: month this job started (for match vesting)` });
    }

    return {
      userId: e.userId,
      name,
      grossSalaryCents: need(e.grossSalaryCents, `${p}.grossSalaryCents`, `${name}: gross salary`),
      payFrequency: pick(e.payFrequency, main && main.frequency !== 'UNKNOWN' ? main.frequency : null),
      /** Take-home pay seen in the bank, for sanity-checking the tax math. */
      netMonthlyPayCents: known.length ? known.reduce((s, x) => s + x.monthlyNetCents!, 0) : null,
      bonusHistory: streams.flatMap((s) => s.bonuses).sort((a, b) => a.date.localeCompare(b.date)),
      annualRaiseBps: pick(e.annualRaiseBps, DEFAULTS.earner.annualRaiseBps)!,
      bonusTargetCents: e.bonusTargetCents ?? 0,
      bonusMonths: e.bonusMonths ?? [],
      bonusRatings,
      companyFactors,
      jobLossProbabilityBps: pick(e.jobLossProbabilityBps, DEFAULTS.earner.jobLossProbabilityBps)!,
      jobLossMonths: pick(e.jobLossMonths, DEFAULTS.earner.jobLossMonths)!,
      /** A job with a known end (a contract), on top of the yearly chance of losing it. */
      jobEnd: e.jobEndMonth ? { month: e.jobEndMonth, extensionChanceBps: e.jobExtensionChanceBps ?? 0 } : null,
      unemploymentWeeklyCents: e.unemploymentWeeklyCents,
      unemploymentMaxWeeks: e.unemploymentMaxWeeks,
      severanceWeeks: e.severanceWeeks,
      disabilityBenefitBps: e.disabilityBenefitBps,
      disabilityWaitingDays: e.disabilityWaitingDays,
      age: need(e.age, `${p}.age`, `${name}: age`),
      retirementAge: need(e.retirementAge, `${p}.retirementAge`, `${name}: retirement age`),
      socialSecurityMonthlyCents: e.socialSecurityMonthlyCents,
      contributionBps: e.contributionBps ?? 0,
      traditionalShareBps: pick(e.traditionalShareBps, DEFAULTS.earner.traditionalShareBps)!,
      matchBps: e.matchBps ?? 0,
      matchCapBps: e.matchCapBps ?? 0,
      vestingYears: e.vestingYears ?? 0,
      vestingSchedule: pick(e.vestingSchedule, DEFAULTS.earner.vestingSchedule)!,
      /** YYYY-MM the current job started; null means its match counts as vested. */
      hireMonth: e.hireMonth,
      matchOnBonus: e.matchOnBonus ?? false,
      matchTrueUp: e.matchTrueUp ?? false,
      planOffersLoans: e.planOffersLoans ?? false,
      /** Workplace plans beyond the main one. `kind` says whether a plan has its own limit (457b) or shares the main one. */
      additionalPlans: (e.additionalPlans ?? []).map((plan) => ({
        label: plan.label,
        kind: plan.kind,
        contributionBps: plan.contributionBps,
        traditionalShareBps: pick(plan.traditionalShareBps, DEFAULTS.earner.traditionalShareBps)!,
        matchBps: plan.matchBps ?? 0,
        matchCapBps: plan.matchCapBps ?? 0,
      })),
    };
  });

  // ─── Spending ─────────────────────────────────────────────────────────────
  const s = form.spending;
  const ds = derived.spending;
  const spending = {
    essentialMonthlyCents: need(pick(s.essentialMonthlyCents, ds?.essentialMonthlyCents), 'spending.essentialMonthlyCents', 'Essential monthly spending'),
    discretionaryMonthlyCents: need(
      pick(s.discretionaryMonthlyCents, ds?.discretionaryMonthlyCents),
      'spending.discretionaryMonthlyCents',
      'Discretionary monthly spending',
    ),
    cuttableBps: pick(s.cuttableBps, DEFAULTS.spending.cuttableBps)!,
    expenseInflationBps: pick(s.expenseInflationBps, DEFAULTS.spending.expenseInflationBps)!,
    seasonalBills: (s.seasonalBills ?? (ds?.seasonalBills ?? []).map((b) => ({ month: b.month, amountCents: b.extraCents }))).map((b) => ({
      month: b.month,
      amountCents: b.amountCents,
      label: ('label' in b && b.label) || MONTH_NAMES[b.month - 1]!,
    })),
    plannedExpenses: s.plannedExpenses ?? [],
    /** Monthly payments over a span of months, on top of the monthly spending above. */
    recurringExpenses: s.recurringExpenses ?? [],
    healthcareOopMaxCents: s.healthcareOopMaxCents,
  };

  // ─── Debts ────────────────────────────────────────────────────────────────
  const forms = new Map(form.debts.map((d) => [d.accountId, d]));
  const debts = derived.debts.map((d) => {
    const f = forms.get(d.accountId)!;
    const p = `debts.${d.accountId}`;
    const label = debtLabel(d);
    const isCard = d.type === 'credit';
    // Bank details are optional: the form shows these fields by subtype too, and typed answers must survive.
    const mortgage = d.loanDetails?.kind === 'mortgage' ? d.loanDetails : null;
    const student = d.loanDetails?.kind === 'student' ? d.loanDetails : null;
    const isStudent = student !== null || d.subtype === 'student';
    const isMortgage = mortgage !== null || d.subtype === 'mortgage';
    return {
      accountId: d.accountId,
      name: d.name,
      institutionName: d.institutionName,
      /** Whose return its interest deduction goes on when not filing jointly. */
      ownerUserId: d.ownerUserId || null,
      type: d.type,
      subtype: d.subtype,
      balanceCents: d.balanceCents,
      creditLimitCents: d.creditLimitCents,
      aprBps: need(pick(f.aprBps, d.aprBps), `${p}.aprBps`, `${label}: APR`),
      /** Per-balance APRs (purchase, balance transfer, cash advance). Payments above the minimum go to the highest. */
      aprs: effectiveAprs(d, f),
      minimumPaymentCents: need(pick(f.minimumPaymentCents, d.minimumPaymentCents), `${p}.minimumPaymentCents`, `${label}: minimum payment`),
      minimumRule: pick(f.minimumRule, isCard ? DEFAULTS.cardMinimum.rule : 'fixed')!,
      minimumPercentBps: pick(f.minimumPercentBps, isCard ? DEFAULTS.cardMinimum.percentBps : null),
      minimumFloorCents: pick(f.minimumFloorCents, isCard ? DEFAULTS.cardMinimum.floorCents : null),
      statementDay: pick(f.statementDay, d.statementDay),
      dueDay: pick(f.dueDay, d.dueDay),
      paidInFull: isCard ? (pick(f.paidInFull, d.paidInFull) ?? false) : null,
      isOverdue: d.isOverdue ?? false,
      promoAprBps: f.promoAprBps,
      promoEndDate: f.promoEndDate,
      deferredInterest: f.deferredInterest ?? false,
      penaltyAprBps: f.penaltyAprBps,
      lateFeeCents: pick(f.lateFeeCents, mortgage?.currentLateFeeCents || null),
      rateType: f.variableIndex ? ('variable' as const) : (mortgage?.rateType ?? 'fixed'),
      variableIndex: f.variableIndex,
      variableMarginBps: f.variableMarginBps,
      remainingTermMonths: pick(f.remainingTermMonths, d.remainingTermMonths),
      secured: pick(f.secured, SECURED_SUBTYPES.has(d.subtype ?? ''))!,
      collateralValueCents: pick(f.collateralValueCents, f.homeValueCents),
      collateralDepreciationBps: f.collateralDepreciationBps,
      prepaymentPenalty: pick(f.prepaymentPenalty, mortgage?.hasPrepaymentPenalty) ?? false,
      taxDeductible: pick(f.taxDeductible, DEDUCTIBLE_SUBTYPES.has(d.subtype ?? ''))!,
      student: isStudent
        ? {
            federal: f.studentLoanType ? f.studentLoanType === 'federal' : isFederalStudentLoan(d),
            repaymentPlan: pick(f.repaymentPlan, student?.repaymentPlanDescription, student?.repaymentPlanType),
            loanStatus: student?.loanStatusType ?? null,
            pslfPaymentsMade: pick(f.pslfPaymentsMade, student?.pslfPaymentsMade),
            pslfPaymentsRemaining: student?.pslfPaymentsRemaining ?? null,
          }
        : null,
      mortgage: isMortgage
        ? {
            homeValueCents: f.homeValueCents,
            hasPmi: mortgage?.hasPmi ?? null,
            pmiMonthlyCents: f.pmiMonthlyCents,
            pmiDropLtvBps: pick(f.pmiDropLtvBps, mortgage?.hasPmi || f.pmiMonthlyCents ? 8000 : null),
            escrowMonthlyCents: f.escrowMonthlyCents,
            escrowBalanceCents: mortgage?.escrowBalanceCents ?? null,
          }
        : null,
    };
  });

  // ─── Assets ───────────────────────────────────────────────────────────────
  const a = form.assets;
  const da = derived.assets;
  const assets = {
    cashCents: pick(a.cashCents, da.cashCents)!,
    minimumCheckingCents: pick(a.minimumCheckingCents, DEFAULTS.assets.minimumCheckingCents)!,
    savingsApyBps: pick(a.savingsApyBps, da.savingsApyBps, DEFAULTS.assets.savingsApyBps)!,
    traditionalCents: pick(a.traditionalCents, da.buckets.traditional)!,
    rothCents: pick(a.rothCents, da.buckets.roth)!,
    taxableCents: pick(a.taxableCents, da.buckets.taxable)!,
    hsaCents: pick(a.hsaCents, da.buckets.hsa)!,
    hsaInvested: a.hsaInvested ?? false,
  };

  // ─── Taxes, credit, settings ──────────────────────────────────────────────
  const t = form.taxes;
  const taxes = {
    filingStatus: need(t.filingStatus, 'taxes.filingStatus', 'Filing status'),
    dependents: pick(t.dependents, DEFAULTS.taxes.dependents)!,
    state: need(t.state, 'taxes.state', 'State'),
    stateTaxBps: pick(t.stateTaxBps, stateTaxRateBps(t.state), DEFAULTS.taxes.stateTaxBps)!,
    localTaxBps: pick(t.localTaxBps, DEFAULTS.taxes.localTaxBps)!,
    deduction: pick(t.deduction, DEFAULTS.taxes.deduction)!,
    retirementTaxRateBps: pick(t.retirementTaxRateBps, DEFAULTS.taxes.retirementTaxRateBps)!,
  };

  const c = form.credit;
  const credit = {
    utilizationBps: derived.credit.utilizationBps,
    anyOverdue: derived.credit.anyOverdue,
    scores: c.scores ?? [],
    latePayments: c.latePayments ?? [],
    oldestAccountYears: c.oldestAccountYears,
    accountCount: pick(c.accountCount, derived.debts.length || null),
    hardInquiries: c.hardInquiries ?? 0,
    plannedBorrowing: c.plannedBorrowing ?? [],
    rateTable: c.rateTable ?? [],
    refinanceOffers: c.refinanceOffers ?? [],
  };

  const m = form.simulation;
  const D = DEFAULTS.simulation;
  const simulation = {
    returnMeanBps: pick(m.returnMeanBps, D.returnMeanBps)!,
    returnSdBps: pick(m.returnSdBps, D.returnSdBps)!,
    feesBps: pick(m.feesBps, D.feesBps)!,
    inflationBps: pick(m.inflationBps, D.inflationBps)!,
    shortfallAprBps: pick(m.shortfallAprBps, D.shortfallAprBps)!,
    correlationMarketLayoffBps: pick(m.correlationMarketLayoffBps, D.correlationMarketLayoffBps)!,
    correlationMarketBonusBps: pick(m.correlationMarketBonusBps, D.correlationMarketBonusBps)!,
    correlationLayoffBonusBps: pick(m.correlationLayoffBonusBps, D.correlationLayoffBonusBps)!,
    runs: pick(m.runs, D.runs)!,
    seed: pick(m.seed, D.seed)!,
    goalWeights: Object.fromEntries(GOALS.map((g) => [g, m.goalWeights[g] ?? D.goalWeight])) as Record<(typeof GOALS)[number], number>,
  };

  const g = form.strategies;
  const S = DEFAULTS.strategies;
  // Each blank part of a split falls back on its own: bonus → defaults, refund → resolved bonus split.
  const fillSplit = (typed: typeof g.bonusSplit, base: typeof S.bonusSplit) => ({
    debtBps: typed?.debtBps ?? base.debtBps,
    emergencyBps: typed?.emergencyBps ?? base.emergencyBps,
    spendBps: typed?.spendBps ?? base.spendBps,
  });
  const bonusSplit = fillSplit(g.bonusSplit, S.bonusSplit);
  const refundSplit = fillSplit(g.refundSplit, bonusSplit);
  for (const [key, sp] of [['bonusSplit', bonusSplit], ['refundSplit', refundSplit]] as const) {
    if (sp.debtBps + sp.emergencyBps + sp.spendBps !== 10_000) {
      missing.push({ path: `strategies.${key}`, label: `${key === 'bonusSplit' ? 'Bonus' : 'Tax refund'} split must add up to 100%` });
    }
  }
  const strategySettings: StrategySettings = {
    emergencyFundMonths: pick(g.emergencyFundMonths, S.emergencyFundMonths)!,
    investSpreadThresholdAprBps: pick(g.investSpreadThresholdAprBps, S.investSpreadThresholdAprBps)!,
    bonusRule: pick(g.bonusRule, S.bonusRule)!,
    bonusSplit,
    refundRule: pick(g.refundRule, S.refundRule)!,
    refundSplit,
    refinance: pick(g.refinance, S.refinance)!,
    refinanceMinSavingsCents: pick(g.refinanceMinSavingsCents, S.refinanceMinSavingsCents)!,
    preBorrowingMonths: pick(g.preBorrowingMonths, S.preBorrowingMonths)!,
  };
  /** Every strategy a run compares (strategies.ts), resolved against the settings above. */
  const strategies = buildStrategies({ settings: strategySettings, earners });

  // Planned loans are priced, and refinance offers qualify, by the estimated score (credit.ts).
  const refinancing = strategySettings.refinance === 'when_worth_it' && credit.refinanceOffers.length > 0;
  if (!credit.scores.length && (credit.plannedBorrowing.length > 0 || refinancing)) {
    missing.push({ path: 'credit.scores', label: 'Credit score (for planned loans and refinancing)' });
  }
  for (const type of new Set(credit.plannedBorrowing.map((p) => p.type))) {
    if (!credit.rateTable.some((r) => r.loanType === type)) {
      missing.push({ path: `credit.rateTable.${type}`, label: `Loan rates: ${LOAN_TYPE_PLURALS[type]}` });
    }
  }

  // The return model takes the log of 1 + the mean return.
  if (simulation.returnMeanBps <= -10_000) missing.push({ path: 'simulation.returnMeanBps', label: 'Expected return must be above −100%' });
  const months = horizonMonths(earners);
  const maxRuns = Math.min(MAX_RUNS, Math.floor(MAX_RUN_MONTHS / months));
  if (simulation.runs > maxRuns) {
    missing.push({ path: 'simulation.runs', label: `Runs: at most ${maxRuns.toLocaleString('en-US')} for a ${Math.round(months / 12)}-year horizon` });
  }

  // Required answers are reported in the form's order.
  const order = ['earners.', 'spending.', 'debts.', 'taxes.', 'credit.', 'simulation.', 'strategies.'];
  missing.sort((x, y) => order.findIndex((o) => x.path.startsWith(o)) - order.findIndex((o) => y.path.startsWith(o)));

  return {
    inputs: { asOf: derived.asOf, earners, spending, debts, assets, taxes, credit, simulation, strategySettings, strategies },
    missing,
  };
}

export type SimulationInputs = ReturnType<typeof resolveInputs>['inputs'];
