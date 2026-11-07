import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { type Api, ApiError, UnauthorizedError } from '../api';
import { FormCtx, type FormState } from './controls';
import { AssetsSection, CreditSection, DebtsSection, IncomeSection, SettingsSection, SpendingSection, StrategiesSection, TaxesSection, type Update } from './sections';
import type { MissingInput, SimulationForm, SimulationView } from './types';

type Notice = { kind: 'saved' } | { kind: 'accepted'; runId: string } | null;

/**
 * The simulation input form. Values worked out from bank data show as placeholders; anything
 * typed overrides them. "Simulate" saves the form and submits it as a run.
 */
export function SimulationPage({ api, onError }: { api: Api; onError: (err: unknown) => void }) {
  const [view, setView] = useState<SimulationView | null>(null);
  const [form, setForm] = useState<SimulationForm | null>(null);
  const [missing, setMissing] = useState<MissingInput[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    let discarded = false;
    api.getSimulation().then(
      (v) => {
        if (discarded) return;
        setView(v);
        setForm(v.form);
        setMissing(v.missing);
      },
      (err: unknown) => !discarded && onError(err),
    );
    return () => {
      discarded = true;
    };
  }, [api, onError]);

  const setError = useCallback((name: string, message: string | null) => {
    setErrors((prev) => {
      if (message ? prev[name] === message : !(name in prev)) return prev;
      const next = { ...prev };
      if (message) next[name] = message;
      else delete next[name];
      return next;
    });
  }, []);
  const ctx = useMemo<FormState>(() => ({ setError, errors, submitted }), [setError, errors, submitted]);

  const update: Update = useCallback((change) => {
    setNotice(null);
    setForm((f) => {
      if (!f) return f;
      const next = structuredClone(f);
      change(next);
      return next;
    });
  }, []);

  /** Shared by both buttons: refuses to send while any field is invalid. */
  async function send(action: (form: SimulationForm) => Promise<void>) {
    setSubmitted(true);
    setNotice(null);
    if (Object.keys(errors).length) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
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
      setNotice({ kind: 'accepted', runId });
    });
  };

  const saveDraft = () =>
    send(async (f) => {
      await api.saveSimulationForm(f);
      setNotice({ kind: 'saved' });
      const fresh = await api.getSimulation();
      setMissing(fresh.missing);
    });

  if (!view || !form) return <p className="muted">Loading…</p>;
  const props = { view, form, update };

  return (
    <FormCtx.Provider value={ctx}>
      <form className="sim-form" aria-label="Simulation inputs" onSubmit={simulate} noValidate>
        <header className="sim-intro">
          <div>
            <h2>Simulation inputs</h2>
            <p>
              Grey values come from your bank data (as of {view.derived.asOf}) or are defaults. Leave a field blank to use that value, or type over it.
            </p>
          </div>
          {view.saved && <span className="pill">Draft saved</span>}
        </header>
        <IncomeSection {...props} />
        <SpendingSection {...props} />
        <DebtsSection {...props} />
        <AssetsSection {...props} />
        <TaxesSection {...props} />
        <CreditSection {...props} />
        <SettingsSection {...props} />
        <StrategiesSection {...props} />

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
              {notice.kind === 'saved'
                ? 'Draft saved.'
                : `Inputs accepted (run ${notice.runId}). The simulation engine isn't built yet, so there are no results to show.`}
            </div>
          )}
          <div className="sim-footer-actions">
            <span className="muted">Simulate saves your answers too.</span>
            <button type="button" onClick={() => void saveDraft()} disabled={busy}>
              Save draft
            </button>
            <button type="submit" className="primary" disabled={busy}>
              {busy ? 'Working…' : 'Simulate'}
            </button>
          </div>
        </div>
      </form>
    </FormCtx.Provider>
  );
}
