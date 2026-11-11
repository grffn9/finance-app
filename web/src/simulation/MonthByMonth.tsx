import { useId, useState } from 'react';
import { type Api, UnauthorizedError } from '../api';
import { DASH } from '../format';
import { type Cell, type PathColumn, pathTable, toCsv } from './csv';
import { monthName } from './display';
import type { PathView, SimulationResults } from './types';

/**
 * Spec section 4's monthly time series: one strategy replayed month by month along the expected
 * path or one Monte Carlo run, as a table in today's dollars, with a CSV download.
 */
export function MonthByMonth({
  api,
  runId,
  results,
  onError,
}: {
  api: Api;
  runId: string;
  results: SimulationResults;
  onError: (err: unknown) => void;
}) {
  const id = useId();
  const [strategyId, setStrategyId] = useState(results.strategies[0]!.id);
  const [mode, setMode] = useState<'expected' | 'run'>('expected');
  const [runText, setRunText] = useState('1');
  const [path, setPath] = useState<PathView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const runNumber = Number(runText);
  const runValid = Number.isInteger(runNumber) && runNumber >= 1 && runNumber <= results.runs;
  const canShow = !loading && (mode === 'expected' || runValid);

  const show = async () => {
    setLoading(true);
    setError(null);
    try {
      setPath(await api.getSimulationPath(runId, strategyId, mode === 'run' ? runNumber : null));
    } catch (err) {
      if (err instanceof UnauthorizedError) onError(err);
      else setError(`Couldn’t load that path: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  const download = () => {
    if (!path) return;
    const { header, rows } = pathTable(path);
    const url = URL.createObjectURL(new Blob([toCsv(header, rows)], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${path.strategyId}-${path.run === null ? 'expected-path' : `run-${path.run}`}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="sim-month-by-month" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`} className="sim-results-subhead">
        Month by month
      </h3>
      <p className="muted">
        One strategy’s path, every month: each debt, pay, cash, savings, credit and what happened. It’s replayed with today’s version of the
        engine.
      </p>
      <div className="sim-path-controls">
        <label htmlFor={`${id}-strategy`}>Strategy</label>
        <select id={`${id}-strategy`} value={strategyId} onChange={(e) => setStrategyId(e.target.value)}>
          {results.strategies.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
        <fieldset>
          <legend className="sr-only">Path</legend>
          <label>
            <input type="radio" name={`${id}-mode`} checked={mode === 'expected'} onChange={() => setMode('expected')} /> Expected path
          </label>
          {!results.deterministic && (
            <label>
              <input type="radio" name={`${id}-mode`} checked={mode === 'run'} onChange={() => setMode('run')} /> Monte Carlo run
            </label>
          )}
        </fieldset>
        {mode === 'run' && (
          <>
            <label htmlFor={`${id}-run`}>Run number</label>
            <input
              id={`${id}-run`}
              inputMode="numeric"
              value={runText}
              onChange={(e) => setRunText(e.target.value)}
              aria-invalid={!runValid}
              aria-describedby={`${id}-run-hint`}
              size={6}
            />
            <span id={`${id}-run-hint`} className="muted">
              1 to {results.runs.toLocaleString('en-US')}
            </span>
          </>
        )}
        <button type="button" className="primary" onClick={show} disabled={!canShow}>
          Show
        </button>
        {path && (
          <button type="button" onClick={download}>
            Download CSV
          </button>
        )}
      </div>
      {loading && (
        <p aria-live="polite" className="muted">
          Replaying…
        </p>
      )}
      {error && (
        <p role="alert" className="notice notice-bad">
          {error}
        </p>
      )}
      {path && <PathTable path={path} />}
    </section>
  );
}

const whole = (v: number) => `${v < 0 ? '−' : ''}$${Math.round(Math.abs(v)).toLocaleString('en-US')}`;

function formatCell(column: PathColumn, v: Cell): string {
  if (v === null || v === '') return column.kind === 'text' ? '' : DASH;
  if (typeof v === 'string') return column.kind === 'month' ? monthName(v) : v;
  switch (column.kind) {
    case 'dollars':
      return whole(v);
    case 'months':
      return `${v.toFixed(1)} mo`;
    case 'percent':
      return `${Math.round(v * 10) / 10}%`;
    default:
      return String(v);
  }
}

function PathTable({ path }: { path: PathView }) {
  const { columns, rows } = pathTable(path);
  const which = path.run === null ? 'expected path' : `run ${path.run} of ${path.runs.toLocaleString('en-US')}`;
  return (
    <div className="table-scroll sim-path-table">
      <table>
        <caption>
          {path.label}, {which}, in today’s dollars
        </caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.label} scope="col">
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={path.months[i]!.month}>
              {row.map((v, k) =>
                k === 0 ? (
                  <th key={columns[k]!.label} scope="row">
                    {formatCell(columns[k]!, v)}
                  </th>
                ) : (
                  <td key={columns[k]!.label}>{formatCell(columns[k]!, v)}</td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
