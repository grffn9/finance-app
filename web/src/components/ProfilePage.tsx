import { type FormEvent, useEffect, useId, useState } from 'react';
import { type Api, UnauthorizedError } from '../api';
import type { AppConfig, Connection, PayFrequency, ProfileData, SessionUser } from '../types';
import { PageHeader } from './chrome';
import { AccountsManager } from './AccountsManager';
import {
  bpsToInput,
  centsToInput,
  monthsToInput,
  PAY_FREQUENCY_OPTIONS,
  parseBonusMonthsInput,
  parseDollarsInput,
  parsePercentBpsInput,
  TaxLocationFields,
} from './profileForm';

export function ProfilePage({
  api,
  user,
  config,
  profileData,
  linkRevision = 0,
  onProfileChanged,
  onStartLink,
  onDebtsChanged,
  onError,
}: {
  api: Api;
  user: SessionUser;
  config: AppConfig | null;
  profileData: ProfileData;
  linkRevision?: number;
  /** Takes a change to the latest data, not a new copy: two requests can finish between renders. */
  onProfileChanged: (change: (prev: ProfileData) => ProfileData) => void;
  onStartLink: () => Promise<boolean> | void;
  /** A debt was added, changed or removed here; bumps `linkRevision`, which reloads the list. */
  onDebtsChanged: () => Promise<unknown>;
  onError: (err: unknown) => void;
}) {
  const { profile, accounts } = profileData;

  const [connections, setConnections] = useState<Connection[]>([]);
  const [incomeText, setIncomeText] = useState(() => centsToInput(profile.incomeCents));
  const [payFrequency, setPayFrequency] = useState<string>(() => profile.payFrequency ?? '');
  const [bonusText, setBonusText] = useState(() => centsToInput(profile.bonusCents));
  const [bonusMonthsText, setBonusMonthsText] = useState(() => monthsToInput(profile.bonusMonths));
  const [taxState, setTaxState] = useState(() => profile.taxState ?? '');
  const [overrideText, setOverrideText] = useState(() => bpsToInput(profile.taxRateOverrideBps));

  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [accountModalOpen, setAccountModalOpen] = useState(false);

  const incomeId = useId();
  const freqId = useId();
  const bonusId = useId();
  const bonusMonthsId = useId();

  useEffect(() => {
    let discarded = false;
    api.getConnections(user.id).then(
      (list) => !discarded && setConnections(list),
      (err: unknown) => !discarded && onError(err),
    );
    return () => {
      discarded = true;
    };
  }, [api, user.id, linkRevision, onError]);

  useEffect(() => {
    setIncomeText(centsToInput(profile.incomeCents));
    setPayFrequency(profile.payFrequency ?? '');
    setBonusText(centsToInput(profile.bonusCents));
    setBonusMonthsText(monthsToInput(profile.bonusMonths));
    setTaxState(profile.taxState ?? '');
    setOverrideText(bpsToInput(profile.taxRateOverrideBps));
  }, [profile]);

  const overrideParsed = parsePercentBpsInput(overrideText);

  async function saveProfile(e: FormEvent) {
    e.preventDefault();
    const parsedIncome = parseDollarsInput(incomeText);
    if (parsedIncome.error) return setFormError(parsedIncome.error);
    const parsedBonus = parseDollarsInput(bonusText);
    if (parsedBonus.error) return setFormError(parsedBonus.error);
    const parsedMonths = parseBonusMonthsInput(bonusMonthsText);
    if (parsedMonths.error) return setFormError(parsedMonths.error);
    const parsedOverride = parsePercentBpsInput(overrideText);
    if (parsedOverride.error) return setFormError(parsedOverride.error);

    setFormError(null);
    setSavedNotice(false);
    setSaving(true);
    try {
      const next = await api.saveProfile({
        incomeCents: parsedIncome.value,
        payFrequency: payFrequency ? (payFrequency as PayFrequency) : null,
        bonusCents: parsedBonus.value,
        bonusMonths: parsedMonths.value,
        taxState: taxState || null,
        taxRateOverrideBps: parsedOverride.value,
      });
      onProfileChanged(() => next);
      setSavedNotice(true);
    } catch (err) {
      if (err instanceof UnauthorizedError) onError(err);
      else setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="profile-page">
      <section aria-labelledby="profile-heading" aria-hidden={accountModalOpen || undefined} >
        <PageHeader
          title="Financial profile"
          id="profile-heading"
          description={`Private to ${user.displayName}. Pre-fills annual gross salary in Simulation and after-tax budget capacity on Spending.`}
        />

        {formError && (
          <div role="alert" className="notice notice-bad">
            <span>{formError}</span>
            <button type="button" className="link" onClick={() => setFormError(null)}>
              Dismiss
            </button>
          </div>
        )}
        {savedNotice && (
          <div role="status" className="notice notice-ok">
            Profile saved.
          </div>
        )}

        <form className="card profile-form" onSubmit={saveProfile} noValidate>
          <div className="terms-grid">
            <div className="field">
              <label htmlFor={incomeId}>Monthly gross income ($)</label>
              <input
                id={incomeId}
                type="text"
                inputMode="decimal"
                value={incomeText}
                placeholder="e.g. 6400"
                onChange={(e) => {
                  setSavedNotice(false);
                  setIncomeText(e.target.value);
                }}
              />
              <span className="field-hint">Pre-tax monthly pay.</span>
            </div>
            <div className="field">
              <label htmlFor={freqId}>Pay frequency</label>
              <select
                id={freqId}
                value={payFrequency}
                onChange={(e) => {
                  setSavedNotice(false);
                  setPayFrequency(e.target.value);
                }}
              >
                <option value="">Choose pay frequency</option>
                {PAY_FREQUENCY_OPTIONS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={bonusId}>Expected annual bonus ($)</label>
              <input
                id={bonusId}
                type="text"
                inputMode="decimal"
                value={bonusText}
                placeholder="0"
                onChange={(e) => {
                  setSavedNotice(false);
                  setBonusText(e.target.value);
                }}
              />
            </div>
            <div className="field">
              <label htmlFor={bonusMonthsId}>Bonus months</label>
              <input
                id={bonusMonthsId}
                type="text"
                value={bonusMonthsText}
                placeholder="e.g. 3, 12"
                onChange={(e) => {
                  setSavedNotice(false);
                  setBonusMonthsText(e.target.value);
                }}
              />
              <span className="field-hint">Month numbers 1–12.</span>
            </div>
          </div>

          <TaxLocationFields
            taxState={taxState}
            overrideText={overrideText}
            overrideError={overrideParsed.error}
            onStateChange={(code) => {
              setSavedNotice(false);
              setTaxState(code);
            }}
            onOverrideChange={(val) => {
              setSavedNotice(false);
              setOverrideText(val);
            }}
          />

          <div className="row">
            <button type="submit" className="primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save profile'}
            </button>
          </div>
        </form>
      </section>

      <div className="card">
        <AccountsManager
          api={api}
          user={user}
          config={config}
          connections={connections}
          assets={accounts}
          useModal
          onFormOpenChange={setAccountModalOpen}
          onConnect={() => void onStartLink()}
          onAssetsChange={(change) => onProfileChanged((prev) => ({ ...prev, accounts: change(prev.accounts) }))}
          onDebtsChange={onDebtsChanged}
          onError={onError}
        />
      </div>
    </div>
  );
}
