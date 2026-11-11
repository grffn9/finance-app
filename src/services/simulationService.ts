import type { Db } from '../db.js';
import { type MonthRecord, replayPathAsync, simulateAsync } from '../simulation/engine.js';
import { alignForm, emptyForm, parseForm, type SimulationForm } from '../simulation/form.js';
import { deriveHousehold, type DerivedHousehold } from '../simulation/household.js';
import { DEFAULTS, type MissingInput, resolveInputs, type SimulationInputs } from '../simulation/resolve.js';
import type { SimulationResults } from '../simulation/scorecard.js';
import type { DebtService } from './debtService.js';
import type { Logger } from './syncService.js';

const FORM_ID = 'household';
const INTERRUPTED = 'The server restarted before this run finished. Simulate again.';
const STOPPED = 'The server stopped before this run finished. Simulate again.';
/** Waits before each retry of saving a finished run. */
const SAVE_RETRY_MS = [200, 1000];

export interface SimulationFormView {
  derived: DerivedHousehold;
  /** The saved form aligned to today's household, or a blank one. */
  form: SimulationForm;
  saved: boolean;
  defaults: typeof DEFAULTS;
  /** Required answers still missing from the form as it stands. */
  missing: MissingInput[];
}

export type RunResult = { ok: true; runId: string; status: 'running' } | { ok: false; missing: MissingInput[] };

/** Stored run statuses. `engine_not_implemented` is left on runs submitted before the engine existed. */
export type RunStatus = 'running' | 'done' | 'failed' | 'engine_not_implemented';

export interface RunView {
  runId: string;
  status: RunStatus;
  createdAt: string;
  results: SimulationResults | null;
  error: string | null;
}

/** One strategy's path through a saved run, month by month (`GET /api/simulation/runs/:id/paths/:strategyId`). */
export interface PathView {
  runId: string;
  strategyId: string;
  label: string;
  /** The Monte Carlo run replayed (1 = the first), or null for the deterministic path. */
  run: number | null;
  /** Monte Carlo runs the simulation made. */
  runs: number;
  /** Every debt in `months[].debts`, with its name. */
  debts: Array<{ id: string; name: string }>;
  /** Money in `months` is in that month's dollars; divide by its deflator for today's dollars. */
  deflators: number[];
  months: MonthRecord[];
}

export type ReplayResult = { ok: true; path: PathView } | { ok: false; status: 400 | 404; error: string };

/** Runs the engine over resolved inputs, giving up when `signal` aborts. Swappable so tests can make it fail. */
export type SimulationEngine = (inputs: SimulationInputs, signal: AbortSignal) => Promise<SimulationResults>;

/** The simulation form: derived bank data, what the household typed, and submitted runs. */
export class SimulationService {
  /** Runs still working in this process, so shutdown can wait for them to be saved. */
  private readonly inFlight = new Set<Promise<void>>();
  /** Aborted on shutdown, so runs in progress stop instead of holding the server open. */
  private readonly stopping = new AbortController();

  constructor(
    private readonly db: Db,
    private readonly debts: DebtService,
    private readonly log: Logger,
    private readonly engine: SimulationEngine = (inputs, signal) => simulateAsync(inputs, { signal, sensitivity: true }),
  ) {}

  async getForm(today: Date = new Date()): Promise<SimulationFormView> {
    const derived = await deriveHousehold(this.db, this.debts, today);
    const saved = await this.loadForm();
    const form = saved ? alignForm(saved, derived) : emptyForm(derived);
    return { derived, form, saved: saved !== null, defaults: DEFAULTS, missing: resolveInputs(form, derived).missing };
  }

  async saveForm(input: unknown): Promise<SimulationForm> {
    const form = parseForm(input);
    const formJson = JSON.stringify(form);
    await this.db.simulationForm.upsert({ where: { id: FORM_ID }, create: { id: FORM_ID, formJson }, update: { formJson } });
    return form;
  }

  /**
   * Saves the form, then resolves it against current bank data. With every required answer
   * present, records a run and starts the engine on it in the background; poll `getRun`.
   */
  async run(input: unknown, today: Date = new Date()): Promise<RunResult> {
    const form = await this.saveForm(input);
    const derived = await deriveHousehold(this.db, this.debts, today);
    const { inputs, missing } = resolveInputs(form, derived);
    if (missing.length) return { ok: false, missing };

    const run = await this.db.simulationRun.create({
      data: { status: 'running', formJson: JSON.stringify(form), inputsJson: JSON.stringify(inputs), createdAt: today },
    });
    // A background job must never reject: nothing would handle it, and it would take the server down.
    const job = this.execute(run.id, inputs)
      .catch((err: unknown) => this.log.error({ runId: run.id, err: err instanceof Error ? err.message : String(err) }, 'Simulation run could not be saved'))
      .finally(() => this.inFlight.delete(job));
    this.inFlight.add(job);
    return { ok: true, runId: run.id, status: 'running' };
  }

  async getRun(id: string): Promise<RunView | null> {
    const row = await this.db.simulationRun.findUnique({ where: { id } });
    return row ? toView(row) : null;
  }

  async latestRun(): Promise<RunView | null> {
    const row = await this.db.simulationRun.findFirst({ orderBy: { createdAt: 'desc' } });
    return row ? toView(row) : null;
  }

  /**
   * Replays one strategy along one path of a saved run, from the inputs it stored: the deterministic
   * path, or Monte Carlo run `run` (1 = the first). This uses today's engine, so a run saved before
   * an engine change may replay differently from what its scorecard summarized.
   */
  async replay(runId: string, strategyId: string, run: number | null): Promise<ReplayResult> {
    const row = await this.db.simulationRun.findUnique({ where: { id: runId } });
    if (!row) return { ok: false, status: 404, error: 'Simulation run not found' };
    const inputs = JSON.parse(row.inputsJson) as Partial<SimulationInputs>;
    const strategy = inputs.strategies?.find((s) => s.id === strategyId);
    if (!strategy || !inputs.simulation) return { ok: false, status: 404, error: 'This run has no such strategy' };
    const runs = inputs.simulation.runs;
    if (run !== null && (run < 1 || run > runs)) return { ok: false, status: 400, error: `Run must be from 1 to ${runs}` };
    const path = await replayPathAsync(inputs as SimulationInputs, strategyId, run === null ? null : run - 1);
    const inflation = 1 + inputs.simulation.inflationBps / 10_000;
    return {
      ok: true,
      path: {
        runId,
        strategyId,
        label: strategy.label,
        run,
        runs,
        debts: path.debtNames,
        deflators: path.months.map((_, m) => inflation ** ((m + 1) / 12)),
        months: path.months,
      },
    };
  }

  /** At startup: runs left `running` by a server that stopped will never finish. */
  async failInterruptedRuns(): Promise<void> {
    if (this.inFlight.size) return;
    await this.db.simulationRun.updateMany({ where: { status: 'running' }, data: { status: 'failed', resultsJson: JSON.stringify({ error: INTERRUPTED }) } });
  }

  /** Stops runs in progress and resolves once each has been saved as failed. */
  async close(): Promise<void> {
    this.stopping.abort(new Error(STOPPED));
    await Promise.all([...this.inFlight]);
  }

  /** Runs the engine and saves what it returns, or why it failed (in `resultsJson`, as `{error}`). */
  private async execute(runId: string, inputs: SimulationInputs): Promise<void> {
    let data: { status: RunStatus; resultsJson: string };
    try {
      data = { status: 'done', resultsJson: JSON.stringify(await this.engine(inputs, this.stopping.signal)) };
    } catch (err) {
      const error = this.stopping.signal.aborted ? STOPPED : err instanceof Error ? err.message : String(err);
      data = { status: 'failed', resultsJson: JSON.stringify({ error }) };
    }
    // The run may have been deleted meanwhile; there's nothing left to save it to. A save that keeps
    // failing leaves the run `running` until the next start marks it failed.
    for (let attempt = 0; ; attempt++) {
      try {
        await this.db.simulationRun.updateMany({ where: { id: runId }, data });
        return;
      } catch (err) {
        if (attempt >= SAVE_RETRY_MS.length) throw err;
        await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_MS[attempt]));
      }
    }
  }

  private async loadForm(): Promise<SimulationForm | null> {
    const row = await this.db.simulationForm.findUnique({ where: { id: FORM_ID } });
    if (!row) return null;
    try {
      return parseForm(JSON.parse(row.formJson));
    } catch {
      // A form saved by an older, incompatible version: start fresh rather than fail the page.
      return null;
    }
  }
}

function toView(row: { id: string; status: string; createdAt: Date; resultsJson: string | null }): RunView {
  const stored = row.resultsJson ? (JSON.parse(row.resultsJson) as SimulationResults | { error: string }) : null;
  const failed = row.status === 'failed';
  return {
    runId: row.id,
    status: row.status as RunStatus,
    createdAt: row.createdAt.toISOString(),
    results: !failed && stored && !('error' in stored) ? stored : null,
    error: failed ? ((stored as { error?: string } | null)?.error ?? 'The run failed.') : null,
  };
}
