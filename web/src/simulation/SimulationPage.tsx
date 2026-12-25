import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type Api, ApiError, UnauthorizedError } from '../api';
import { PageHeader, PageSkeleton } from '../components/chrome';
import { Modal } from '../components/formDialog';
import { FormCtx, FormFields, type FormState } from './controls';
import { ProgressionScreen } from './ProgressionScreen';
import { AssetsSection, CreditSection, DebtsSection, IncomeSection, SettingsSection, SpendingSection, StrategiesSection, TaxesSection, type Update } from './sections';
import { SimulationResultsPanel } from './Results';
import type { MissingInput, RunView, SimulationForm, SimulationView } from './types';

/** How often a running simulation is checked on. */
const POLL_MS = 1000;

type Notice = { kind: 'saved' } | { kind: 'started' } | null;

/**
 * The simulation input form. Uses a step-by-step progression screen for clean, focused entry.
 * An edit menu overlay can be opened to view and edit all inputs in one contiguous block down to the end.
 */
export function SimulationPage({
  api,
  onError,
  initialView = null,
  defaultEditMenuOpen = false,
}: {
  api: Api;
  onError: (err: unknown) => void;
  /** Shown at once, but locked until the page's own load confirms it: it may be older than what is saved. */
  initialView?: SimulationView | null;
  defaultEditMenuOpen?: boolean;
}) {
  const [view, setView] = useState<SimulationView | null>(initialView);
  const [form, setForm] = useState<SimulationForm | null>(initialView?.form ?? null);
  const [missing, setMissing] = useState<MissingInput[]>(initialView?.missing ?? []);
  /** Goes up each time the loaded answers replace the ones on screen. 0 until the first load answers. */
  const [revision, setRevision] = useState(0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [invalid, setInvalid] = useState(false);
  /** Times something was refused because of an invalid field; each one moves focus to the first of them. */
  const [refusals, setRefusals] = useState(0);
  const page = useRef<HTMLDivElement>(null);
  const [run, setRun] = useState<RunView | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [editMenuOpen, setEditMenuOpen] = useState(defaultEditMenuOpen);
  /** Checks on the running run that failed in a row. */
  const [failedChecks, setFailedChecks] = useState(0);
  /** A run just submitted is checked at once; after that, every POLL_MS. */
  const checkNow = useRef(false);
  const dirty = useRef(false);

  useEffect(() => {
    let discarded = false;
    api.getSimulation().then(
      (v) => {
        if (discarded) return;
        setView(v);
        if (!dirty.current) {
          setForm(v.form);
          setRevision((n) => n + 1);
        }
        setMissing(v.missing);
      },
      (err: unknown) => !discarded && onError(err),
    );
    return () => {
      discarded = true;
    };
  }, [api, onError]);

  // The latest run's results, if there are any (404 until something has been simulated).
  useEffect(() => {
    let discarded = false;
    api.getLatestSimulationRun().then(
      (r) => !discarded && setRun((current) => current ?? r),
      (err: unknown) => {
        if (discarded || (err instanceof ApiError && err.status === 404)) return;
        if (err instanceof UnauthorizedError) onError(err);
        else setRunError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      discarded = true;
    };
  }, [api, onError]);

  // While a run is going, check on it until it's done or failed. A failed check is retried, waiting
  // longer each time (up to 30 polls' worth); the error clears once a check gets through.
  useEffect(() => {
    if (run?.status !== 'running') return;
    let discarded = false;
    const timer = setTimeout(
      () =>
        api.getSimulationRun(run.runId).then(
          (r) => {
            if (discarded) return;
            setFailedChecks(0);
            setRunError(null);
            setRun(r);
          },
          (err: unknown) => {
            if (discarded) return;
            if (err instanceof UnauthorizedError) return onError(err);
            setRunError(`Couldn’t check on the simulation (${err instanceof Error ? err.message : String(err)}). Trying again…`);
            setFailedChecks((n) => n + 1);
          },
        ),
      checkNow.current ? 0 : POLL_MS * Math.min(2 ** failedChecks, 30),
    );
    checkNow.current = false;
    return () => {
      discarded = true;
      clearTimeout(timer);
    };
  }, [api, run, onError, failedChecks]);

  const setError = useCallback((name: string, message: string | null) => {
    setErrors((prev) => {
      if (message ? prev[name] === message : !(name in prev)) return prev;
      const next = { ...prev };
      if (message) next[name] = message;
      else delete next[name];
      return next;
    });
  }, []);
  const locked = revision === 0;
  const ctx = useMemo<FormState>(() => ({ setError, errors, submitted, revision, locked }), [setError, errors, submitted, revision, locked]);

  const update: Update = useCallback((change) => {
    dirty.current = true;
    setNotice(null);
    setForm((f) => {
      if (!f) return f;
      const next = structuredClone(f);
      change(next);
      // Keep the identity of every top-level slice the change left alone, so memoized sections skip re-rendering.
      for (const key of Object.keys(next) as (keyof SimulationForm)[]) {
        if (JSON.stringify(next[key]) === JSON.stringify(f[key])) Object.assign(next, { [key]: f[key] });
      }
      return next;
    });
  }, []);

  /**
   * True when every field on screen is valid. Otherwise shows what to fix and returns false. Asked before
   * sending, and before anything that takes fields off the screen: a field's rejected text and error go
   * with it, which would leave the last value it accepted (25% of a typed 250%) looking like the answer.
   */
  function checkFields(): boolean {
    const ok = Object.keys(errors).length === 0;
    setInvalid(!ok);
    if (!ok) {
      setSubmitted(true);
      setRefusals((n) => n + 1);
    }
    return ok;
  }

  useEffect(() => {
    if (refusals > 0) page.current?.querySelector<HTMLElement>('.sim-fields [aria-invalid="true"]')?.focus();
  }, [refusals]);

  const closeEditMenu = () => {
    if (checkFields()) setEditMenuOpen(false);
  };

  /** Shared by both buttons: refuses to send while any field is invalid. */
  async function send(action: (form: SimulationForm) => Promise<void>) {
    setSubmitted(true);
    setNotice(null);
    if (!checkFields()) return;
    setBusy(true);
    try {
      await action(form!);
    } catch (err) {
      const body = err instanceof ApiError && !(err instanceof UnauthorizedError) ? (err.body as { missing?: MissingInput[] } | null) : null;
      if (body?.missing) setMissing(body.missing);
      else onError(err);
    } finally {
      setBusy(false);
    }
  }

  const simulate = (e: FormEvent) => {
    e.preventDefault();
    void send(async (f) => {
      const { runId } = await api.runSimulation(f);
      setMissing([]);
      setNotice({ kind: 'started' });
      setRunError(null);
      setFailedChecks(0);
      checkNow.current = true;
      setRun({ runId, status: 'running', createdAt: new Date().toISOString(), results: null, error: null });
    });
  };

  const saveDraft = () =>
    send(async (f) => {
      await api.saveSimulationForm(f);
      setNotice({ kind: 'saved' });
      const fresh = await api.getSimulation();
      setMissing(fresh.missing);
    });

  if (!view || !form) return <PageSkeleton />;
  const props = { view, form, update };

  return (
    <FormCtx.Provider value={ctx}>
      <div className="sim-page" ref={page}>
        <PageHeader title="Simulation" description="Compare strategies for debt, savings and investing across many random futures." />
        {!editMenuOpen ? (
          <ProgressionScreen
            view={view}
            form={form}
            update={update}
            missing={missing}
            busy={busy}
            locked={locked}
            onSimulate={simulate}
            onSaveDraft={() => void saveDraft()}
            mayLeaveStep={checkFields}
            onOpenEditMenu={() => setEditMenuOpen(true)}
          />
        ) : (
          <Modal label="Edit simulation inputs" onClose={closeEditMenu}>
            <div className="sim-edit-overlay-content">
              <header className="sim-edit-overlay-header">
                <div>
                  <h2>Edit all simulation inputs</h2>
                  <p>All inputs in one contiguous block. Changes apply immediately to your simulation questionnaire.</p>
                </div>
                <button
                  type="button"
                  className="sim-btn-close-edit"
                  onClick={closeEditMenu}
                  aria-label="Close edit menu"
                >
                  Close
                </button>
              </header>
              <form className="sim-form" aria-label="Simulation inputs" onSubmit={simulate} noValidate>
                <header className="sim-intro">
                  <div>
                    <h2>Simulation inputs</h2>
                    <p>
                      Grey values come from your bank data (as of {view.derived.asOf}) or are defaults. Leave a field blank to use that value, or type over it.
                    </p>
                  </div>
                  {view.saved && <span className="pill">Draft saved</span>}
                  {view.profile && <span className="pill">Pre-filled from profile</span>}
                </header>
                <FormFields>
                  <IncomeSection {...props} />
                  <SpendingSection {...props} />
                  <DebtsSection {...props} />
                  <AssetsSection {...props} />
                  <TaxesSection {...props} />
                  <CreditSection {...props} />
                  <SettingsSection {...props} />
                  <StrategiesSection {...props} />
                </FormFields>

                <div className="sim-footer card">
                  {missing.length > 0 && (
                    <section aria-label="Still needed" className="missing">
                      <h3>Still needed before you can simulate</h3>
                      <ul>
                        {missing.map((m) => (
                          <li key={m.path}>{m.label}</li>
                        ))}
                      </ul>
                    </section>
                  )}
                  {invalid && Object.keys(errors).length > 0 && (
                    <div role="alert" className="notice notice-bad">
                      Fix the highlighted fields first.
                    </div>
                  )}
                  {notice && (
                    <div role="status" className="notice notice-ok">
                      {notice.kind === 'saved' ? 'Draft saved.' : 'Simulation started. Results appear below when it finishes.'}
                    </div>
                  )}
                  <div className="sim-footer-actions">
                    <span className="muted">Simulate saves your answers too.</span>
                    <button type="button" onClick={closeEditMenu}>
                      Close
                    </button>
                    <button type="button" onClick={() => void saveDraft()} disabled={busy || locked}>
                      Save draft
                    </button>
                    <button type="submit" className="primary" disabled={busy || locked}>
                      {busy ? 'Working…' : 'Simulate'}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </Modal>
        )}

        {missing.length > 0 && !editMenuOpen && (
          <section aria-label="Still needed" className="missing card sim-page-missing">
            <h3>Still needed before you can simulate</h3>
            <ul>
              {missing.map((m) => (
                <li key={m.path}>{m.label}</li>
              ))}
            </ul>
          </section>
        )}
        {invalid && Object.keys(errors).length > 0 && !editMenuOpen && (
          <div role="alert" className="notice notice-bad sim-page-notice">
            Fix the highlighted fields first.
          </div>
        )}
        {notice && !editMenuOpen && (
          <div role="status" className="notice notice-ok sim-page-notice">
            {notice.kind === 'saved' ? 'Draft saved.' : 'Simulation started. Results appear below when it finishes.'}
          </div>
        )}

        <SimulationResultsPanel run={run} error={runError} api={api} onError={onError} />
      </div>
    </FormCtx.Provider>
  );
}
