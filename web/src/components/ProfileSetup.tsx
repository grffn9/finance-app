import { type FormEvent, useCallback, useEffect, useId, useState } from 'react';
import { type Api, UnauthorizedError } from '../api';
import { formatCents } from '../format';
import { isOAuthReturn, type LinkSession, linkSession, openPlaidLink } from '../plaid';
import type { AppConfig, Connection, ManualAssetAccount, PayFrequency, ProfileData, SessionUser } from '../types';
import {
  bpsToInput,
  centsToInput,
  ManualAccountsManager,
  monthsToInput,
  PAY_FREQUENCY_OPTIONS,
  parseBonusMonthsInput,
  parseDollarsInput,
  parsePercentBpsInput,
  TaxLocationFields,
} from './profileForm';

const STEPS = [
  { id: 'income', title: 'Income & pay frequency' },
  { id: 'bonus', title: 'Bonuses' },
  { id: 'accounts', title: 'Savings, investment & retirement' },
  { id: 'tax', title: 'Tax location' },
  { id: 'banks', title: 'Bank connections' },
] as const;

export function ProfileSetup({
  api,
  user,
  config,
  initialData,
  onComplete,
  onLogout,
  onUnauthorized,
}: {
  api: Api;
  user: SessionUser;
  config: AppConfig | null;
  initialData: ProfileData;
  onComplete: (data: ProfileData) => void;
  onLogout: () => void;
  onUnauthorized: () => void;
}) {
  const [step, setStep] = useState(() => Math.max(0, Math.min(STEPS.length - 1, initialData.profile.setupStep)));
  const [incomeText, setIncomeText] = useState(() => centsToInput(initialData.profile.incomeCents));
  const [payFrequency, setPayFrequency] = useState<string>(() => initialData.profile.payFrequency ?? '');
  const [bonusText, setBonusText] = useState(() => centsToInput(initialData.profile.bonusCents));
  const [bonusMonthsText, setBonusMonthsText] = useState(() => monthsToInput(initialData.profile.bonusMonths));
  const [accounts, setAccounts] = useState<ManualAssetAccount[]>(() => initialData.accounts);
  const [taxState, setTaxState] = useState(() => initialData.profile.taxState ?? '');
  const [overrideText, setOverrideText] = useState(() => bpsToInput(initialData.profile.taxRateOverrideBps));
  const [connections, setConnections] = useState<Connection[]>([]);
  const [busy, setBusy] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const incomeId = useId();
  const freqId = useId();
  const bonusId = useId();
  const bonusMonthsId = useId();

  const handleError = useCallback(
    (err: unknown) => {
      if (err instanceof UnauthorizedError) onUnauthorized();
      else setError(err instanceof Error ? err.message : String(err));
    },
    [onUnauthorized],
  );

  const loadConnections = useCallback(async () => {
    try {
      setConnections(await api.getConnections(user.id));
    } catch (err) {
      handleError(err);
    }
  }, [api, user.id, handleError]);

  const launchLink = useCallback(
    (s: LinkSession, receivedRedirectUri?: string) =>
      openPlaidLink({
        token: s.linkToken,
        receivedRedirectUri,
        onSuccess: (publicToken) =>
          void (async () => {
            try {
              linkSession.clear();
              if (receivedRedirectUri) window.history.replaceState(null, '', window.location.pathname);
              if (s.connectionId) await api.completeReauth(s.connectionId, s.userId);
              else await api.exchangePublicToken(s.userId, publicToken);
              await loadConnections();
            } catch (err) {
              handleError(err);
            }
          })(),
        onExit: (message) => {
          if (message) setError(message);
        },
      }),
    [api, handleError, loadConnections],
  );

  useEffect(() => {
    if (step !== 4) return;
    void loadConnections();
    if (isOAuthReturn()) {
      const saved = linkSession.load();
      if (saved && saved.userId === user.id) {
        launchLink(saved, window.location.href);
      } else {
        window.history.replaceState(null, '', window.location.pathname);
      }
    }
  }, [step, loadConnections, launchLink, user.id]);

  async function startBankLink() {
    setError(null);
    try {
      const { linkToken } = await api.createLinkToken(user.id);
      const s: LinkSession = { linkToken, connectionId: null, userId: user.id };
      linkSession.save(s);
      launchLink(s);
    } catch (err) {
      handleError(err);
    }
  }

  function goBack() {
    setError(null);
    const prev = Math.max(0, step - 1);
    setStep(prev);
    void api.updateProfile({ setupStep: prev }).catch((err: unknown) => {
      if (err instanceof UnauthorizedError) onUnauthorized();
    });
  }

  async function nextFromIncome(e: FormEvent) {
    e.preventDefault();
    const parsed = parseDollarsInput(incomeText);
    if (parsed.error) return setError(parsed.error);
    if (parsed.value === null) return setError('Enter your monthly income.');
    setError(null);
    setBusy(true);
    try {
      await api.updateProfile({
        incomeCents: parsed.value,
        payFrequency: payFrequency ? (payFrequency as PayFrequency) : null,
        setupStep: 1,
      });
      setStep(1);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(false);
    }
  }

  async function nextFromBonus(e: FormEvent) {
    e.preventDefault();
    const parsedBonus = parseDollarsInput(bonusText);
    if (parsedBonus.error) return setError(parsedBonus.error);
    const parsedMonths = parseBonusMonthsInput(bonusMonthsText);
    if (parsedMonths.error) return setError(parsedMonths.error);
    setError(null);
    setBusy(true);
    try {
      await api.updateProfile({
        bonusCents: parsedBonus.value,
        bonusMonths: parsedMonths.value,
        setupStep: 2,
      });
      setStep(2);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(false);
    }
  }

  async function nextFromAccounts() {
    setError(null);
    setBusy(true);
    try {
      await api.updateProfile({ setupStep: 3 });
      setStep(3);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(false);
    }
  }

  async function nextFromTax(e: FormEvent) {
    e.preventDefault();
    const parsedOverride = parsePercentBpsInput(overrideText);
    if (parsedOverride.error) return setError(parsedOverride.error);
    setError(null);
    setBusy(true);
    try {
      await api.updateProfile({
        taxState: taxState || null,
        taxRateOverrideBps: parsedOverride.value,
        setupStep: 4,
      });
      setStep(4);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(false);
    }
  }

  async function finishSetup() {
    setError(null);
    setFinishing(true);
    try {
      const updated = await api.updateProfile({ setupStep: 4, completeSetup: true });
      onComplete(updated);
    } catch (err) {
      handleError(err);
      setFinishing(false);
    }
  }

  const overrideParsed = parsePercentBpsInput(overrideText);
  const progressPct = Math.round(((step + 1) / STEPS.length) * 100);
  const plaidBanks = connections.filter((c) => c.provider !== 'manual');

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <h1>Household finances</h1>
          </div>
          <div className="topbar-actions">
            <span className="muted signed-in">Signed in as {user.displayName}</span>
            <button type="button" onClick={onLogout}>
              Log out
            </button>
          </div>
        </div>
      </header>

      <main className="content setup-shell">
        <section className="card setup-card" aria-labelledby={finishing ? undefined : 'setup-heading'}>
          {finishing ? (
            <p role="status">Saving your answers…</p>
          ) : (
            <header className="setup-header">
              <span className="sim-step-count">
                Step {step + 1} of {STEPS.length}
              </span>
              <h2 id="setup-heading">Set up your financial profile</h2>
              <p className="muted">
                Welcome, {user.displayName}. Your answers stay private to you, pre-fill simulations and budget capacity, and can be edited anytime in Profile.
              </p>
              <div
                role="progressbar"
                aria-valuenow={progressPct}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="Profile setup progress"
                className="sim-progress-track"
              >
                <div className="sim-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
            </header>
          )}

          {!finishing && error && (
            <div role="alert" className="notice notice-bad">
              <span>{error}</span>
              <button type="button" className="link" onClick={() => setError(null)}>
                Dismiss
              </button>
            </div>
          )}

          {step === 0 && (
            <form className="setup-step" onSubmit={nextFromIncome} noValidate>
              <h3>Income and pay frequency</h3>
              <p className="muted small">
                Enter your monthly gross income before taxes. It pre-fills your annual gross salary in Simulation and estimates after-tax budget capacity on Spending.
              </p>
              <div className="terms-grid">
                <div className="field">
                  <label htmlFor={incomeId}>Monthly gross income ($)</label>
                  <input
                    id={incomeId}
                    type="text"
                    inputMode="decimal"
                    value={incomeText}
                    placeholder="e.g. 6400"
                    onChange={(e) => setIncomeText(e.target.value)}
                    autoFocus
                  />
                  <span className="field-hint">Pre-tax monthly pay.</span>
                </div>
                <div className="field">
                  <label htmlFor={freqId}>Pay frequency</label>
                  <select id={freqId} value={payFrequency} onChange={(e) => setPayFrequency(e.target.value)}>
                    <option value="">Choose pay frequency</option>
                    {PAY_FREQUENCY_OPTIONS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="setup-actions">
                <button type="submit" className="primary" disabled={busy}>
                  {busy ? 'Saving…' : 'Save and continue'}
                </button>
              </div>
            </form>
          )}

          {step === 1 && (
            <form className="setup-step" onSubmit={nextFromBonus} noValidate>
              <h3>Expected bonuses</h3>
              <p className="muted small">Include any expected annual bonus, or enter 0 if you don’t receive bonuses.</p>
              <div className="terms-grid">
                <div className="field">
                  <label htmlFor={bonusId}>Expected annual bonus ($)</label>
                  <input
                    id={bonusId}
                    type="text"
                    inputMode="decimal"
                    value={bonusText}
                    placeholder="0"
                    onChange={(e) => setBonusText(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor={bonusMonthsId}>Months paid (optional)</label>
                  <input
                    id={bonusMonthsId}
                    type="text"
                    value={bonusMonthsText}
                    placeholder="e.g. 3, 12"
                    onChange={(e) => setBonusMonthsText(e.target.value)}
                  />
                  <span className="field-hint">Month numbers 1–12, e.g. 3 for March.</span>
                </div>
              </div>
              <div className="setup-actions">
                <button type="button" onClick={goBack} disabled={busy}>
                  Back
                </button>
                <button type="submit" className="primary" disabled={busy}>
                  {busy ? 'Saving…' : 'Save and continue'}
                </button>
              </div>
            </form>
          )}

          {step === 2 && (
            <div className="setup-step">
              <ManualAccountsManager
                accounts={accounts}
                onAdd={async (input) => {
                  const created = await api.addProfileAccount(input);
                  setAccounts((prev) => [...prev, created]);
                }}
                onUpdate={async (accountId, changes) => {
                  const updated = await api.updateProfileAccount(accountId, changes);
                  setAccounts((prev) => prev.map((a) => (a.id === accountId ? updated : a)));
                }}
                onDelete={async (accountId) => {
                  await api.deleteProfileAccount(accountId);
                  setAccounts((prev) => prev.filter((a) => a.id !== accountId));
                }}
              />
              <div className="setup-actions">
                <button type="button" onClick={goBack} disabled={busy}>
                  Back
                </button>
                <button type="button" className="primary" onClick={() => void nextFromAccounts()} disabled={busy}>
                  {busy ? 'Saving…' : 'Save and continue'}
                </button>
              </div>
            </div>
          )}

          {step === 3 && (
            <form className="setup-step" onSubmit={nextFromTax} noValidate>
              <h3>Tax location</h3>
              <p className="muted small">Pick your state to estimate state income tax from the built-in static tables, or enter your own rate override.</p>
              <TaxLocationFields
                taxState={taxState}
                overrideText={overrideText}
                overrideError={overrideParsed.error}
                onStateChange={setTaxState}
                onOverrideChange={setOverrideText}
              />
              <div className="setup-actions">
                <button type="button" onClick={goBack} disabled={busy}>
                  Back
                </button>
                <button type="submit" className="primary" disabled={busy}>
                  {busy ? 'Saving…' : 'Save and continue'}
                </button>
              </div>
            </form>
          )}

          {step === 4 && !finishing && (
            <div className="setup-step">
              <h3>Bank connections</h3>
              <p className="muted small">
                Connect your bank accounts through Plaid to pull balances, debts, and transactions automatically, or skip this step and connect a bank later from Profile.
              </p>

              <div className="row">
                <button
                  type="button"
                  disabled={!config?.plaid || busy}
                  title={config && !config.plaid ? 'Plaid is not configured on this server.' : undefined}
                  onClick={() => void startBankLink()}
                >
                  Connect a bank
                </button>
                {config && !config.plaid && <span className="muted small">Plaid is not configured on this server; you can link banks later.</span>}
              </div>

              {plaidBanks.length > 0 && (
                <ul className="profile-account-list">
                  {plaidBanks.map((c) => (
                    <li key={c.id} className="profile-account-row">
                      <div>
                        <span className="profile-account-name">{c.institutionName}</span>
                        <span className="muted small"> · {c.accounts.length} {c.accounts.length === 1 ? 'account' : 'accounts'}</span>
                      </div>
                      <span className="num muted small">
                        {formatCents(c.accounts.reduce((sum, a) => sum + (a.currentBalanceCents ?? 0), 0))}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              <div className="setup-actions">
                <button type="button" onClick={goBack} disabled={busy}>
                  Back
                </button>
                <button type="button" className="primary" onClick={() => void finishSetup()} disabled={busy}>
                  {config?.plaid ? 'Finish setup' : 'Skip for now'}
                </button>
              </div>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
