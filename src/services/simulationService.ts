import type { Db } from '../db.js';
import { API_KEY_VIEWER, type Viewer, visibleAccounts } from '../domain/ownership.js';
import { type MonthRecord, replayPathAsync, simulateAsync } from '../simulation/engine.js';
import { alignForm, emptyForm, parseForm, prefillFormFromProfile, type ProfilePrefill, type SimulationForm } from '../simulation/form.js';
import { deriveHousehold, type DerivedHousehold } from '../simulation/household.js';
import { DEFAULTS, type MissingInput, resolveInputs, type SimulationInputs } from '../simulation/resolve.js';
import { monthDeflator, type SimulationResults } from '../simulation/scorecard.js';
import type { DebtService } from './debtService.js';
import { inferAssetBucket, ProfileService } from './profileService.js';
import type { Logger } from './syncService.js';

/** The APP_API_KEY form, over every user's records (and the one form from before members had their own). */
const HOUSEHOLD_FORM_ID = 'household';
/** Each member's form covers only the records they may see, so it is theirs alone. */
export const simulationFormId = (viewer: Viewer) => (viewer.kind === 'apiKey' ? HOUSEHOLD_FORM_ID : `user:${viewer.userId}`);
const INTERRUPTED = 'The server restarted before this run finished. Simulate again.';
const STOPPED = 'The server stopped before this run finished. Simulate again.';
const NO_LONGER_SHARED = 'A debt in this run is no longer shared with you. Simulate again to see results.';
/** Waits before each retry of saving a finished run. */
const SAVE_RETRY_MS = [200, 1000];

export interface SimulationFormView {
  derived: DerivedHousehold;
  /** The saved form aligned to today's household, or a blank one, pre-filled from the viewer's financial profile. */
  form: SimulationForm;
  saved: boolean;
  defaults: typeof DEFAULTS;
  /** Required answers still missing from the form as it stands. */
  missing: MissingInput[];
  /** Private summary of the viewer's saved financial profile used for pre-filling, or null. */
  profile: ProfilePrefill | null;
}

export type RunResult = { ok: true; runId: string; status: 'running' } | { ok: false; missing: MissingInput[] };

/** Stored run statuses. `engine_not_implemented` is left on runs submitted before the engine existed. */
export type RunStatus = 'running' | 'done' | 'failed' | 'engine_not_implemented';

export interface RunView {
  runId: string;
  /** `hidden` is never stored: another member's debt in the run isn't shared with the viewer any more. */
  status: RunStatus | 'hidden';
  createdAt: string;
  results: SimulationResults | null;
  /** Why it failed, or why it is hidden. */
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

/**
 * The simulation form: derived bank data, what was typed, and submitted runs. Each is per viewer: a
 * member simulates over their own records plus what others shared, and only they see their form and
 * runs. A run is hidden from them once a debt in it is no longer shared. APP_API_KEY simulates over
 * everything (the "household" form) and can read every run.
 */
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
    private readonly profileService: ProfileService = new ProfileService(db),
  ) {}

  async getForm(today: Date = new Date(), viewer: Viewer = API_KEY_VIEWER): Promise<SimulationFormView> {
    const derived = await deriveHousehold(this.db, this.debts, today, viewer);
    const saved = await this.loadForm(viewer);
    const baseForm = saved ? alignForm(saved, derived) : emptyForm(derived);
    const profile = await this.loadProfilePrefill(viewer);
    const form = profile ? prefillFormFromProfile(baseForm, profile) : baseForm;
    return { derived, form, saved: saved !== null, defaults: DEFAULTS, missing: resolveInputs(form, derived).missing, profile };
  }

  async saveForm(input: unknown, viewer: Viewer = API_KEY_VIEWER): Promise<SimulationForm> {
    const form = parseForm(input);
    const formJson = JSON.stringify(form);
    const id = simulationFormId(viewer);
    await this.db.simulationForm.upsert({ where: { id }, create: { id, formJson }, update: { formJson } });
    return form;
  }

  /**
   * Saves the form, then resolves it against current bank data. With every required answer
   * present, records a run and starts the engine on it in the background; poll `getRun`.
   */
  async run(input: unknown, today: Date = new Date(), viewer: Viewer = API_KEY_VIEWER): Promise<RunResult> {
    const form = await this.saveForm(input, viewer);
    const derived = await deriveHousehold(this.db, this.debts, today, viewer);
    const { inputs, missing } = resolveInputs(form, derived);
    if (missing.length) return { ok: false, missing };

    const run = await this.db.simulationRun.create({
      data: { userId: viewer.kind === 'user' ? viewer.userId : null, status: 'running', formJson: JSON.stringify(form), inputsJson: JSON.stringify(inputs), createdAt: today },
    });
    // A background job must never reject: nothing would handle it, and it would take the server down.
    const job = this.execute(run.id, inputs)
      .catch((err: unknown) => this.log.error({ runId: run.id, err: err instanceof Error ? err.message : String(err) }, 'Simulation run could not be saved'))
      .finally(() => this.inFlight.delete(job));
    this.inFlight.add(job);
    return { ok: true, runId: run.id, status: 'running' };
  }

  async getRun(id: string, viewer: Viewer = API_KEY_VIEWER): Promise<RunView | null> {
    const row = await this.db.simulationRun.findFirst({ where: { id, ...runsOf(viewer) } });
    return row ? this.view(row, viewer) : null;
  }

  async latestRun(viewer: Viewer = API_KEY_VIEWER): Promise<RunView | null> {
    const row = await this.db.simulationRun.findFirst({ where: runsOf(viewer), orderBy: { createdAt: 'desc' } });
    return row ? this.view(row, viewer) : null;
  }

  private async view(row: RunRow, viewer: Viewer): Promise<RunView> {
    if (await this.mayReadDebts(row, viewer)) return toView(row);
    return { runId: row.id, status: 'hidden', createdAt: row.createdAt.toISOString(), results: null, error: NO_LONGER_SHARED };
  }

  /**
   * False once any debt of another member's in the run is one `viewer` may not see now: unshared, or
   * deleted. The whole run is hidden then, since its totals include that debt.
   */
  private async mayReadDebts(row: RunRow, viewer: Viewer): Promise<boolean> {
    if (viewer.kind === 'apiKey') return true;
    const { debts = [] } = JSON.parse(row.inputsJson) as Partial<SimulationInputs>;
    // The earliest runs didn't store whose each debt was; theirs are all checked.
    const others = [...new Set(debts.filter((d) => d.ownerUserId !== viewer.userId).map((d) => d.accountId))];
    if (!others.length) return true;
    return (await this.db.account.count({ where: { AND: [{ id: { in: others } }, visibleAccounts(viewer)] } })) === others.length;
  }

  /**
   * Replays one strategy along one path of a saved run, from the inputs it stored: the deterministic
   * path, or Monte Carlo run `run` (1 = the first). This uses today's engine, so a run saved before
   * an engine change may replay differently from what its scorecard summarized.
   */
  async replay(runId: string, strategyId: string, run: number | null, viewer: Viewer = API_KEY_VIEWER): Promise<ReplayResult> {
    const row = await this.db.simulationRun.findFirst({ where: { id: runId, ...runsOf(viewer) } });
    if (!row) return { ok: false, status: 404, error: 'Simulation run not found' };
    if (!(await this.mayReadDebts(row, viewer))) return { ok: false, status: 404, error: NO_LONGER_SHARED };
    const inputs = JSON.parse(row.inputsJson) as Partial<SimulationInputs>;
    const strategy = inputs.strategies?.find((s) => s.id === strategyId);
    if (!strategy || !inputs.simulation) return { ok: false, status: 404, error: 'This run has no such strategy' };
    const runs = inputs.simulation.runs;
    if (run !== null && (run < 1 || run > runs)) return { ok: false, status: 400, error: `Run must be from 1 to ${runs}` };
    const path = await replayPathAsync(inputs as SimulationInputs, strategyId, run === null ? null : run - 1);
    const { inflationBps } = inputs.simulation;
    return {
      ok: true,
      path: {
        runId,
        strategyId,
        label: strategy.label,
        run,
        runs,
        debts: path.debtNames,
        deflators: path.months.map((_, m) => monthDeflator(inflationBps, m)),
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

  /**
   * The viewer's own saved form, or null. A member never starts from another form: the "household"
   * form is APP_API_KEY's, typed over everyone's records, so its answers may describe things the
   * member may not see.
   */
  private loadForm(viewer: Viewer): Promise<SimulationForm | null> {
    return this.readForm(simulationFormId(viewer));
  }

  private async readForm(id: string): Promise<SimulationForm | null> {
    const row = await this.db.simulationForm.findUnique({ where: { id } });
    if (!row) return null;
    try {
      return parseForm(JSON.parse(row.formJson));
    } catch {
      // A form saved by an older, incompatible version: start fresh rather than fail the page.
      return null;
    }
  }

  /**
   * Loads only the signed-in viewer's own financial profile and manual asset accounts.
   * Profiles are private per user and never shared across household members or APP_API_KEY.
   */
  private async loadProfilePrefill(viewer: Viewer): Promise<ProfilePrefill | null> {
    if (viewer.kind !== 'user') return null;
    const data = await this.profileService.getProfile(viewer.userId).catch(() => null);
    if (!data) return null;
    const { profile: p, accounts } = data;
    const hasProfileData =
      p.incomeCents !== null ||
      p.payFrequency !== null ||
      p.bonusCents !== null ||
      p.taxState !== null ||
      p.taxRateOverrideBps !== null ||
      accounts.length > 0;
    if (!hasProfileData) return null;

    const manualAssets = { cashCents: 0, taxableCents: 0, traditionalCents: 0, rothCents: 0, hsaCents: 0 };
    const bucketKey: Record<ReturnType<typeof inferAssetBucket>, keyof typeof manualAssets> = {
      cash: 'cashCents',
      taxable: 'taxableCents',
      traditional: 'traditionalCents',
      roth: 'rothCents',
      hsa: 'hsaCents',
    };
    for (const a of accounts) {
      manualAssets[bucketKey[inferAssetBucket(a)]] += a.balanceCents;
    }
    return {
      userId: viewer.userId,
      incomeCents: p.incomeCents,
      payFrequency: p.payFrequency,
      bonusCents: p.bonusCents,
      bonusMonths: p.bonusMonths,
      taxState: p.taxState,
      effectiveStateTaxBps: p.effectiveStateTaxBps,
      manualAssets,
    };
  }
}

/** Runs a viewer may read: a member only their own; APP_API_KEY every run. */
const runsOf = (viewer: Viewer) => (viewer.kind === 'user' ? { userId: viewer.userId } : {});

type RunRow = { id: string; status: string; createdAt: Date; inputsJson: string; resultsJson: string | null };

function toView(row: RunRow): RunView {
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
