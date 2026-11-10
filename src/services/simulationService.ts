import type { Db } from '../db.js';
import { alignForm, emptyForm, parseForm, type SimulationForm } from '../simulation/form.js';
import { deriveHousehold, type DerivedHousehold } from '../simulation/household.js';
import { DEFAULTS, type MissingInput, resolveInputs } from '../simulation/resolve.js';
import { type StrategySummary, summarizeStrategy } from '../simulation/strategies.js';
import type { DebtService } from './debtService.js';

const FORM_ID = 'household';

export interface SimulationFormView {
  derived: DerivedHousehold;
  /** The saved form aligned to today's household, or a blank one. */
  form: SimulationForm;
  saved: boolean;
  defaults: typeof DEFAULTS;
  /** Required answers still missing from the form as it stands. */
  missing: MissingInput[];
  /** The strategies a run compares, resolved against the form as it stands. */
  strategies: StrategySummary[];
}

export type RunResult =
  | { ok: true; runId: string; status: 'engine_not_implemented' }
  | { ok: false; missing: MissingInput[] };

/** The simulation form: derived bank data, what the household typed, and submitted runs. */
export class SimulationService {
  constructor(
    private readonly db: Db,
    private readonly debts: DebtService,
  ) {}

  async getForm(today: Date = new Date()): Promise<SimulationFormView> {
    const derived = await deriveHousehold(this.db, this.debts, today);
    const saved = await this.loadForm();
    const form = saved ? alignForm(saved, derived) : emptyForm(derived);
    const { inputs, missing } = resolveInputs(form, derived);
    return { derived, form, saved: saved !== null, defaults: DEFAULTS, missing, strategies: inputs.strategies.map(summarizeStrategy) };
  }

  async saveForm(input: unknown): Promise<SimulationForm> {
    const form = parseForm(input);
    const formJson = JSON.stringify(form);
    await this.db.simulationForm.upsert({ where: { id: FORM_ID }, create: { id: FORM_ID, formJson }, update: { formJson } });
    return form;
  }

  /**
   * Saves the form, then resolves it against current bank data. With every required answer
   * present, records a run. The engine doesn't exist yet, so the run stops there.
   */
  async run(input: unknown, today: Date = new Date()): Promise<RunResult> {
    const form = await this.saveForm(input);
    const derived = await deriveHousehold(this.db, this.debts, today);
    const { inputs, missing } = resolveInputs(form, derived);
    if (missing.length) return { ok: false, missing };

    const run = await this.db.simulationRun.create({
      data: { status: 'engine_not_implemented', formJson: JSON.stringify(form), inputsJson: JSON.stringify(inputs) },
    });
    return { ok: true, runId: run.id, status: 'engine_not_implemented' };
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
