import { memo, type ReactNode, useState } from 'react';
import { summarizeStrategies } from '../../../src/simulation/strategies';
import { profileTaxRateApplies, stateTaxRateBps } from '../../../src/simulation/taxTables';
import { formatCents } from '../format';
import { BoolField, ChoiceField, fallback, Group, ListEditor, Subgroup, TextField } from './controls';
import { capitalize, SCORE_BANDS } from './display';
import { formatPercent } from './fields';
import type {
  AdditionalPlan,
  CreditScore,
  DebtForm,
  DerivedDebt,
  EarnerForm,
  Goal,
  LatePayment,
  LoanType,
  Outcome,
  PlannedExpense,
  PlannedLoan,
  RateRow,
  RecurringExpense,
  RefinanceOffer,
  SeasonalBill,
  SimulationForm,
  SimulationView,
  Split,
  VestingSchedule,
} from './types';

/** Applies a change to a copy of the form. */
export type Update = (change: (draft: SimulationForm) => void) => void;

interface SectionProps {
  view: SimulationView;
  form: SimulationForm;
  update: Update;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const FREQUENCIES = [
  ['WEEKLY', 'Weekly'],
  ['BIWEEKLY', 'Every two weeks'],
  ['SEMI_MONTHLY', 'Twice a month'],
  ['MONTHLY', 'Monthly'],
] as const;
const FREQUENCY_LABEL: Record<string, string> = { ...Object.fromEntries(FREQUENCIES), UNKNOWN: 'Irregular' };
const LOAN_TYPES: ReadonlyArray<readonly [LoanType, string]> = [
  ['auto', 'Car loan'],
  ['mortgage', 'Mortgage'],
  ['personal', 'Personal loan'],
  ['student', 'Student loan'],
  ['heloc', 'Home equity line'],
  ['other', 'Other'],
];
const PLAN_KINDS = [
  ['457b', 'Its own (457(b))'],
  ['shared_limit', "Shares the main plan's"],
] as const;
const VESTING_SCHEDULES: ReadonlyArray<readonly [VestingSchedule, string]> = [
  ['cliff', 'Cliff (all at once)'],
  ['graded', 'Graded (a share each year)'],
];
const VESTING_LABEL = Object.fromEntries(VESTING_SCHEDULES) as Record<VestingSchedule, string>;
const EXPENSE_KINDS = [
  ['essential', 'Essential'],
  ['discretionary', 'Discretionary'],
] as const;
/** The engine's score bands as ranges: "Excellent (740+)", "Good (670–739)", …, "Poor (below 580)". */
const SCORE_BAND_OPTIONS = SCORE_BANDS.map((b, i) => {
  const above = SCORE_BANDS[i - 1];
  const range = !above ? `${b.min}+` : b.min === 0 ? `below ${above.min}` : `${b.min}–${above.min - 1}`;
  return [b.name, `${capitalize(b.name)} (${range})`] as const;
});
const GOAL_LABELS: Record<Goal, string> = {
  interest: 'Least interest',
  debtFree: 'Debt-free soonest',
  motivation: 'Early wins',
  safety: 'Safety',
  retirement: 'Retirement',
  wealth: 'Net worth',
  flexibility: 'Flexibility',
  credit: 'Credit score',
};

const outcomeColumns = [
  { key: 'label', label: 'Name', kind: 'text' },
  { key: 'probabilityBps', label: 'Chance (%)', kind: 'percent' },
  { key: 'multiplierBps', label: 'Payout (% of target)', kind: 'rate' },
] as const;
const describeOutcome = (o: Outcome) => `${o.label} · ${formatPercent(o.probabilityBps)} chance · pays ${formatPercent(o.multiplierBps)}`;
const newOutcome = () => ({ label: null, probabilityBps: null, multiplierBps: null }) as unknown as Outcome;
const shortDate = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

function SectionHead({ id, title, children }: { id: string; title: string; children?: ReactNode }) {
  return (
    <div className="section-head">
      <h2 id={id}>{title}</h2>
      {children && <p>{children}</p>}
    </div>
  );
}

// ─── Income ───────────────────────────────────────────────────────────────────

function IncomeSectionImpl({ view, form, update }: SectionProps) {
  const { derived, defaults } = view;
  const streams = derived.incomeStreams;
  const ownerOf = (key: string, owner: string) => form.incomeAssignments[key] ?? owner;

  return (
    <section className="section" aria-labelledby="sim-income">
      <SectionHead id="sim-income" title="Income">
        The bank only shows take-home pay. Enter each person's gross salary; the simulation works out taxes and deductions from it.
      </SectionHead>

      <div className="card sim-group">
        {streams.length > 0 ? (
          <div className="table-wrap streams">
            <table aria-label="Detected paychecks">
              <thead>
                <tr>
                  <th scope="col">Detected paycheck</th>
                  <th scope="col">Schedule</th>
                  <th scope="col" className="num">
                    Per paycheck
                  </th>
                  <th scope="col" className="num">
                    Per month
                  </th>
                  <th scope="col">Paid to</th>
                </tr>
              </thead>
              <tbody>
                {streams.map((s) => (
                  <tr key={s.key}>
                    <td>
                      {s.payer}
                      <span className="stream-sub">
                        {s.institutionName} {s.accountName}
                        {s.bonuses.length > 0 && ` · bonus ${s.bonuses.map((b) => `${formatCents(b.amountCents)} on ${shortDate(b.date)}`).join(', ')}`}
                      </span>
                    </td>
                    <td>{FREQUENCY_LABEL[s.frequency]}</td>
                    <td className="num">{formatCents(s.netPayCents)}</td>
                    <td className="num">{formatCents(s.monthlyNetCents)}</td>
                    <td>
                      <select
                        aria-label={`Paid to: ${s.payer}`}
                        value={ownerOf(s.key, s.ownerUserId)}
                        onChange={(e) =>
                          update((f) => {
                            if (e.target.value === s.ownerUserId) delete f.incomeAssignments[s.key];
                            else f.incomeAssignments[s.key] = e.target.value;
                          })
                        }
                      >
                        {derived.users.map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.displayName}
                          </option>
                        ))}
                        <option value="ignore">Not a paycheck</option>
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted small" style={{ margin: 0 }}>
            No regular paychecks found in the last 12 months of transactions.
          </p>
        )}
        <p className="streams-note">Paychecks found in the last 12 months of deposits. Change “Paid to” if one belongs to someone else, such as on a joint account.</p>
      </div>

      {form.earners.map((e, i) => {
        const user = derived.users.find((u) => u.id === e.userId);
        const mine = streams.filter((s) => ownerOf(s.key, s.ownerUserId) === e.userId);
        const main = mine.find((s) => s.frequency !== 'UNKNOWN');
        const netMonthly = mine.reduce((sum, s) => sum + (s.monthlyNetCents ?? 0), 0);
        const profileNote =
          view.profile?.userId === e.userId && view.profile.incomeCents !== null
            ? `From your profile: ${formatCents(view.profile.incomeCents)}/month gross (${formatCents(view.profile.incomeCents * 12)}/year)${
                view.profile.payFrequency ? `, paid ${FREQUENCY_LABEL[view.profile.payFrequency]!.toLowerCase()}` : ''
              }.`
            : null;
        return (
          <EarnerFields
            key={e.userId}
            name={user?.displayName ?? e.userId}
            earner={e}
            netMonthlyCents={mine.length ? netMonthly : null}
            frequencyFallback={main?.frequency ?? null}
            profileNote={profileNote}
            defaults={defaults.earner}
            set={(change) => update((f) => change(f.earners[i]!))}
          />
        );
      })}
    </section>
  );
}

function EarnerFields({
  name,
  earner: e,
  netMonthlyCents,
  frequencyFallback,
  profileNote,
  defaults: d,
  set,
}: {
  name: string;
  earner: EarnerForm;
  netMonthlyCents: number | null;
  frequencyFallback: string | null;
  profileNote: string | null;
  defaults: SimulationView['defaults']['earner'];
  set(change: (e: EarnerForm) => void): void;
}) {
  const p = `earners.${e.userId}`;
  // Match that doesn't vest at once needs the job's start (resolve.ts).
  const vests = (e.vestingYears ?? 0) > 0 && ((e.matchBps ?? 0) > 0 || (e.additionalPlans ?? []).some((plan) => (plan.matchBps ?? 0) > 0));
  const field = <K extends keyof EarnerForm>(key: K) => ({
    name: `${p}.${key}`,
    value: e[key] as EarnerForm[K],
    onChange: (v: EarnerForm[K] | null) => set((x) => void (x[key] = v as EarnerForm[K])),
  });

  const bankNote =
    netMonthlyCents !== null
      ? `Take-home pay in the bank: ${formatCents(netMonthlyCents)} a month${frequencyFallback ? `, paid ${FREQUENCY_LABEL[frequencyFallback]!.toLowerCase()}` : ''}.`
      : null;
  const groupNote = [profileNote, bankNote].filter(Boolean).join(' ') || undefined;

  return (
    <Group legend={name} note={groupNote}>
      <Subgroup title="Pay">
        <TextField {...field('grossSalaryCents')} label="Gross salary per year ($)" kind="money" needed />
        <ChoiceField
          {...field('payFrequency')}
          label="Pay frequency"
          options={FREQUENCIES}
          fallback={frequencyFallback && frequencyFallback !== 'UNKNOWN' ? { source: 'transactions', text: FREQUENCY_LABEL[frequencyFallback]! } : undefined}
        />
        <TextField {...field('annualRaiseBps')} label="Annual raise (%)" kind="percent" fallback={fallback('default', 'percent', d.annualRaiseBps)} />
      </Subgroup>

      <Subgroup title="Age and retirement">
        <TextField {...field('age')} label="Age" kind="int" range={{ min: 16, max: 100 }} needed />
        <TextField {...field('retirementAge')} label="Retirement age" kind="int" range={{ min: 30, max: 100 }} needed />
        <TextField {...field('socialSecurityMonthlyCents')} label="Social Security per month ($)" kind="money" hint="At claiming age, in today’s dollars, from ssa.gov." />
      </Subgroup>

      <Subgroup title="Bonus">
        <TextField {...field('bonusTargetCents')} label="Target bonus per year ($)" kind="money" />
        <TextField {...field('bonusMonths')} label="Paid in months" kind="monthList" hint="Month numbers, e.g. 3 for March." />
        <ListEditor<Outcome>
          name={`${p}.bonusRatings`}
          legend="Bonus ratings"
          max={10}
          rows={e.bonusRatings}
          fallbackRows={d.bonusRatings}
          fallbackSource="default"
          describe={describeOutcome}
          columns={[...outcomeColumns]}
          newRow={newOutcome}
          onChange={(rows) => set((x) => void (x.bonusRatings = rows))}
          hint="Chances must add up to 100%."
        />
        <ListEditor<Outcome>
          name={`${p}.companyFactors`}
          legend="Company performance"
          max={10}
          rows={e.companyFactors}
          fallbackRows={d.companyFactors}
          fallbackSource="default"
          describe={describeOutcome}
          columns={[...outcomeColumns]}
          newRow={newOutcome}
          onChange={(rows) => set((x) => void (x.companyFactors = rows))}
          hint="Shrinks the bonus pool whatever the rating. Chances must add up to 100%."
        />
      </Subgroup>

      <Subgroup title="If income stops">
        <TextField {...field('jobLossProbabilityBps')} label="Chance of job loss per year (%)" kind="percent" fallback={fallback('default', 'percent', d.jobLossProbabilityBps)} />
        <TextField {...field('jobLossMonths')} label="Months out of work" kind="int" range={{ min: 0, max: 60 }} fallback={fallback('default', 'int', d.jobLossMonths)} />
        <TextField {...field('jobEndMonth')} label="Job ends after (month)" kind="month" hint="For a contract with a known end. Leave blank if the job has no end date." />
        <TextField {...field('jobExtensionChanceBps')} label="Chance it's extended (%)" kind="percent" fallback={e.jobEndMonth ? { source: 'default', text: '0%' } : undefined} />
        <TextField {...field('severanceWeeks')} label="Severance (weeks of pay)" kind="int" range={{ min: 0, max: 104 }} />
        <TextField {...field('unemploymentWeeklyCents')} label="Unemployment per week ($)" kind="money" />
        <TextField {...field('unemploymentMaxWeeks')} label="Unemployment weeks" kind="int" range={{ min: 0, max: 104 }} />
        <TextField {...field('disabilityBenefitBps')} label="Disability insurance (% of pay)" kind="percent" />
        <TextField {...field('disabilityWaitingDays')} label="Disability waiting period (days)" kind="int" range={{ min: 0, max: 730 }} />
      </Subgroup>

      <Subgroup title="Workplace retirement plan">
        <TextField {...field('contributionBps')} label="Your contribution (% of pay)" kind="percent" />
        <TextField {...field('traditionalShareBps')} label="Pre-tax share (%)" kind="percent" fallback={fallback('default', 'percent', d.traditionalShareBps)} hint="The rest goes to Roth." />
        <TextField {...field('matchBps')} label="Employer match (% of yours)" kind="rate" />
        <TextField {...field('matchCapBps')} label="Match up to (% of pay)" kind="percent" />
        <TextField {...field('vestingYears')} label="Years until match fully vests" kind="int" range={{ min: 0, max: 10 }} hint="0 if it vests at once." />
        <ChoiceField
          {...field('vestingSchedule')}
          label="Vesting schedule"
          options={VESTING_SCHEDULES}
          fallback={{ source: 'default', text: VESTING_LABEL[d.vestingSchedule] }}
        />
        <TextField
          {...field('hireMonth')}
          label="Started this job (month)"
          kind="month"
          needed={vests}
          hint="Service toward vesting counts from here. Leaving the job loses match not yet vested."
        />
        <BoolField {...field('matchOnBonus')} label="Bonus is matched" />
        <BoolField {...field('matchTrueUp')} label="Year-end true-up" />
        <BoolField {...field('planOffersLoans')} label="Plan offers loans" />
        <ListEditor<AdditionalPlan>
          name={`${p}.additionalPlans`}
          legend="Other workplace plans"
          max={3}
          rows={e.additionalPlans}
          fallbackRows={[]}
          fallbackSource="default"
          describe={(x) => `${x.label}: ${formatPercent(x.contributionBps)} of pay`}
          columns={[
            { key: 'label', label: 'Plan', kind: 'text' },
            { key: 'kind', label: 'Contribution limit', options: PLAN_KINDS },
            { key: 'contributionBps', label: 'Your contribution (%)', kind: 'percent' },
            { key: 'traditionalShareBps', label: 'Pre-tax share (%)', kind: 'percent', optional: true },
            { key: 'matchBps', label: 'Match (% of yours)', kind: 'rate', optional: true },
            { key: 'matchCapBps', label: 'Match up to (% of pay)', kind: 'percent', optional: true },
          ]}
          newRow={() => ({ label: null, kind: null, contributionBps: null }) as unknown as AdditionalPlan}
          onChange={(rows) => set((x) => void (x.additionalPlans = rows))}
          hint="A second plan at the same job, such as a 457(b) next to a 403(b). A 457(b) has its own yearly limit; other plans share the main plan's."
        />
      </Subgroup>
    </Group>
  );
}

// ─── Spending ─────────────────────────────────────────────────────────────────

function SpendingSectionImpl({ view, form, update }: SectionProps) {
  const { derived, defaults } = view;
  const ds = derived.spending;
  const s = form.spending;
  const field = <K extends keyof SimulationForm['spending']>(key: K) => ({
    name: `spending.${key}`,
    value: s[key],
    onChange: (v: SimulationForm['spending'][K] | null) => update((f) => void (f.spending[key] = v as SimulationForm['spending'][K])),
  });

  return (
    <section className="section" aria-labelledby="sim-spending">
      <SectionHead id="sim-spending" title="Spending">
        {ds
          ? `Averaged over ${ds.monthsOfData} ${ds.monthsOfData === 1 ? 'month' : 'months'} of card and bank transactions. Transfers and debt payments are left out, because debts are modelled separately.`
          : 'No spending history yet. Enter monthly amounts.'}
      </SectionHead>
      <Group legend="Household spending">
        <Subgroup title="Every month">
          <TextField {...field('essentialMonthlyCents')} label="Essential spending ($)" kind="money" fallback={fallback('transactions', 'money', ds?.essentialMonthlyCents)} needed hint="Housing, utilities, groceries, insurance, transport, medical." />
          <TextField {...field('discretionaryMonthlyCents')} label="Discretionary spending ($)" kind="money" fallback={fallback('transactions', 'money', ds?.discretionaryMonthlyCents)} needed hint="Everything else." />
          <TextField {...field('cuttableBps')} label="Could cut in a crisis (%)" kind="percent" fallback={fallback('default', 'percent', defaults.spending.cuttableBps)} hint="Share of discretionary spending." />
          <TextField {...field('expenseInflationBps')} label="Expense inflation per year (%)" kind="percent" fallback={fallback('default', 'percent', defaults.spending.expenseInflationBps)} />
        </Subgroup>
        <Subgroup title="Irregular costs">
          <TextField {...field('healthcareOopMaxCents')} label="Health out-of-pocket max ($ / year)" kind="money" />
          <ListEditor<SeasonalBill>
            name="spending.seasonalBills"
            legend="Seasonal bills"
            max={24}
            rows={s.seasonalBills}
            fallbackRows={(ds?.seasonalBills ?? []).map((b) => ({ month: b.month, amountCents: b.extraCents }))}
            fallbackSource="transactions"
            describe={(b) => `${MONTHS[b.month - 1]}: +${formatCents(b.amountCents)}`}
            columns={[
              { key: 'month', label: 'Month number', kind: 'int', range: { min: 1, max: 12 } },
              { key: 'amountCents', label: 'Extra amount ($)', kind: 'money' },
            ]}
            newRow={() => ({ month: null, amountCents: null }) as unknown as SeasonalBill}
            onChange={(rows) => update((f) => void (f.spending.seasonalBills = rows))}
            hint="Months that cost more than usual: insurance premiums, holidays, property tax."
          />
          <ListEditor<PlannedExpense>
            name="spending.plannedExpenses"
            legend="Planned large expenses"
            max={24}
            rows={s.plannedExpenses}
            fallbackRows={[]}
            fallbackSource="default"
            describe={(x) => `${x.label}: ${formatCents(x.amountCents)} in ${x.month}`}
            columns={[
              { key: 'label', label: 'What', kind: 'text' },
              { key: 'amountCents', label: 'Amount ($)', kind: 'money' },
              { key: 'month', label: 'Month', kind: 'month' },
            ]}
            newRow={() => ({ label: null, amountCents: null, month: null }) as unknown as PlannedExpense}
            onChange={(rows) => update((f) => void (f.spending.plannedExpenses = rows))}
            hint="A car, a roof, tuition. Month as YYYY-MM."
          />
          <ListEditor<RecurringExpense>
            name="spending.recurringExpenses"
            legend="Recurring payments"
            max={24}
            rows={s.recurringExpenses}
            fallbackRows={[]}
            fallbackSource="default"
            describe={(x) => `${x.label}: ${formatCents(x.monthlyCents)} a month from ${x.startMonth}${x.endMonth ? ` to ${x.endMonth}` : ''}`}
            columns={[
              { key: 'label', label: 'What', kind: 'text' },
              { key: 'monthlyCents', label: 'Per month ($)', kind: 'money' },
              { key: 'startMonth', label: 'First month', kind: 'month' },
              { key: 'endMonth', label: 'Last month', kind: 'month', optional: true },
              { key: 'kind', label: 'Kind', options: EXPENSE_KINDS },
            ]}
            newRow={() => ({ label: null, monthlyCents: null, startMonth: null, kind: null }) as unknown as RecurringExpense}
            onChange={(rows) => update((f) => void (f.spending.recurringExpenses = rows))}
            hint="Monthly payments that start or stop on a date, on top of the spending above: helping with a child's loans after graduation, your share of someone else's debt. Months as YYYY-MM; leave the last month blank if there's no end."
          />
        </Subgroup>
      </Group>
    </section>
  );
}

// ─── Debts ────────────────────────────────────────────────────────────────────

function DebtsSectionImpl({ view, form, update }: SectionProps) {
  const { derived } = view;
  return (
    <section className="section" aria-labelledby="sim-debts">
      <SectionHead id="sim-debts" title="Debts">
        Balances, rates and minimums come from your banks. Fill in the terms banks don't report, like promo rates and penalty APRs.
      </SectionHead>
      {derived.debts.length === 0 && <p className="card muted">No debts linked. Connect a bank on the Accounts tab.</p>}
      {derived.debts.map((d) => {
        const i = form.debts.findIndex((x) => x.accountId === d.accountId);
        if (i < 0) return null;
        return <DebtFields key={d.accountId} debt={d} form={form.debts[i]!} view={view} set={(change) => update((f) => change(f.debts[i]!))} />;
      })}
    </section>
  );
}

function DebtFields({ debt: d, form: f, view, set }: { debt: DerivedDebt; form: DebtForm; view: SimulationView; set(change: (x: DebtForm) => void): void }) {
  const p = `debts.${d.accountId}`;
  const field = <K extends keyof DebtForm>(key: K) => ({
    name: `${p}.${key}`,
    value: f[key] as DebtForm[K],
    onChange: (v: DebtForm[K] | null) => set((x) => void (x[key] = v as DebtForm[K])),
  });
  /** Bank value, or the term typed on the Accounts tab when that's where it came from. */
  const bank = (kind: Parameters<typeof fallback>[1], value: unknown, source: DerivedDebt['aprSource'] = 'provider') =>
    fallback(source === 'manual' ? 'terms' : 'bank', kind, value);
  const yesNo = (v: boolean | null | undefined) => (v === null || v === undefined ? undefined : { source: 'bank' as const, text: v ? 'Yes' : 'No' });
  const isCard = d.type === 'credit';
  const mortgage = d.loanDetails?.kind === 'mortgage' ? d.loanDetails : null;
  const student = d.loanDetails?.kind === 'student' ? d.loanDetails : null;
  const isStudent = student !== null || d.subtype === 'student';
  const isMortgage = mortgage !== null || d.subtype === 'mortgage';
  const cm = view.defaults.cardMinimum;
  const legend = d.mask ? `${d.name} ••${d.mask}` : d.name;

  const facts = [
    d.institutionName,
    d.balanceMissing ? 'no balance from the bank, counted as $0' : `${formatCents(d.balanceCents)} owed`,
    d.creditLimitCents ? `${formatCents(d.creditLimitCents)} limit` : null,
    d.aprs.length > 1 ? d.aprs.map((a) => `${a.type.replace(/_apr$/, '').replace(/_/g, ' ')} ${formatPercent(a.bps)}`).join(', ') : null,
    mortgage?.rateType ? `${mortgage.rateType} rate` : null,
    mortgage?.hasPmi === true ? 'has PMI' : mortgage?.hasPmi === false ? 'no PMI' : null,
    student?.loanStatusType ? `in ${student.loanStatusType}` : null,
    d.isOverdue ? 'overdue' : null,
  ].filter(Boolean);

  return (
    <Group legend={legend} note={facts.join(' · ')}>
      <Subgroup title="Terms">
        <TextField {...field('aprBps')} label="APR (%)" kind="rate" fallback={bank('rate', d.aprBps, d.aprSource)} needed />
        <TextField {...field('minimumPaymentCents')} label="Minimum payment ($)" kind="money" fallback={bank('money', d.minimumPaymentCents, d.minimumPaymentSource)} needed />
        <TextField {...field('dueDay')} label="Due day of month" kind="int" range={{ min: 1, max: 31 }} fallback={bank('int', d.dueDay, d.dueDateSource)} />
        {isCard && <TextField {...field('statementDay')} label="Statement day of month" kind="int" range={{ min: 1, max: 31 }} fallback={bank('int', d.statementDay)} />}
        {!isCard && <TextField {...field('remainingTermMonths')} label="Payments left (months)" kind="int" range={{ min: 0, max: 600 }} fallback={bank('int', d.remainingTermMonths)} />}
        <TextField {...field('lateFeeCents')} label="Late fee ($)" kind="money" />
        <TextField {...field('penaltyAprBps')} label="Penalty APR (%)" kind="rate" />
      </Subgroup>

      {isCard && (
        <Subgroup title="Card details">
          <BoolField {...field('paidInFull')} label="Paid in full every month" fallback={yesNo(d.paidInFull)} />
          <ChoiceField
            {...field('minimumRule')}
            label="How the minimum is set"
            options={[
              ['percent_plus_interest', '% of balance + interest'],
              ['percent', '% of balance'],
              ['fixed', 'Fixed amount'],
            ]}
            fallback={{ source: 'default', text: '% of balance + interest' }}
          />
          <TextField {...field('minimumPercentBps')} label="Minimum: % of balance" kind="percent" fallback={fallback('default', 'percent', cm.percentBps)} />
          <TextField {...field('minimumFloorCents')} label="Minimum: at least ($)" kind="money" fallback={fallback('default', 'money', cm.floorCents)} />
          <TextField {...field('promoAprBps')} label="Promo APR (%)" kind="rate" />
          <TextField {...field('promoEndDate')} label="Promo ends" kind="date" hint="YYYY-MM-DD" />
          <BoolField {...field('deferredInterest')} label="Deferred interest" />
        </Subgroup>
      )}

      {!isCard && (
        <Subgroup title="Loan details">
          <ChoiceField
            {...field('variableIndex')}
            label="Variable rate index"
            options={[
              ['prime', 'Prime rate'],
              ['sofr', 'SOFR'],
              ['other', 'Other'],
            ]}
            fallback={mortgage?.rateType === 'fixed' ? { source: 'bank', text: 'Fixed rate' } : undefined}
          />
          <TextField {...field('variableMarginBps')} label="Margin over index (%)" kind="rate" />
          <BoolField {...field('secured')} label="Secured by collateral" />
          <TextField {...field('collateralValueCents')} label={isMortgage ? 'Other collateral value ($)' : 'Collateral value ($)'} kind="money" />
          <TextField {...field('collateralDepreciationBps')} label="Collateral depreciation per year (%)" kind="percent" />
          <BoolField {...field('prepaymentPenalty')} label="Prepayment penalty" fallback={yesNo(mortgage?.hasPrepaymentPenalty)} />
          <BoolField {...field('taxDeductible')} label="Interest is tax-deductible" />
        </Subgroup>
      )}

      {isStudent && (
        <Subgroup title="Student loan">
          <ChoiceField
            {...field('studentLoanType')}
            label="Federal or private"
            options={[
              ['federal', 'Federal'],
              ['private', 'Private'],
            ]}
          />
          <TextField {...field('repaymentPlan')} label="Repayment plan" kind="text" fallback={fallback('bank', 'text', student?.repaymentPlanDescription ?? student?.repaymentPlanType)} />
          <TextField {...field('pslfPaymentsMade')} label="PSLF qualifying payments" kind="int" range={{ min: 0, max: 120 }} fallback={fallback('bank', 'int', student?.pslfPaymentsMade)} />
        </Subgroup>
      )}

      {isMortgage && (
        <Subgroup title="Home">
          <TextField {...field('homeValueCents')} label="Home value ($)" kind="money" />
          <TextField {...field('pmiMonthlyCents')} label="PMI per month ($)" kind="money" />
          <TextField {...field('pmiDropLtvBps')} label="PMI drops at loan-to-value (%)" kind="percent" fallback={mortgage?.hasPmi ? fallback('default', 'percent', 8000) : undefined} />
          <TextField
            {...field('escrowMonthlyCents')}
            label="Escrow per month ($)"
            kind="money"
            hint={mortgage?.escrowBalanceCents ? `Escrow balance: ${formatCents(mortgage.escrowBalanceCents)}` : undefined}
          />
        </Subgroup>
      )}
    </Group>
  );
}

// ─── Savings and retirement ───────────────────────────────────────────────────

function AssetsSectionImpl({ view, form, update }: SectionProps) {
  const { derived, defaults, profile } = view;
  const da = derived.assets;
  const a = form.assets;
  const linked = da.investmentAccounts.length > 0;
  const m = profile?.manualAssets;
  const hasManual = Boolean(m && (m.cashCents > 0 || m.traditionalCents > 0 || m.rothCents > 0 || m.taxableCents > 0 || m.hsaCents > 0));
  const field = <K extends keyof SimulationForm['assets']>(key: K) => ({
    name: `assets.${key}`,
    value: a[key],
    onChange: (v: SimulationForm['assets'][K] | null) => update((f) => void (f.assets[key] = v as SimulationForm['assets'][K])),
  });
  const noBalance = [...da.cashAccounts, ...da.investmentAccounts].filter((x) => x.balanceCents === null).map((x) => x.name);
  const cashSource = (m?.cashCents ?? 0) > 0 && da.cashAccounts.length === 0 ? 'profile' : 'bank';
  const bucketSource = (k: keyof typeof da.buckets) => {
    const manualCents =
      k === 'traditional' ? (m?.traditionalCents ?? 0) : k === 'roth' ? (m?.rothCents ?? 0) : k === 'taxable' ? (m?.taxableCents ?? 0) : (m?.hsaCents ?? 0);
    const hasBankBucket = da.investmentAccounts.some((x) => x.bucket === k);
    return manualCents > 0 && !hasBankBucket ? 'profile' : 'bank';
  };
  const bucket = (k: keyof typeof da.buckets) => (linked || da.buckets[k] > 0 ? fallback(bucketSource(k), 'money', da.buckets[k]) : undefined);

  return (
    <section className="section" aria-labelledby="sim-assets">
      <SectionHead id="sim-assets" title="Savings and retirement">
        {linked
          ? 'Balances come from your linked accounts.'
          : 'No investment or retirement accounts are linked. Connect the bank that holds them, add them on Profile, or enter the balances here.'}
        {hasManual && ' Totals include the accounts you added by hand on Profile and stay live while fields are left blank.'}
      </SectionHead>
      {noBalance.length > 0 && (
        <p className="notice notice-warn small">The bank sent no balance for {noBalance.join(', ')}, so the totals below leave it out. Type the full total if you know it.</p>
      )}
      <Group legend="Balances">
        <Subgroup title="Cash">
          <TextField {...field('cashCents')} label="Cash on hand ($)" kind="money" fallback={fallback(cashSource, 'money', da.cashCents)} hint="Checking, savings, money market and CDs." />
          <TextField {...field('minimumCheckingCents')} label="Always keep in checking ($)" kind="money" fallback={fallback('default', 'money', defaults.assets.minimumCheckingCents)} />
          <TextField
            {...field('savingsApyBps')}
            label="Savings rate, APY (%)"
            kind="percent"
            fallback={da.savingsApyBps !== null ? fallback('bank', 'percent', da.savingsApyBps) : fallback('default', 'percent', defaults.assets.savingsApyBps)}
          />
        </Subgroup>
        <Subgroup title="Retirement and investments">
          <TextField {...field('traditionalCents')} label="Traditional 401(k) / IRA ($)" kind="money" fallback={bucket('traditional')} />
          <TextField {...field('rothCents')} label="Roth 401(k) / IRA ($)" kind="money" fallback={bucket('roth')} />
          <TextField {...field('taxableCents')} label="Taxable brokerage ($)" kind="money" fallback={bucket('taxable')} />
          <TextField {...field('hsaCents')} label="HSA ($)" kind="money" fallback={bucket('hsa')} />
          <BoolField {...field('hsaInvested')} label="HSA is invested" />
        </Subgroup>
      </Group>
    </section>
  );
}

// ─── Taxes ────────────────────────────────────────────────────────────────────

function TaxesSectionImpl({ view, form, update }: SectionProps) {
  const d = view.defaults.taxes;
  const t = form.taxes;
  const field = <K extends keyof SimulationForm['taxes']>(key: K) => ({
    name: `taxes.${key}`,
    value: t[key],
    onChange: (v: SimulationForm['taxes'][K] | null) => update((f) => void (f.taxes[key] = v as SimulationForm['taxes'][K])),
  });
  // Remounts the rate field, which holds its own text, when choosing a state changes the rate.
  const [rateRevision, setRateRevision] = useState(0);
  /** The profile's rate goes with the profile's state: it leaves when another is chosen, and comes back with it. */
  const chooseState = (state: string | null) => {
    const profileBps = view.profile?.effectiveStateTaxBps ?? null;
    const applies = profileTaxRateApplies(state, view.profile?.taxState ?? null);
    let rate = t.stateTaxBps;
    if (applies) rate ??= profileBps;
    else if (rate === profileBps) rate = null;
    update((f) => {
      f.taxes.state = state;
      f.taxes.stateTaxBps = rate;
    });
    if (rate !== t.stateTaxBps) setRateRevision((r) => r + 1);
  };
  return (
    <section className="section" aria-labelledby="sim-taxes">
      <SectionHead id="sim-taxes" title="Taxes">
        Used to turn gross pay into take-home pay. Federal brackets are built in; state income tax is one flat rate for now.
      </SectionHead>
      <Group legend="Household taxes">
        <Subgroup>
          <ChoiceField
            {...field('filingStatus')}
            label="Filing status"
            needed
            options={[
              ['married_joint', 'Married filing jointly'],
              ['married_separate', 'Married filing separately'],
              ['single', 'Single'],
              ['head_of_household', 'Head of household'],
            ]}
          />
          <TextField {...field('state')} onChange={chooseState} label="State" kind="state" needed hint="Two-letter code, e.g. OH." />
          <TextField {...field('dependents')} label="Dependents" kind="int" range={{ min: 0, max: 20 }} fallback={fallback('default', 'int', d.dependents)} />
          <TextField
            key={rateRevision}
            {...field('stateTaxBps')}
            label="State income tax (%)"
            kind="percent"
            fallback={fallback('default', 'percent', stateTaxRateBps(t.state) ?? d.stateTaxBps)}
            hint="Your state's rate on most of your income."
          />
          <TextField {...field('localTaxBps')} label="Local income tax (%)" kind="percent" fallback={fallback('default', 'percent', d.localTaxBps)} />
          <ChoiceField
            {...field('deduction')}
            label="Deduction"
            options={[
              ['auto', 'Whichever is larger'],
              ['standard', 'Standard deduction'],
              ['itemize', 'Itemize'],
            ]}
            fallback={{ source: 'default', text: 'Whichever is larger' }}
          />
          <TextField {...field('retirementTaxRateBps')} label="Tax rate in retirement (%)" kind="percent" fallback={fallback('default', 'percent', d.retirementTaxRateBps)} />
        </Subgroup>
      </Group>
    </section>
  );
}

// ─── Credit ───────────────────────────────────────────────────────────────────

function CreditSectionImpl({ view, form, update }: SectionProps) {
  const { derived } = view;
  const c = form.credit;
  const field = <K extends keyof SimulationForm['credit']>(key: K) => ({
    name: `credit.${key}`,
    value: c[key],
    onChange: (v: SimulationForm['credit'][K] | null) => update((f) => void (f.credit[key] = v as SimulationForm['credit'][K])),
  });
  const set = <K extends keyof SimulationForm['credit']>(key: K) => (rows: SimulationForm['credit'][K]) => update((f) => void (f.credit[key] = rows));
  const people: Array<readonly [string, string]> = derived.users.map((u) => [u.id, u.displayName] as const);
  const util = derived.credit.utilizationBps;

  return (
    <section className="section" aria-labelledby="sim-credit">
      <SectionHead id="sim-credit" title="Credit">
        Card utilization from your banks is {util === null ? 'unknown' : formatPercent(util)}
        {derived.credit.anyOverdue ? ', and a payment is overdue.' : ', with no overdue payments reported.'}
      </SectionHead>
      <Group legend="Credit profile">
        <Subgroup title="History">
          <TextField {...field('oldestAccountYears')} label="Oldest account (years)" kind="int" range={{ min: 0, max: 80 }} />
          <TextField {...field('accountCount')} label="Credit accounts" kind="int" range={{ min: 0, max: 200 }} fallback={fallback('bank', 'int', derived.debts.length || null)} />
          <TextField {...field('hardInquiries')} label="Hard inquiries, last 12 months" kind="int" range={{ min: 0, max: 50 }} />
          <ListEditor<CreditScore>
            name="credit.scores"
            legend="Credit scores"
            max={10}
            rows={c.scores}
            fallbackRows={[]}
            fallbackSource="default"
            describe={(s) => `${s.model}: ${s.score}`}
            columns={[
              { key: 'userId', label: 'Person', options: people, optional: true },
              { key: 'model', label: 'Score model', kind: 'text' },
              { key: 'score', label: 'Score', kind: 'int', range: { min: 300, max: 850 } },
            ]}
            newRow={() => ({ userId: null, model: null, score: null }) as unknown as CreditScore}
            onChange={set('scores')}
            hint="e.g. FICO 8, VantageScore 4.0."
          />
          <ListEditor<LatePayment>
            name="credit.latePayments"
            legend="Late payments"
            max={24}
            rows={c.latePayments}
            fallbackRows={[]}
            fallbackSource="default"
            describe={(l) => `${l.month}: ${l.description}`}
            columns={[
              { key: 'month', label: 'Month', kind: 'month' },
              { key: 'description', label: 'Which account', kind: 'text' },
            ]}
            newRow={() => ({ month: null, description: null }) as unknown as LatePayment}
            onChange={set('latePayments')}
          />
        </Subgroup>
        <Subgroup title="Future borrowing">
          <ListEditor<PlannedLoan>
            name="credit.plannedBorrowing"
            legend="Planned borrowing"
            max={24}
            rows={c.plannedBorrowing}
            fallbackRows={[]}
            fallbackSource="default"
            describe={(l) => `${l.type}: ${formatCents(l.amountCents)} in ${l.month}`}
            columns={[
              { key: 'type', label: 'Loan type', options: LOAN_TYPES },
              { key: 'amountCents', label: 'Amount ($)', kind: 'money' },
              { key: 'month', label: 'Month', kind: 'month' },
              { key: 'termMonths', label: 'Term (months)', kind: 'int', range: { min: 1, max: 480 } },
            ]}
            newRow={() => ({ type: null, amountCents: null, month: null, termMonths: null }) as unknown as PlannedLoan}
            onChange={set('plannedBorrowing')}
          />
          <ListEditor<RateRow>
            name="credit.rateTable"
            legend="Loan rates by credit score"
            max={48}
            rows={c.rateTable}
            fallbackRows={[]}
            fallbackSource="default"
            describe={(r) => `${r.loanType} · ${r.band}: ${formatPercent(r.aprBps)}`}
            columns={[
              { key: 'loanType', label: 'Loan type', options: LOAN_TYPES },
              { key: 'band', label: 'Score band', options: SCORE_BAND_OPTIONS },
              { key: 'aprBps', label: 'APR (%)', kind: 'rate' },
            ]}
            newRow={() => ({ loanType: null, band: null, aprBps: null }) as unknown as RateRow}
            onChange={set('rateTable')}
            hint="From lender quotes."
          />
          <ListEditor<RefinanceOffer>
            name="credit.refinanceOffers"
            legend="Refinance and balance-transfer offers"
            max={24}
            rows={c.refinanceOffers}
            fallbackRows={[]}
            fallbackSource="default"
            describe={(o) => `${o.label}: ${formatPercent(o.aprBps)}`}
            columns={[
              { key: 'label', label: 'Offer', kind: 'text' },
              { key: 'minScore', label: 'Score needed', kind: 'int', range: { min: 300, max: 850 } },
              { key: 'feeBps', label: 'Fee (%)', kind: 'percent' },
              { key: 'aprBps', label: 'New APR (%)', kind: 'rate' },
              { key: 'termMonths', label: 'Term (months)', kind: 'int', range: { min: 1, max: 480 } },
            ]}
            newRow={() => ({ label: null, minScore: null, feeBps: null, aprBps: null, termMonths: null }) as unknown as RefinanceOffer}
            onChange={set('refinanceOffers')}
          />
        </Subgroup>
      </Group>
    </section>
  );
}

// ─── Market and simulation settings ───────────────────────────────────────────

function SettingsSectionImpl({ view, form, update }: SectionProps) {
  const d = view.defaults.simulation;
  const m = form.simulation;
  const field = <K extends Exclude<keyof SimulationForm['simulation'], 'goalWeights'>>(key: K, label: string, kind: 'percent' | 'signedPercent' | 'rate' | 'int', range?: { min: number; max: number }) => (
    <TextField
      name={`simulation.${key}`}
      label={label}
      kind={kind}
      range={range}
      value={m[key]}
      fallback={fallback('default', kind, d[key])}
      onChange={(v) => update((f) => void (f.simulation[key] = v as number | null))}
    />
  );
  return (
    <section className="section" aria-labelledby="sim-settings">
      <SectionHead id="sim-settings" title="Market and simulation">
        Assumptions about the future. The defaults are reasonable starting points.
      </SectionHead>
      <Group legend="Assumptions">
        <Subgroup title="Markets">
          {field('returnMeanBps', 'Expected return per year (%)', 'signedPercent')}
          {field('returnSdBps', 'Return volatility (%)', 'percent')}
          {field('feesBps', 'Investment fees per year (%)', 'percent')}
          {field('inflationBps', 'Inflation (%)', 'percent')}
          {field('shortfallAprBps', 'Borrowing rate if cash runs out (%)', 'rate')}
        </Subgroup>
        <Subgroup title="How bad news clusters">
          {field('correlationMarketLayoffBps', 'Market drop ↔ layoff (%)', 'signedPercent')}
          {field('correlationMarketBonusBps', 'Market drop ↔ bonus cut (%)', 'signedPercent')}
          {field('correlationLayoffBonusBps', 'Layoff ↔ bonus cut (%)', 'signedPercent')}
        </Subgroup>
        <Subgroup title="Runs">
          {field('runs', 'Number of runs', 'int', { min: 1, max: 100_000 })}
          {field('seed', 'Random seed', 'int', { min: 0, max: 2_147_483_647 })}
        </Subgroup>
      </Group>
      <Group legend="Goal weights" note="How much each goal matters, from 0 to 10. Used only for the combined ranking.">
        <Subgroup>
          {(Object.keys(GOAL_LABELS) as Goal[]).map((g) => (
            <TextField
              key={g}
              name={`simulation.goalWeights.${g}`}
              label={GOAL_LABELS[g]}
              kind="int"
              range={{ min: 0, max: 10 }}
              value={m.goalWeights[g] ?? null}
              fallback={fallback('default', 'int', d.goalWeight)}
              onChange={(v) =>
                update((f) => {
                  if (v === null) delete f.simulation.goalWeights[g];
                  else f.simulation.goalWeights[g] = v as number;
                })
              }
            />
          ))}
        </Subgroup>
      </Group>
    </section>
  );
}

// ─── Strategies ───────────────────────────────────────────────────────────────

function StrategiesSectionImpl({ view, form, update }: SectionProps) {
  const d = view.defaults.strategies;
  const g = form.strategies;
  const field = <K extends keyof SimulationForm['strategies']>(key: K) => ({
    name: `strategies.${key}`,
    value: g[key],
    onChange: (v: SimulationForm['strategies'][K] | null) => update((f) => void (f.strategies[key] = v as SimulationForm['strategies'][K])),
  });

  /** The bonus split as it will resolve: typed parts, defaults for the rest. The refund split falls back to it. */
  const bonusResolved: Split = {
    debtBps: g.bonusSplit?.debtBps ?? d.bonusSplit.debtBps,
    emergencyBps: g.bonusSplit?.emergencyBps ?? d.bonusSplit.emergencyBps,
    spendBps: g.bonusSplit?.spendBps ?? d.bonusSplit.spendBps,
  };
  const strategies = summarizeStrategies({
    emergencyFundMonths: g.emergencyFundMonths ?? d.emergencyFundMonths,
    investSpreadThresholdAprBps: g.investSpreadThresholdAprBps ?? d.investSpreadThresholdAprBps,
  });

  const splitFields = (key: 'bonusSplit' | 'refundSplit', title: string, base: Split) =>
    (['debtBps', 'emergencyBps', 'spendBps'] as const).map((part) => (
      <TextField
        key={`${key}.${part}`}
        name={`strategies.${key}.${part}`}
        label={`${title}: ${part === 'debtBps' ? 'debt' : part === 'emergencyBps' ? 'emergency fund' : 'spend'} (%)`}
        kind="percent"
        value={g[key]?.[part] ?? null}
        fallback={fallback('default', 'percent', base[part])}
        onChange={(v) =>
          update((f) => {
            const next = { debtBps: null, emergencyBps: null, spendBps: null, ...f.strategies[key], [part]: v as number | null };
            f.strategies[key] = next.debtBps === null && next.emergencyBps === null && next.spendBps === null ? null : next;
          })
        }
      />
    ));

  return (
    <section className="section" aria-labelledby="sim-strategies">
      <SectionHead id="sim-strategies" title="Strategies">
        Every payoff strategy (avalanche, snowball, emergency fund first, …) runs with these settings, so they compare fairly.
      </SectionHead>
      <Group legend="Strategies compared" note="Each run tries every one of these with the same income, spending and random events. Only where leftover money goes differs.">
        <ul className="sim-strategies" aria-label="Strategies compared">
          {strategies.map((s) => (
            <li key={s.id}>
              <h4>{s.label}</h4>
              <p className="sim-strategy-desc">{s.description}</p>
              <ol aria-label={`${s.label}: where leftover money goes`}>
                {s.steps.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ol>
            </li>
          ))}
        </ul>
      </Group>
      <Group legend="Strategy settings">
        <Subgroup title="Monthly leftover">
          <TextField {...field('emergencyFundMonths')} label="Emergency fund (months of essentials)" kind="int" range={{ min: 0, max: 24 }} fallback={fallback('default', 'int', d.emergencyFundMonths)} />
          <TextField {...field('investSpreadThresholdAprBps')} label="Invest instead below APR (%)" kind="rate" fallback={fallback('default', 'rate', d.investSpreadThresholdAprBps)} />
        </Subgroup>
        <Subgroup title="Bonus">
          <ChoiceField
            {...field('bonusRule')}
            label="Bonus money"
            options={[
              ['same', 'Same as monthly leftover'],
              ['split', 'Fixed split'],
            ]}
            fallback={{ source: 'default', text: 'Same as leftover' }}
          />
          {splitFields('bonusSplit', 'Bonus split', d.bonusSplit)}
        </Subgroup>
        <Subgroup title="Tax refund">
          <ChoiceField
            {...field('refundRule')}
            label="Tax refund money"
            options={[
              ['same_as_bonus', 'Same as bonus'],
              ['split', 'Its own split'],
            ]}
            fallback={{ source: 'default', text: 'Same as bonus' }}
          />
          {splitFields('refundSplit', 'Refund split', bonusResolved)}
        </Subgroup>
        <Subgroup title="Refinancing and new loans">
          <ChoiceField
            {...field('refinance')}
            label="Refinancing"
            options={[
              ['never', 'Never'],
              ['when_worth_it', 'When an offer saves enough'],
            ]}
            fallback={{ source: 'default', text: 'Never' }}
          />
          <TextField {...field('refinanceMinSavingsCents')} label="Only if it saves at least ($)" kind="money" fallback={fallback('default', 'money', d.refinanceMinSavingsCents)} />
          <TextField {...field('preBorrowingMonths')} label="Lower card balances before a loan (months)" kind="int" range={{ min: 0, max: 36 }} fallback={fallback('default', 'int', d.preBorrowingMonths)} />
        </Subgroup>
      </Group>
    </section>
  );
}

export const IncomeSection = memo(IncomeSectionImpl, (a, b) => a.view === b.view && a.update === b.update && a.form.incomeAssignments === b.form.incomeAssignments && a.form.earners === b.form.earners);
export const SpendingSection = memo(SpendingSectionImpl, (a, b) => a.view === b.view && a.update === b.update && a.form.spending === b.form.spending);
export const DebtsSection = memo(DebtsSectionImpl, (a, b) => a.view === b.view && a.update === b.update && a.form.debts === b.form.debts);
export const AssetsSection = memo(AssetsSectionImpl, (a, b) => a.view === b.view && a.update === b.update && a.form.assets === b.form.assets);
export const TaxesSection = memo(TaxesSectionImpl, (a, b) => a.view === b.view && a.update === b.update && a.form.taxes === b.form.taxes);
export const CreditSection = memo(CreditSectionImpl, (a, b) => a.view === b.view && a.update === b.update && a.form.credit === b.form.credit);
export const SettingsSection = memo(SettingsSectionImpl, (a, b) => a.view === b.view && a.update === b.update && a.form.simulation === b.form.simulation);
export const StrategiesSection = memo(StrategiesSectionImpl, (a, b) => a.view === b.view && a.update === b.update && a.form.strategies === b.form.strategies);
