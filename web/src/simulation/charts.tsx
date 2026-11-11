import { type PointerEvent, type ReactNode, useState } from 'react';
import { monthName } from './display';

/**
 * The results' charts, drawn as plain SVG: lines over the simulated months (optionally as steps,
 * with one strategy's percentile range shaded) and scatter plots of one point per strategy. Every
 * chart has a pointer tooltip and the same numbers as a table, for keyboards and screen readers.
 */

/** Strategies keep their color in every chart: slot n for the nth strategy, never re-assigned. */
export const seriesColor = (i: number) => (i < 8 ? `var(--series-${i + 1})` : 'var(--muted)');

export function Legend({ strategies }: { strategies: Array<{ id: string; label: string }> }) {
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

export interface LineSeries {
  id: string;
  label: string;
  values: Array<number | null>;
}

/** One strategy's 10th–90th percentile range, shaded behind the lines. */
export interface BandSeries {
  id: string;
  label: string;
  /** Its color slot: the strategy's index. */
  index: number;
  p10: Array<number | null>;
  p90: Array<number | null>;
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

/** A rounded axis covering `values`: its low and high ends, the gridline step and the ticks. */
function axis(values: number[], { fromZero, minSpan = 0, integer = false }: { fromZero: boolean; minSpan?: number; integer?: boolean }) {
  const all = values.length ? values : [0];
  const [dataLo, dataHi] = fromZero ? [Math.min(...all, 0), Math.max(...all, 0)] : [Math.min(...all), Math.max(...all)];
  let step = niceStep(Math.max(dataHi - dataLo, minSpan), 4);
  if (integer) step = Math.max(1, Math.round(step));
  // Away from zero, leave a step of air on each side so points don't sit on the edge.
  const lo = Math.floor(dataLo / step) * step - (fromZero ? 0 : step);
  const hi = Math.max(Math.ceil(dataHi / step) * step + (fromZero ? 0 : step), lo + step);
  const ticks = Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, k) => lo + k * step);
  return { lo, hi, ticks };
}

const finite = (values: Array<number | null>) => values.filter((v): v is number => v !== null);

/**
 * One line per strategy over the simulated months, with a crosshair that reads every line at once.
 * `references` are labelled horizontal lines (a `danger` one is always in range, drawn in the
 * warning color); `markers` label months; `step` draws each change as a step; `band` shades one
 * strategy's 10th–90th percentile range.
 */
export function LineChart({
  title,
  subtitle,
  months,
  series,
  format,
  fromZero = true,
  references = [],
  markers = [],
  step = false,
  band,
  controls,
}: {
  title: string;
  subtitle: string;
  months: string[];
  series: LineSeries[];
  format: (v: number | null) => string;
  /** Keep 0 on the y axis (money); off for values far from zero, like credit scores. */
  fromZero?: boolean;
  references?: Array<{ value: number; label: string; danger?: boolean }>;
  markers?: Array<{ index: number; label: string }>;
  step?: boolean;
  band?: BandSeries;
  /** Shown under the title, such as a menu that picks what the chart shows. */
  controls?: ReactNode;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const values = [
    ...series.flatMap((s) => finite(s.values)),
    ...(band ? [...finite(band.p10), ...finite(band.p90)] : []),
    ...references.filter((r) => r.danger).map((r) => r.value),
  ];
  // Away from zero, show at least 60 units so a flat line doesn't fill the chart.
  const { lo, hi, ticks } = axis(values, { fromZero, minSpan: fromZero ? 0 : 60 });
  const n = months.length;
  const x = (i: number) => PAD.left + (n > 1 ? (i / (n - 1)) * (W - PAD.left - PAD.right) : 0);
  const y = (v: number) => PAD.top + ((hi - v) / (hi - lo)) * (H - PAD.top - PAD.bottom);
  // A year label every January, thinned to at most about eight.
  const januaries = months.flatMap((m, i) => (m.endsWith('-01') ? [i] : []));
  const every = Math.max(1, Math.ceil(januaries.length / 8));
  const pt = (i: number, v: number) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`;

  const path = (vals: Array<number | null>) =>
    vals.reduce<string>((d, v, i) => {
      if (v === null) return d;
      const fresh = !d || vals[i - 1] === null;
      if (fresh) return `${d}M${pt(i, v)}`;
      return step ? `${d}H${x(i).toFixed(1)}V${y(v).toFixed(1)}` : `${d}L${pt(i, v)}`;
    }, '');

  /** The shaded range: along the 90th percentile, then back along the 10th, for each unbroken run of months. */
  const area = (top: Array<number | null>, bottom: Array<number | null>) => {
    let d = '';
    let run: number[] = [];
    const close = () => {
      if (run.length) d += `M${run.map((i) => pt(i, top[i]!)).join('L')}L${[...run].reverse().map((i) => pt(i, bottom[i]!)).join('L')}Z`;
      run = [];
    };
    top.forEach((v, i) => (v === null || bottom[i] === null ? close() : run.push(i)));
    close();
    return d;
  };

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
        {controls}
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
          {band && <path data-band={band.id} d={area(band.p90, band.p10)} fill={seriesColor(band.index)} fillOpacity={0.12} stroke="none" />}
          {references
            .filter((r) => r.danger || (r.value > lo && r.value < hi))
            .map((r) => (
              <g key={r.label}>
                <line className={r.danger ? 'chart-danger' : 'chart-reference'} x1={PAD.left} x2={W - PAD.right} y1={y(r.value)} y2={y(r.value)} />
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
            <path key={s.id} data-series={s.id} d={path(s.values)} fill="none" stroke={seriesColor(i)} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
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
            {band && (
              <div className="chart-tip-row">
                <span className="line-key" aria-hidden="true" />
                <strong>
                  {format(band.p10[hover] ?? null)} – {format(band.p90[hover] ?? null)}
                </strong>
                <span>{band.label}, 10th–90th percentile</span>
              </div>
            )}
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
                {band && (
                  <>
                    <th scope="col">{band.label}: 10th percentile</th>
                    <th scope="col">{band.label}: 90th percentile</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {months.map((m, i) => (
                <tr key={m}>
                  <th scope="row">{monthName(m)}</th>
                  {series.map((s) => (
                    <td key={s.id}>{format(s.values[i] ?? null)}</td>
                  ))}
                  {band && (
                    <>
                      <td>{format(band.p10[i] ?? null)}</td>
                      <td>{format(band.p90[i] ?? null)}</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

export interface ScatterPoint {
  id: string;
  label: string;
  /** Its color slot: the strategy's index. */
  index: number;
  x: number | null;
  y: number | null;
}

interface ScatterAxis {
  label: string;
  format: (v: number | null) => string;
  /** Keep 0 on the axis. */
  fromZero: boolean;
  /** Whole-number gridlines (month numbers). */
  integer?: boolean;
}

/**
 * One point per strategy, to show a trade-off between two metrics. Points missing either value
 * (something that never happened) are listed under the chart after `missingLabel`.
 */
export function ScatterChart({
  title,
  subtitle,
  x: xAxis,
  y: yAxis,
  points,
  missingLabel,
}: {
  title: string;
  subtitle: string;
  x: ScatterAxis;
  y: ScatterAxis;
  points: ScatterPoint[];
  missingLabel: string;
}) {
  const [hover, setHover] = useState<string | null>(null);
  const plotted = points.filter((p): p is ScatterPoint & { x: number; y: number } => p.x !== null && p.y !== null);
  const missing = points.filter((p) => p.x === null || p.y === null);
  const xs = axis(
    plotted.map((p) => p.x),
    { fromZero: xAxis.fromZero, integer: xAxis.integer },
  );
  const ys = axis(
    plotted.map((p) => p.y),
    { fromZero: yAxis.fromZero, integer: yAxis.integer },
  );
  const bottom = H - PAD.bottom - 14;
  // Inset from the y labels, so the first x label doesn't run into the lowest y label.
  const left = PAD.left + 24;
  const right = W - PAD.right - 24;
  const x = (v: number) => left + ((v - xs.lo) / (xs.hi - xs.lo)) * (right - left);
  const y = (v: number) => PAD.top + ((ys.hi - v) / (ys.hi - ys.lo)) * (bottom - PAD.top);
  const shown = plotted.find((p) => p.id === hover);

  return (
    <figure className="chart">
      <figcaption>
        <strong>{title}</strong>
        <span className="muted">{subtitle}</span>
      </figcaption>
      <div className="chart-frame">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title}>
          <title>{title}</title>
          {ys.ticks.map((t) => (
            <g key={`y${t}`}>
              <line className={t === 0 ? 'chart-zero' : 'chart-gridline'} x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} />
              <text className="chart-axis" x={PAD.left - 6} y={y(t)} textAnchor="end" dominantBaseline="middle">
                {yAxis.format(t)}
              </text>
            </g>
          ))}
          {xs.ticks.map((t) => (
            <text key={`x${t}`} className="chart-axis" x={x(t)} y={bottom + 16} textAnchor="middle">
              {xAxis.format(t)}
            </text>
          ))}
          <text className="chart-axis" x={(PAD.left + W - PAD.right) / 2} y={H - 4} textAnchor="middle">
            {xAxis.label} →
          </text>
          {plotted.map((p) => (
            <g key={p.id}>
              <circle data-point={p.id} cx={x(p.x)} cy={y(p.y)} r={5} fill={seriesColor(p.index)} stroke="var(--card)" strokeWidth={2} />
              {/* A hit target larger than the dot. */}
              <circle
                cx={x(p.x)}
                cy={y(p.y)}
                r={14}
                fill="transparent"
                onPointerEnter={() => setHover(p.id)}
                onPointerLeave={() => setHover((h) => (h === p.id ? null : h))}
              />
            </g>
          ))}
        </svg>
        {shown && (
          <div
            className="chart-tip"
            style={{ left: `${(x(shown.x) / W) * 100}%`, top: `${(y(shown.y) / H) * 100}%` }}
            data-flip={x(shown.x) > W / 2 ? '' : undefined}
          >
            <div className="chart-tip-row">
              <span className="line-key" style={{ background: seriesColor(shown.index) }} aria-hidden="true" />
              <strong>{shown.label}</strong>
            </div>
            <div className="chart-tip-row">
              <span>{xAxis.label}:</span> <strong>{xAxis.format(shown.x)}</strong>
            </div>
            <div className="chart-tip-row">
              <span>{yAxis.label}:</span> <strong>{yAxis.format(shown.y)}</strong>
            </div>
          </div>
        )}
      </div>
      {missing.length > 0 && (
        <p className="muted chart-note">
          {missingLabel}: {missing.map((p) => p.label).join(', ')}
        </p>
      )}
      <details className="chart-data">
        <summary>Show the numbers</summary>
        <div className="table-scroll">
          <table>
            <caption>{title}</caption>
            <thead>
              <tr>
                <th scope="col">Strategy</th>
                <th scope="col">{xAxis.label}</th>
                <th scope="col">{yAxis.label}</th>
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.id}>
                  <th scope="row">{p.label}</th>
                  <td>{xAxis.format(p.x)}</td>
                  <td>{yAxis.format(p.y)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
