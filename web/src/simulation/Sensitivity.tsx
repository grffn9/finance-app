import { useId, useState } from 'react';
import { LineChart } from './charts';
import { formatChange, formatMetric, money } from './display';
import type { MetricDef, SensitivityGroup, SensitivityResults, SensitivityStrategy, SimulationResults } from './types';

/**
 * Sensitivity runs (spec section 4): the scorecard with one input changed at a time, each compared
 * with the base over the same runs; bonus dependency (no bonus against the target bonus); and total
 * debt over time for each bonus outcome.
 */

const GROUP_LABELS: Record<SensitivityGroup, string> = {
  bonus: 'Bonus',
  returns: 'Market returns',
  jobLoss: 'Job loss',
  borrowing: 'Planned borrowing',
};

type Variant = SensitivityResults['variants'][number];

export function Sensitivity({ results, sensitivity }: { results: SimulationResults; sensitivity: SensitivityResults }) {
  const selectId = useId();
  const { variants, runs } = sensitivity;
  const [picked, setPicked] = useState(variants[0]?.id ?? '');
  const variant = variants.find((v) => v.id === picked) ?? variants[0];
  const bonus0 = variants.find((v) => v.id === 'bonus0');
  const bonus1 = variants.find((v) => v.id === 'bonus1');
  const bonusCharts = variants.filter((v) => v.group === 'bonus' && v.strategies.some((s) => s.totalDebt));
  const groups = [...new Set(variants.map((v) => v.group))];
  const runsText = `${runs.toLocaleString('en-US')} run${runs === 1 ? '' : 's'}`;

  return (
    <section className="sim-sensitivity" aria-labelledby={`${selectId}-heading`}>
      <h3 id={`${selectId}-heading`} className="sim-results-subhead">
        Sensitivity
      </h3>
      <p className="muted">
        Each variant reruns the same {runsText} with one input changed. Changes are against those {runsText} with nothing changed.
      </p>
      {variant && (
        <>
          <div className="sim-variant-picker">
            <label htmlFor={selectId}>Variant</label>
            <select id={selectId} value={variant.id} onChange={(e) => setPicked(e.target.value)}>
              {groups.map((g) => (
                <optgroup key={g} label={GROUP_LABELS[g]}>
                  {variants
                    .filter((v) => v.group === g)
                    .map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </div>
          <VariantTable results={results} base={sensitivity.base} variant={variant} />
        </>
      )}
      {bonus0 && bonus1 && <BonusDependency results={results} without={bonus0} target={bonus1} />}
      {bonusCharts.length > 0 && (
        <div className="chart-grid chart-grid-small">
          {bonusCharts.map((v) => (
            <LineChart
              key={v.id}
              title={`Total debt: ${v.label}`}
              subtitle={`Median across ${runsText}`}
              months={results.months}
              series={results.strategies.map((s) => ({
                id: s.id,
                label: s.label,
                values: v.strategies.find((x) => x.id === s.id)?.totalDebt ?? [],
              }))}
              format={money}
            />
          ))}
        </div>
      )}
    </section>
  );
}

const stratOf = (rows: SensitivityStrategy[], id: string) => rows.find((r) => r.id === id);
const median = (row: SensitivityStrategy | undefined, def: MetricDef) => row?.metrics[def.id]?.p50 ?? null;
const signed = (d: number) => (d === 0 ? 'no change' : `${d > 0 ? '+' : '−'}${Math.round(Math.abs(d) * 10) / 10}`);

/** One variant's medians, each with its change from the base. */
function VariantTable({ results, base, variant }: { results: SimulationResults; base: SensitivityStrategy[]; variant: Variant }) {
  const { strategies, metrics, months } = results;
  return (
    <div className="table-scroll">
      <table className="scorecard">
        <caption>{variant.label}: the median, with its change from the unchanged inputs</caption>
        <thead>
          <tr>
            <th scope="col" />
            {strategies.map((s) => (
              <th key={s.id} scope="col">
                {s.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="scorecard-overall">
            <th scope="row">Overall score</th>
            {strategies.map((s) => {
              const v = stratOf(variant.strategies, s.id)?.overallScore ?? null;
              const b = stratOf(base, s.id)?.overallScore ?? null;
              return (
                <td key={s.id}>
                  <span className="scorecard-value">{v ?? '—'}</span>
                  {v !== null && b !== null && <small>{signed(v - b)}</small>}
                </td>
              );
            })}
          </tr>
          {metrics.map((def) => (
            <tr key={def.id}>
              <th scope="row">{def.label}</th>
              {strategies.map((s) => {
                const v = median(stratOf(variant.strategies, s.id), def);
                const b = median(stratOf(base, s.id), def);
                return (
                  <td key={s.id}>
                    <span className="scorecard-value">{formatMetric(def, v, months)}</span>
                    <small>{formatChange(def, b, v)}</small>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Spec "bonus dependency": every metric with no bonus at all next to the target bonus every year. */
function BonusDependency({ results, without, target }: { results: SimulationResults; without: Variant; target: Variant }) {
  const { strategies, metrics, months } = results;
  return (
    <div className="table-scroll">
      <table className="scorecard">
        <caption>Bonus dependency: each median with no bonus (0×) and with the target bonus every year (1×)</caption>
        <thead>
          <tr>
            <th scope="col" />
            {strategies.map((s) => (
              <th key={s.id} scope="col">
                {s.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="scorecard-overall">
            <th scope="row">Overall score</th>
            {strategies.map((s) => (
              <td key={s.id}>
                <span className="scorecard-value">0×: {stratOf(without.strategies, s.id)?.overallScore ?? '—'}</span>
                <small>1×: {stratOf(target.strategies, s.id)?.overallScore ?? '—'}</small>
              </td>
            ))}
          </tr>
          {metrics.map((def) => (
            <tr key={def.id}>
              <th scope="row">{def.label}</th>
              {strategies.map((s) => (
                <td key={s.id}>
                  <span className="scorecard-value">0×: {formatMetric(def, median(stratOf(without.strategies, s.id), def), months)}</span>
                  <small>1×: {formatMetric(def, median(stratOf(target.strategies, s.id), def), months)}</small>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
