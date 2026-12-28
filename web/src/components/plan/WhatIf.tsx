import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { isUsd } from '../../../../src/domain/currency';
import { type Api, UnauthorizedError } from '../../api';
import { formatCents } from '../../format';
import type { Debt, HouseholdPlanView, WhatIfInput, WhatIfOutcome, WhatIfResult } from '../../types';
import { parseDollarsInput } from '../profileForm';
import { MoneyField, PlanSection } from './parts';
import { dayText, monthText, wholeDollars } from './text';
import { errorText } from './usePlan';

const monthsBetween = (from: string, to: string) =>
  (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));

/** Tries a change against the plan and shows before and after. Nothing here is saved. */
export function WhatIf({ api, plan, onUnauthorized }: { api: Api; plan: HouseholdPlanView; onUnauthorized: () => void }) {
  const ids = useId();
  const [debts, setDebts] = useState<Debt[] | null>(null);
  const [debtsError, setDebtsError] = useState<string | null>(null);
  /** Debts to get rid of, each with the cash cost as typed. */
  const [removed, setRemoved] = useState<Record<string, string>>({});
  const [ended, setEnded] = useState<string[]>([]);
  const [cut, setCut] = useState('');
  const [extra, setExtra] = useState('');
  const [lump, setLump] = useState('');
  const [result, setResult] = useState<WhatIfResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Bumped by every edit and request, so an answer to older inputs is dropped. */
  const latest = useRef(0);

  const owedCents = plan.debt.totalOwedCents;
  const memberCount = plan.members.length;
  // The plan names only its target debt, so the list comes from the household's debts. What is left out here is
  // what the plan leaves out too: unshared, cosigned or paid-off debts, and those of people outside the plan.
  useEffect(() => {
    let current = true;
    api.getHouseholdDebts().then(
      (all) => {
        if (!current) return;
        setDebts(all.debts);
        setDebtsError(null);
      },
      (err: unknown) => {
        if (!current) return;
        if (err instanceof UnauthorizedError) onUnauthorized();
        else setDebtsError(errorText(err));
      },
    );
    return () => { current = false; };
  }, [api, owedCents, memberCount, onUnauthorized]);
  useEffect(() => () => { latest.current++; }, []);

  const members = new Set(plan.members.filter((m) => m.status === 'active').map((m) => m.userId));
  const choices = (debts ?? []).filter(
    (d) => members.has(d.userId) && (d.isShared || d.connectionShared) && d.responsibility === null && isUsd(d) && (d.balanceOwedCents ?? 0) > 0,
  );
  const incomes = plan.incomes.filter((i) => i.nextPayday !== null);

  /** Any edit clears the last answer, which was for other inputs. */
  const edit = <T,>(set: (next: T) => void) => (next: T) => {
    latest.current++;
    setBusy(false);
    setResult(null);
    setError(null);
    set(next);
  };
  const editRemoved = edit(setRemoved);
  const editEnded = edit(setEnded);

  function toggleDebt(id: string, on: boolean) {
    const next = { ...removed };
    if (on) next[id] = '';
    else delete next[id];
    editRemoved(next);
  }

  function readInput(): string | WhatIfInput {
    const input: WhatIfInput = {};
    const removeDebts = [];
    for (const d of choices) {
      const text = removed[d.accountId];
      if (text === undefined) continue;
      const cost = parseDollarsInput(text);
      if (cost.error) return `${d.name}: ${cost.error}`;
      removeDebts.push({ accountId: d.accountId, cashCostCents: cost.value ?? 0 });
    }
    if (removeDebts.length > 0) input.removeDebts = removeDebts;
    const endIncomeIds = incomes.filter((i) => ended.includes(i.id)).map((i) => i.id);
    if (endIncomeIds.length > 0) input.endIncomeIds = endIncomeIds;
    for (const [key, text] of [['cutSpendingMonthlyCents', cut], ['extraDebtMonthlyCents', extra], ['lumpSumCents', lump]] as const) {
      const amount = parseDollarsInput(text);
      if (amount.error) return amount.error;
      if (amount.value) input[key] = amount.value;
    }
    return Object.keys(input).length === 0 ? 'Choose or enter at least one change.' : input;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const ticket = ++latest.current;
    const input = readInput();
    setResult(null);
    if (typeof input === 'string') return setError(input);
    setError(null);
    setBusy(true);
    try {
      const next = await api.runWhatIf(input);
      if (ticket === latest.current) setResult(next);
    } catch (err) {
      if (ticket !== latest.current) return;
      if (err instanceof UnauthorizedError) onUnauthorized();
      else setError(errorText(err));
    } finally {
      if (ticket === latest.current) setBusy(false);
    }
  }

  return (
    <PlanSection title="What if" note="Try a change and see what it does. Nothing here is saved.">
      <form className="card plan-what-if" onSubmit={(e) => void submit(e)} noValidate>
        {debtsError && <p className="notice notice-warn">The list of debts didn't load. {debtsError}</p>}
        {choices.length > 0 && (
          <fieldset>
            <legend>Get rid of a debt</legend>
            <p className="muted small">For example, a car sold for less than its loan. The cost is the cash you would add.</p>
            {choices.map((d) => (
              <div key={d.accountId}>
                <label className="plan-choice">
                  <input
                    type="checkbox" aria-label={`Get rid of ${d.name}`} checked={removed[d.accountId] !== undefined}
                    onChange={(e) => toggleDebt(d.accountId, e.target.checked)}
                  />
                  <span className="plan-row-main">{d.name}</span>
                  <span className="plan-amount">{formatCents(d.balanceOwedCents)}</span>
                </label>
                {removed[d.accountId] !== undefined && (
                  <div className="plan-choice-detail">
                    <MoneyField
                      label={`Cash it would cost to get rid of ${d.name} ($)`} value={removed[d.accountId]!}
                      onChange={(text) => editRemoved({ ...removed, [d.accountId]: text })}
                    />
                  </div>
                )}
              </div>
            ))}
          </fieldset>
        )}
        {incomes.length > 0 && (
          <fieldset>
            <legend>An income ends</legend>
            {incomes.map((i) => (
              <label className="plan-choice" key={i.id}>
                <input
                  type="checkbox" aria-label={`${i.label} ends`} checked={ended.includes(i.id)}
                  onChange={(e) => editEnded(e.target.checked ? [...ended, i.id] : ended.filter((id) => id !== i.id))}
                />
                <span className="plan-row-main">{i.label}{i.endsOn && <span className="muted small">Set to end {dayText(i.endsOn)}</span>}</span>
                <span className="plan-amount">{formatCents(i.monthlyCents)} a month</span>
              </label>
            ))}
          </fieldset>
        )}
        <fieldset>
          <legend>Move some money</legend>
          <div className="terms-grid">
            <MoneyField label="Spend less each month ($)" value={cut} onChange={edit(setCut)} />
            <MoneyField
              label="More toward debt each month ($)" value={extra} onChange={edit(setExtra)}
              hint={plan.extraDebtMonthlyCents > 0 ? `On top of the ${formatCents(plan.extraDebtMonthlyCents)} extra in the plan.` : undefined}
            />
            <MoneyField label="One payment toward debt now ($)" value={lump} onChange={edit(setLump)} />
          </div>
        </fieldset>
        {error && <p className="notice notice-bad" role="alert">{error}</p>}
        <button type="submit" className="primary" disabled={busy}>{busy ? 'Working it out…' : 'See the difference'}</button>
        {result && <Outcome result={result} labelledBy={`${ids}-result`} />}
      </form>
    </PlanSection>
  );
}

function sentence({ before, after }: WhatIfResult): string {
  const parts: string[] = [];
  const left = after.monthlyLeftCents - before.monthlyLeftCents;
  if (left !== 0) parts.push(`${wholeDollars(Math.abs(left))} ${left > 0 ? 'more' : 'less'} left each month`);
  if (before.debtFreeMonth && after.debtFreeMonth) {
    const sooner = monthsBetween(after.debtFreeMonth, before.debtFreeMonth);
    if (sooner !== 0) parts.push(`debt-free ${Math.abs(sooner)} month${Math.abs(sooner) === 1 ? '' : 's'} ${sooner > 0 ? 'sooner' : 'later'}`);
  } else if (after.debtFreeMonth) {
    parts.push(`a debt-free date of ${monthText(after.debtFreeMonth)}`);
  }
  return parts.length > 0 ? `That means ${parts.join(', and ')}.` : 'That changes little from month to month.';
}

function Outcome({ result, labelledBy }: { result: WhatIfResult; labelledBy: string }) {
  const free = (o: WhatIfOutcome) => (o.totalOwedCents === 0 ? 'Now' : o.debtFreeMonth ? monthText(o.debtFreeMonth) : 'No date yet');
  const rows: Array<[string, (o: WhatIfOutcome) => string]> = [
    ['Left each month', (o) => wholeDollars(o.monthlyLeftCents)],
    ['Total owed', (o) => wholeDollars(o.totalOwedCents)],
    ['Debt-free', free],
    ['Interest until then', (o) => (o.totalInterestCents === null ? 'Not known' : wholeDollars(o.totalInterestCents))],
  ];
  return (
    <div role="status" className="plan-outcome">
      <p id={labelledBy}><strong>{sentence(result)}</strong></p>
      {result.cashNeededCents > 0 && <p>It takes {formatCents(result.cashNeededCents)} in cash.</p>}
      <table aria-labelledby={labelledBy}>
        <thead><tr><td /><th scope="col" className="num">Before</th><th scope="col" className="num">After</th></tr></thead>
        <tbody>
          {rows.map(([label, show]) => (
            <tr key={label}><th scope="row">{label}</th><td className="num">{show(result.before)}</td><td className="num">{show(result.after)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
