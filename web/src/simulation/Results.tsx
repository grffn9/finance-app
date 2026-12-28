import { useState } from 'react';
import type { Api } from '../api';
import { DASH } from '../format';
import { LineChart, Legend, ScatterChart } from './charts';
import { capitalize, formatMetric, money, monthName, monthsText, SCORE_BANDS } from './display';
import { MonthByMonth } from './MonthByMonth';
import { Sensitivity } from './Sensitivity';
import type { MetricDef, MetricId, RunView, SimulationResults, Stat } from './types';

/**
 * The results of the latest simulation run (spec section 4): a scorecard (median and 10th–90th
 * percentile range of every metric, best value marked), charts over time, and trade-off plots.
 * Money is in today's dollars.
 */
export function SimulationResultsPanel({
  run,
  error,
  api,
  onError,
}: {
  run: RunView | null;
  error: string | null;
  api: Api;
  onError: (err: unknown) => void;
}) {
  if (!run && !error) return null;
  return (
    <section className="section sim-results" aria-labelledby="sim-results">
      <h2 id="sim-results">Results</h2>
      {error ? (
        <p role="alert" className="notice notice-bad">
          {error}
        </p>
      ) : run!.status === 'running' ? (
        <p aria-live="polite" className="muted">
          Running the simulation… This can take a minute for a long horizon.
        </p>
      ) : run!.status === 'failed' ? (
        <p role="alert" className="notice notice-bad">
          The simulation failed: {run!.error}
        </p>
      ) : run!.status === 'hidden' ? (
        <p className="muted">{run!.error}</p>
      ) : run!.results ? (
        <Done results={run!.results} runId={run!.runId} api={api} onError={onError} />
      ) : (
        <p className="muted">This run was submitted before the simulation engine was built. Simulate again to see results.</p>
      )}
    </section>
  );
}

function Done({ results, runId, api, onError }: { results: SimulationResults; runId: string; api: Api; onError: (err: unknown) => void }) {
  const { strategies, months } = results;
  const span = `${monthName(months[0]!)} – ${monthName(months.at(-1)!)}`;
  const lines = (pick: (s: SimulationResults['strategies'][number]) => Array<number | null>) =>
    strategies.map((s) => ({ id: s.id, label: s.label, values: pick(s) }));
  return (
    <>
      <p className="muted sim-results-meta">
        {results.deterministic ? 'One deterministic run' : `${results.runs.toLocaleString('en-US')} runs (seed ${results.seed})`} · {span} · money in
        today’s dollars
      </p>
      <Scorecard results={results} />
      <Legend strategies={strategies} />
      <div className="chart-grid">
        <LineChart title="Total debt over time" subtitle="Median across runs" months={months} series={lines((s) => s.series.totalDebt.p50)} format={money} />
        <NetWorthChart results={results} />
        <LineChart
          title="Cash buffer"
          subtitle="Median months of essential spending held in cash; under 1 month is the danger zone"
          months={months}
          series={lines((s) => s.series.bufferMonths.p50)}
          format={monthsText}
          references={[{ value: 1, label: '1 month', danger: true }]}
        />
        <LineChart
          title="Required payments"
          subtitle="Median minimums, escrow and PMI each month"
          months={months}
          series={lines((s) => s.series.obligations.p50)}
          format={money}
          step
        />
        {strategies.some((s) => s.series.creditScore?.p50.some((v) => v !== null)) && (
          <LineChart
            title="Median credit score"
            subtitle="Estimated from rules of thumb, with planned loans marked"
            months={months}
            series={lines((s) => s.series.creditScore?.p50 ?? [])}
            format={(v) => (v === null ? DASH : String(Math.round(v)))}
            fromZero={false}
            references={SCORE_BANDS.filter((b) => b.min > 0).map((b) => ({ value: b.min, label: capitalize(b.name) }))}
            markers={(results.plannedLoans ?? []).map((p) => ({ index: months.indexOf(p.month), label: p.label })).filter((p) => p.index >= 0)}
          />
        )}
      </div>
      <TradeOffs results={results} />
      {results.sensitivity && <Sensitivity results={results} sensitivity={results.sensitivity} />}
      <MonthByMonth api={api} runId={runId} results={results} onError={onError} />
      {results.notes.length > 0 && (
        <div className="sim-results-notes">
          <h3>What this version leaves out</h3>
          <ul>
            {results.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

// ─── Scorecard ────────────────────────────────────────────────────────────────

function Scorecard({ results }: { results: SimulationResults }) {
  const { strategies, metrics, winners } = results;
  return (
    <div className="table-scroll">
      <table className="scorecard">
        <caption>Scorecard: the median, with the 10th–90th percentile range under it</caption>
        <thead>
          <tr>
            <th scope="col" />
            {strategies.map((s) => (
              <th key={s.id} scope="col" title={s.description}>
                {s.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="scorecard-overall">
            <th scope="row">Overall score (0–100, from your goal weights)</th>
            {strategies.map((s) => (
              <Cell key={s.id} best={winners.overall.includes(s.id)} value={String(s.overallScore)} />
            ))}
          </tr>
          {metrics.map((def) => (
            <tr key={def.id}>
              <th scope="row">{def.label}</th>
              {strategies.map((s) => (
                <MetricCell key={s.id} def={def} stat={s.metrics[def.id] ?? null} months={results.months} best={winners[def.id]?.includes(s.id) ?? false} />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MetricCell({ def, stat, months, best }: { def: MetricDef; stat: Stat | null; months: string[]; best: boolean }) {
  // No stat at all: it never happened in any run (a debt never cleared), or doesn't apply.
  if (!stat) return <Cell best={false} value={formatMetric(def, null, months)} />;
  const show = (v: number | null) => formatMetric(def, v, months);
  // A score's band goes with the median only; the range is plain numbers.
  const showRange = def.unit === 'score' ? (v: number | null) => (v === null ? DASH : String(v)) : show;
  const range = !def.rate && stat.p10 !== stat.p90 ? `${showRange(stat.p10)} – ${showRange(stat.p90)}` : null;
  return <Cell best={best} value={show(stat.p50)} range={range} />;
}

export function Cell({ value, range, best }: { value: string; range?: string | null; best: boolean }) {
  return (
    <td className={best ? 'best' : undefined}>
      <span className="scorecard-value">
        {value}
        {best && (
          <>
            <span aria-hidden="true"> ★</span>
            <span className="sr-only"> (best)</span>
          </>
        )}
      </span>
      {range && <small title="10th to 90th percentile across runs">{range}</small>}
    </td>
  );
}

// ─── Charts ───────────────────────────────────────────────────────────────────

/** Median net worth for every strategy, with one strategy's 10th–90th percentile range shaded (the overall winner's, until another is picked). */
function NetWorthChart({ results }: { results: SimulationResults }) {
  const { strategies, months, winners } = results;
  const [picked, setPicked] = useState(winners.overall[0] ?? strategies[0]!.id);
  const index = Math.max(0, strategies.findIndex((s) => s.id === picked));
  const shaded = strategies[index]!;
  return (
    <LineChart
      title="Net worth over time"
      subtitle="Median, with one strategy’s 10th–90th percentile range shaded"
      months={months}
      series={strategies.map((s) => ({ id: s.id, label: s.label, values: s.series.netWorth.p50 }))}
      format={money}
      band={{ id: shaded.id, label: shaded.label, index, p10: shaded.series.netWorth.p10, p90: shaded.series.netWorth.p90 }}
      controls={
        <label className="chart-control">
          Shade the range for{' '}
          <select value={shaded.id} onChange={(e) => setPicked(e.target.value)}>
            {strategies.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      }
    />
  );
}

/** Spec chart 7: interest against safety, and retirement savings against getting debt-free, one point per strategy at its medians. */
function TradeOffs({ results }: { results: SimulationResults }) {
  const def = (id: MetricId) => results.metrics.find((m) => m.id === id);
  const plot = (xId: MetricId, yId: MetricId) => {
    const [x, y] = [def(xId), def(yId)];
    if (!x || !y) return null;
    const points = results.strategies.map((s, index) => ({
      id: s.id,
      label: s.label,
      index,
      x: s.metrics[xId]?.p50 ?? null,
      y: s.metrics[yId]?.p50 ?? null,
    }));
    const axis = (m: MetricDef) => ({
      label: m.label,
      format: (v: number | null) => formatMetric(m, v, results.months),
      fromZero: m.unit !== 'month',
      integer: m.unit === 'month',
    });
    return { x: axis(x), y: axis(y), points };
  };
  const risk = plot('missedPaymentRuns', 'interest');
  const payoff = plot('debtFreeMonth', 'retirement');
  if (!risk && !payoff) return null;
  return (
    <>
      <h3 className="sim-results-subhead">Trade-offs</h3>
      <div className="chart-grid">
        {risk && (
          <ScatterChart
            title="Interest vs. missed payments"
            subtitle="Each strategy at its medians; lower left is better"
            {...risk}
            missingLabel="No value"
          />
        )}
        {payoff && (
          <ScatterChart
            title="Retirement savings vs. debt-free month"
            subtitle="Each strategy at its medians; upper left is better"
            {...payoff}
            missingLabel="Not debt-free by retirement"
          />
        )}
      </div>
    </>
  );
}
