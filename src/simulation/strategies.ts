/**
 * Debt strategies (spec section 2). A strategy is a template: a waterfall of steps that each
 * month's leftover money flows through, top to bottom, plus optional overrides of the household's
 * shared strategy settings. The engine interprets the resolved bundles; nothing here simulates.
 *
 * Adding a strategy means adding one `StrategyTemplate` to `STRATEGY_TEMPLATES`. Adding a way to
 * rank debts means adding one entry to `DEBT_ORDERS`. Both are checked when this module loads.
 */

// ─── Debt orders ────────────────────────────────────────────────────────────

/** What ordering needs to know about a debt, as of the month being simulated. */
export interface DebtForOrdering {
  accountId: string;
  balanceCents: number;
  /** The rate the debt charges right now (promo, variable or penalty rate included). */
  aprBps: number;
  isMortgage: boolean;
}

export interface DebtOrder {
  /** Reads after "Debts, …" in step descriptions. */
  label: string;
  /** Sorts debts that get extra payments first to the front. Ties fall back to accountId. */
  compare: (a: DebtForOrdering, b: DebtForOrdering) => number;
}

export const DEBT_ORDERS = {
  avalanche: {
    label: 'highest APR first',
    compare: (a, b) => b.aprBps - a.aprBps || a.balanceCents - b.balanceCents,
  },
  snowball: {
    label: 'smallest balance first',
    compare: (a, b) => a.balanceCents - b.balanceCents || b.aprBps - a.aprBps,
  },
} satisfies Record<string, DebtOrder>;

export type DebtOrderId = keyof typeof DEBT_ORDERS;

// ─── Steps and templates ──────────────────────────────────────────────────────

/** A step as written in a template. Optional parts fall back to the household's settings. */
export type StepTemplate =
  /** Raise retirement contributions until every earner gets the full employer match. */
  | { kind: 'match' }
  /** Fill the emergency fund to `months` of essential spending; omitted = the household's target. */
  | { kind: 'emergency'; months?: number }
  /**
   * Extra payments on debts in `order`. `minAprBps` skips debts at or below that rate ('threshold'
   * = the household's invest-the-spread APR). The mortgage only gets extra if `includeMortgage`.
   */
  | { kind: 'debts'; order: DebtOrderId; minAprBps?: number | 'threshold'; includeMortgage?: boolean }
  /** Savings and investing. Takes whatever is left, so it is always the last step. */
  | { kind: 'invest' };

export interface Split {
  debtBps: number;
  emergencyBps: number;
  spendBps: number;
}

/** The household's shared strategy settings, as resolved from the form (resolve.ts). */
export interface StrategySettings {
  emergencyFundMonths: number;
  investSpreadThresholdAprBps: number;
  bonusRule: 'same' | 'split';
  bonusSplit: Split;
  refundRule: 'same_as_bonus' | 'split';
  refundSplit: Split;
  refinance: 'never' | 'when_worth_it';
  refinanceMinSavingsCents: number;
  preBorrowingMonths: number;
}

/** Where a month's shortfall is covered from, in order, after minimums can't be paid from income. */
export const SHORTFALL_SOURCES = ['cash_above_floor', 'cash', '401k_loan', 'emergency_card', '401k_withdrawal'] as const;
export type ShortfallSource = (typeof SHORTFALL_SOURCES)[number];

/** Settings a template may set for itself instead of using the household's. */
export type TemplateSettings = Partial<StrategySettings> & { shortfallOrder?: ShortfallSource[] };

export interface StrategyTemplate {
  /** lowercase-kebab, unique; stored with runs and used as a key in results. */
  id: string;
  label: string;
  /** One sentence on where the money goes, for people reading the results. */
  description: string;
  steps: StepTemplate[];
  settings?: TemplateSettings;
}

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function checkTemplate(t: StrategyTemplate) {
  const fail = (why: string) => {
    throw new Error(`Strategy "${t.id}": ${why}`);
  };
  if (!KEBAB.test(t.id)) fail('id must be lowercase-kebab');
  if (!t.label.trim() || !t.description.trim()) fail('label and description are required');
  const investAt = t.steps.findIndex((s) => s.kind === 'invest');
  if (investAt < 0 || investAt !== t.steps.length - 1) fail('steps must end with an invest step, and have no other');
  for (const s of t.steps) {
    if (s.kind === 'debts' && !Object.hasOwn(DEBT_ORDERS, s.order)) fail(`unknown debt order "${s.order}"`);
    if (s.kind === 'emergency' && s.months !== undefined && !(Number.isInteger(s.months) && s.months >= 0)) {
      fail('emergency months must be a whole number of 0 or more');
    }
  }
}

/** Checks every template and that ids are unique; returns the list unchanged. */
export function defineStrategies(templates: StrategyTemplate[]): StrategyTemplate[] {
  const seen = new Set<string>();
  for (const t of templates) {
    checkTemplate(t);
    if (seen.has(t.id)) throw new Error(`Duplicate strategy id "${t.id}"`);
    seen.add(t.id);
  }
  return templates;
}

// ─── Resolved steps ───────────────────────────────────────────────────────────

/** A step with every fallback filled in, as the engine receives it. */
export type Step =
  | { kind: 'match' }
  | { kind: 'emergency'; months: number }
  | { kind: 'debts'; order: DebtOrderId; minAprBps: number | null; includeMortgage: boolean }
  | { kind: 'invest' };

export type DebtsStep = Extract<Step, { kind: 'debts' }>;

/** Account ids of the debts a `debts` step pays extra on, first in line first. */
export function orderDebtsForExtra(debts: DebtForOrdering[], step: DebtsStep): string[] {
  const { compare } = DEBT_ORDERS[step.order];
  return debts
    .filter((d) => d.balanceCents > 0)
    .filter((d) => step.includeMortgage || !d.isMortgage)
    .filter((d) => step.minAprBps === null || d.aprBps > step.minAprBps)
    .sort((a, b) => compare(a, b) || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0))
    .map((d) => d.accountId);
}

/** A template with every fallback filled in: what the engine runs. */
export interface Strategy {
  id: string;
  label: string;
  description: string;
  steps: Step[];
  emergencyFundMonths: number;
  /** 'leftover': the bonus goes through `steps` like monthly leftover. */
  bonus: { rule: 'leftover' } | { rule: 'split'; split: Split };
  refund: { rule: 'leftover' } | { rule: 'split'; split: Split };
  refinance: { policy: 'never' } | { policy: 'when_worth_it'; minSavingsCents: number };
  preBorrowingMonths: number;
  shortfallOrder: ShortfallSource[];
}

export interface StrategyContext {
  settings: StrategySettings;
  earners: Array<{ planOffersLoans: boolean }>;
}

/** The household settings that steps read. */
type StepSettings = Pick<StrategySettings, 'emergencyFundMonths' | 'investSpreadThresholdAprBps'>;

function resolveStep(step: StepTemplate, s: StepSettings): Step {
  switch (step.kind) {
    case 'emergency':
      return { kind: 'emergency', months: step.months ?? s.emergencyFundMonths };
    case 'debts':
      return {
        kind: 'debts',
        order: step.order,
        minAprBps: step.minAprBps === 'threshold' ? s.investSpreadThresholdAprBps : (step.minAprBps ?? null),
        includeMortgage: step.includeMortgage ?? false,
      };
    default:
      return step;
  }
}

/** Resolves templates against the household's settings; template settings win over the household's. */
export function buildStrategies(ctx: StrategyContext, templates: StrategyTemplate[] = STRATEGY_TEMPLATES): Strategy[] {
  const anyPlanLoans = ctx.earners.some((e) => e.planOffersLoans);
  const householdShortfall = SHORTFALL_SOURCES.filter((src) => src !== '401k_loan' || anyPlanLoans);

  return templates.map((t) => {
    const { shortfallOrder, ...overrides } = t.settings ?? {};
    const s: StrategySettings = { ...ctx.settings, ...overrides };
    const bonus: Strategy['bonus'] = s.bonusRule === 'split' ? { rule: 'split', split: s.bonusSplit } : { rule: 'leftover' };
    return {
      id: t.id,
      label: t.label,
      description: t.description,
      steps: t.steps.map((step) => resolveStep(step, s)),
      emergencyFundMonths: s.emergencyFundMonths,
      bonus,
      refund: s.refundRule === 'split' ? { rule: 'split', split: s.refundSplit } : bonus,
      refinance: s.refinance === 'when_worth_it' ? { policy: 'when_worth_it', minSavingsCents: s.refinanceMinSavingsCents } : { policy: 'never' },
      preBorrowingMonths: s.preBorrowingMonths,
      shortfallOrder: shortfallOrder ?? householdShortfall,
    };
  });
}

/** 650 → "6.5%". */
const percent = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`;

export function describeStep(step: Step): string {
  switch (step.kind) {
    case 'match':
      return 'Get the full employer match';
    case 'emergency':
      return `Emergency fund to ${step.months} month${step.months === 1 ? '' : 's'} of essentials`;
    case 'debts': {
      const above = step.minAprBps === null ? '' : ` above ${percent(step.minAprBps)} APR`;
      const mortgage = step.includeMortgage ? ', mortgage included' : '';
      return `Extra payments on debts${above}, ${DEBT_ORDERS[step.order].label}${mortgage}`;
    }
    case 'invest':
      return 'Save or invest the rest';
  }
}

export interface StrategySummary {
  id: string;
  label: string;
  description: string;
  /** Where leftover money goes, one line per step, in order. */
  steps: string[];
}

/**
 * Every strategy in words. The simulation page passes the settings as they stand in the form, so
 * the list follows them as they're typed. Template settings win, as in `buildStrategies`.
 */
export function summarizeStrategies(household: StepSettings, templates: StrategyTemplate[] = STRATEGY_TEMPLATES): StrategySummary[] {
  return templates.map((t) => {
    const s = { ...household, ...t.settings };
    return { id: t.id, label: t.label, description: t.description, steps: t.steps.map((step) => describeStep(resolveStep(step, s))) };
  });
}

// ─── The strategies every run compares ────────────────────────────────────────

const avalanche = { kind: 'debts', order: 'avalanche' } as const;
const invest = { kind: 'invest' } as const;

export const STRATEGY_TEMPLATES = defineStrategies([
  {
    id: 'minimums-only',
    label: 'Minimums only',
    description: 'Pay each debt its minimum and save or invest everything else. The baseline the others are measured against.',
    steps: [invest],
  },
  {
    id: 'avalanche',
    label: 'Avalanche',
    description: 'Put every spare dollar on the highest-APR debt first. Least interest paid.',
    steps: [avalanche, invest],
  },
  {
    id: 'snowball',
    label: 'Snowball',
    description: 'Put every spare dollar on the smallest balance first. Fastest early payoffs.',
    steps: [{ kind: 'debts', order: 'snowball' }, invest],
  },
  {
    id: 'emergency-first',
    label: 'Emergency fund first',
    description: 'Build the full emergency fund, then pay down debts by highest APR.',
    steps: [{ kind: 'emergency' }, avalanche, invest],
  },
  {
    id: 'match-first',
    label: 'Match first',
    description: 'Contribute enough to get the full employer match, then pay down debts by highest APR.',
    steps: [{ kind: 'match' }, avalanche, invest],
  },
  {
    id: 'invest-spread',
    label: 'Invest the spread',
    description: 'Pay extra only on debts that cost more than investing is expected to earn; invest the rest.',
    steps: [{ ...avalanche, minAprBps: 'threshold' }, invest],
  },
  {
    id: 'hybrid',
    label: 'Hybrid',
    description: 'Get the match, keep one month of essentials, pay down debts by highest APR, then finish the emergency fund.',
    steps: [{ kind: 'match' }, { kind: 'emergency', months: 1 }, avalanche, { kind: 'emergency' }, invest],
  },
]);
