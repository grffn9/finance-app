import { type PointerEvent, useState } from 'react';
import { DASH } from '../format';
import type { MetricDef, RunView, SimulationResults, Stat, StrategyResult } from './types';

/**
 * The results of the latest simulation run: a scorecard (median and 10th–90th percentile range of
 * every metric, best value marked) and two charts over time. Money is in today's dollars.
 */
export function SimulationResultsPanel({ run, error }: { run: RunView | null; error: string | null }) {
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
      ) : run!.results ? (
        <Done results={run!.results} />
      ) : (
        <p className="muted">This run was submitted before the simulation engine was built. Simulate again to see results.</p>
      )}
    </section>
  );
}

function Done({ results }: { results: SimulationResults }) {
  const { strategies, months } = results;
  const span = `${monthName(months[0]!)} – ${monthName(months.at(-1)!)}`;
  return (
    <>
      <p className="muted sim-results-meta">
        {results.deterministic ? 'One deterministic run' : `${results.runs.toLocaleString('en-US')} runs (seed ${results.seed})`} · {span} · money in
        today’s dollars
      </p>
      <Scorecard results={results} />
      <Legend strategies={strategies} />
      <div className="chart-grid">
        <LineChart
          title="Total debt over time"
          subtitle="Median across runs"
          months={months}
          series={strategies.map((s) => ({ id: s.id, label: s.label, values: s.series.totalDebt.p50 }))}
          format={money}
        />
        <LineChart
          title="Median net worth"
          subtitle="Everything owned less everything owed"
          months={months}
          series={strategies.map((s) => ({ id: s.id, label: s.label, values: s.series.netWorth.p50 }))}
          format={money}
        />
        {strategies.some((s) => s.series.creditScore?.p50.some((v) => v !== null)) && (
          <LineChart
            title="Median credit score"
            subtitle="Estimated from rules of thumb, with planned loans marked"
            months={months}
            series={strategies.map((s) => ({ id: s.id, label: s.label, values: s.series.creditScore?.p50 ?? [] }))}
            format={(v) => (v === null ? DASH : String(Math.round(v)))}
            fromZero={false}
            references={SCORE_BANDS.filter((b) => b.min > 0).map((b) => ({ value: b.min, label: capitalize(b.name) }))}
            markers={(results.plannedLoans ?? []).map((p) => ({ index: months.indexOf(p.month), label: p.label })).filter((p) => p.index >= 0)}
          />
        )}
      </div>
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
                <MetricCell key={s.id} def={def} stat={s.metrics[def.id]} months={results.months} best={winners[def.id].includes(s.id)} />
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

function Cell({ value, range, best }: { value: string; range?: string | null; best: boolean }) {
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

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2028-08" → "Aug 2028". */
const monthName = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

/** Compact dollars from cents: $940, $12k, $1.84M. */
export function money(cents: number | null): string {
  if (cents === null) return DASH;
  const d = cents / 100;
  const sign = d < 0 ? '−' : '';
  const a = Math.abs(d);
  if (a >= 1_000_000) return `${sign}$${(a / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (a >= 10_000) return `${sign}$${Math.round(a / 1000)}k`;
  return `${sign}$${Math.round(a).toLocaleString('en-US')}`;
}

function formatMetric(def: MetricDef, v: number | null, months: string[]): string {
  if (v === null) return def.unit === 'month' ? 'Not by retirement' : DASH;
  switch (def.unit) {
    case 'cents':
      return money(v);
    case 'month':
      return months[v - 1] ? monthName(months[v - 1]!) : `month ${v}`;
    case 'months':
      return `${Number.isInteger(v) ? v : v.toFixed(1)} mo`;
    case 'percent':
      return `${Math.round(v * 10) / 10}%`;
    case 'count':
      return String(v);
    case 'score':
      return `${v} (${SCORE_BANDS.find((b) => v >= b.min)!.name})`;
  }
}

/** The engine's score bands, best first (src/simulation/credit.ts CREDIT_RULES.bands). */
const SCORE_BANDS = [
  { name: 'excellent', min: 740 },
  { name: 'good', min: 670 },
  { name: 'fair', min: 580 },
  { name: 'poor', min: 0 },
];

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ─── Charts ───────────────────────────────────────────────────────────────────

/** Strategies keep their color in every chart: slot n for the nth strategy, never re-assigned. */
const seriesColor = (i: number) => (i < 8 ? `var(--series-${i + 1})` : 'var(--muted)');

function Legend({ strategies }: { strategies: StrategyResult[] }) {
  return (
    <ul className="chart-legend" aria-label="Strategies">
      {strategies.map((s, i) => (
        <li key={s.id}>
          <span className="line-key" style={{ background: seriesColor(i) }} aria-hidden="true" />
          {s.label}
        </li>
      ))}
    </ul>
  );
}

interface LineSeries {
  id: string;
  label: string;
  values: Array<number | null>;
}

const W = 640;
const H = 240;
const PAD = { left: 56, right: 12, top: 12, bottom: 26 };

/** 1, 2, 2.5 or 5 × a power of ten: a round gridline step for roughly `ticks` gaps. */
function niceStep(span: number, ticks: number) {
  const raw = span / ticks || 1;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 2.5, 5, 10].find((m) => m * pow >= raw) ?? 10) * pow;
}

/**
 * One line per strategy over the simulated months, with a crosshair that reads every line at once.
 * `references` are labelled horizontal lines (drawn when inside the y range); `markers` label months.
 */
function LineChart({
  title,
  subtitle,
  months,
  series,
  format,
  fromZero = true,
  references = [],
  markers = [],
}: {
  title: string;
  subtitle: string;
  months: string[];
  series: LineSeries[];
  format: (v: number | null) => string;
  /** Keep 0 on the y axis (money); off for values far from zero, like credit scores. */
  fromZero?: boolean;
  references?: Array<{ value: number; label: string }>;
  markers?: Array<{ index: number; label: string }>;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const all = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const [dataLo, dataHi] = fromZero ? [Math.min(...all, 0), Math.max(...all, 0)] : [Math.min(...all), Math.max(...all)];
  // Away from zero, show at least 60 units so a flat line doesn't fill the chart.
  const step = niceStep(Math.max(dataHi - dataLo, fromZero ? 0 : 60), 4);
  const lo = Math.floor(dataLo / step) * step;
  const hi = Math.max(Math.ceil(dataHi / step) * step, lo + step);
  const n = months.length;
  const x = (i: number) => PAD.left + (n > 1 ? (i / (n - 1)) * (W - PAD.left - PAD.right) : 0);
  const y = (v: number) => PAD.top + ((hi - v) / (hi - lo)) * (H - PAD.top - PAD.bottom);
  const ticks = Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, k) => lo + k * step);
  // A year label every January, thinned to at most about eight.
  const januaries = months.flatMap((m, i) => (m.endsWith('-01') ? [i] : []));
  const every = Math.max(1, Math.ceil(januaries.length / 8));

  const path = (values: Array<number | null>) =>
    values.reduce((d, v, i) => (v === null ? d : `${d}${d && values[i - 1] !== null ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`), '');

  const onMove = (e: PointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * W;
    setHover(Math.max(0, Math.min(n - 1, Math.round(((px - PAD.left) / (W - PAD.left - PAD.right)) * (n - 1)))));
  };

  return (
    <figure className="chart">
      <figcaption>
        <strong>{title}</strong>
        <span className="muted">{subtitle}</span>
      </figcaption>
      <div className="chart-frame">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title}>
          <title>{title}</title>
          {ticks.map((t) => (
            <g key={t}>
              <line className={t === 0 ? 'chart-zero' : 'chart-gridline'} x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} />
              <text className="chart-axis" x={PAD.left - 6} y={y(t)} textAnchor="end" dominantBaseline="middle">
                {format(t)}
              </text>
            </g>
          ))}
          {januaries
            .filter((_, k) => k % every === 0)
            .map((i) => (
              <text key={i} className="chart-axis" x={x(i)} y={H - 6} textAnchor="middle">
                {months[i]!.slice(0, 4)}
              </text>
            ))}
          {references
            .filter((r) => r.value > lo && r.value < hi)
            .map((r) => (
              <g key={r.label}>
                <line className="chart-reference" x1={PAD.left} x2={W - PAD.right} y1={y(r.value)} y2={y(r.value)} />
                <text className="chart-axis" x={W - PAD.right - 4} y={y(r.value) - 4} textAnchor="end">
                  {r.label}
                </text>
              </g>
            ))}
          {markers.map((mk) => (
            <g key={`${mk.index}-${mk.label}`}>
              <line className="chart-reference" x1={x(mk.index)} x2={x(mk.index)} y1={PAD.top} y2={H - PAD.bottom} />
              <text className="chart-axis" x={x(mk.index) + 4} y={PAD.top + 10}>
                {mk.label}
              </text>
            </g>
          ))}
          {series.map((s, i) => (
            <path key={s.id} data-series={s.id} d={path(s.values)} fill="none" stroke={seriesColor(i)} strokeWidth={2} strokeLinejoin="round" />
          ))}
          {hover !== null && <line className="chart-crosshair" x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={H - PAD.bottom} />}
          <rect
            x={PAD.left}
            y={0}
            width={W - PAD.left - PAD.right}
            height={H}
            fill="transparent"
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
          />
        </svg>
        {hover !== null && (
          <div className="chart-tip" style={{ left: `${(x(hover) / W) * 100}%` }} data-flip={x(hover) > W / 2 ? '' : undefined}>
            <div className="chart-tip-month">{monthName(months[hover]!)}</div>
            {series.map((s, i) => (
              <div key={s.id} className="chart-tip-row">
                <span className="line-key" style={{ background: seriesColor(i) }} aria-hidden="true" />
                <strong>{format(s.values[hover] ?? null)}</strong>
                <span>{s.label}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      {/* The tooltip needs a pointer; the same numbers, for keyboards and screen readers. */}
      <details className="chart-data">
        <summary>Show the numbers</summary>
        <div className="table-scroll">
          <table>
            <caption>{title}, month by month</caption>
            <thead>
              <tr>
                <th scope="col">Month</th>
                {series.map((s) => (
                  <th key={s.id} scope="col">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {months.map((m, i) => (
                <tr key={m}>
                  <th scope="row">{monthName(m)}</th>
                  {series.map((s) => (
                    <td key={s.id}>{format(s.values[i] ?? null)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

