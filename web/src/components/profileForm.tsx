import { type FormEvent, useId, useState } from 'react';
import { effectiveStateTaxBps, findStateTaxRate, STATE_TAX_RATES, stateTaxRateBps } from '../../../src/simulation/taxTables';
import { formatCents } from '../format';
import { formatPercent } from '../simulation/fields';
import {
  type AssetKind,
  type AssetSubtype,
  type ManualAssetAccount,
  type ManualAssetAccountChanges,
  type ManualAssetAccountInput,
  MAX_STORED_CENTS,
  type PayFrequency,
} from '../types';

export const PAY_FREQUENCY_OPTIONS: ReadonlyArray<readonly [PayFrequency, string]> = [
  ['MONTHLY', 'Monthly'],
  ['SEMI_MONTHLY', 'Twice a month (semi-monthly)'],
  ['BIWEEKLY', 'Every two weeks (biweekly)'],
  ['WEEKLY', 'Weekly'],
];

export const ASSET_KIND_OPTIONS: ReadonlyArray<readonly [AssetKind, string]> = [
  ['savings', 'Savings'],
  ['investment', 'Investment (Brokerage)'],
  ['retirement', 'Retirement (401(k) / IRA)'],
];

export const RETIREMENT_SUBTYPE_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['', 'Auto-detect from name'],
  ['traditional', 'Traditional (pre-tax)'],
  ['roth', 'Roth (after-tax)'],
  ['hsa', 'HSA'],
];

const KIND_LABEL: Record<AssetKind, string> = {
  savings: 'Savings',
  investment: 'Investment',
  retirement: 'Retirement',
};

const SUBTYPE_LABEL: Record<AssetSubtype, string> = {
  savings: 'Savings',
  taxable: 'Taxable',
  traditional: 'Traditional',
  roth: 'Roth',
  hsa: 'HSA',
};

const decimal = /^\d+(\.\d+)?$|^\.\d+$/;

export function centsToInput(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return '';
  return String(cents / 100);
}

export function bpsToInput(bps: number | null | undefined): string {
  if (bps === null || bps === undefined) return '';
  return String(Number((bps / 100).toFixed(2)));
}

export function monthsToInput(months: number[] | null | undefined): string {
  return months && months.length ? months.join(', ') : '';
}

export function parseDollarsInput(text: string): { value: number | null; error: string | null } {
  const clean = text.replace(/[$,\s]/g, '');
  if (!clean) return { value: null, error: null };
  if (!decimal.test(clean)) return { value: null, error: 'Enter a dollar amount.' };
  const cents = Math.round(Number(clean) * 100);
  if (!Number.isFinite(cents) || cents < 0) return { value: null, error: 'Must not be negative.' };
  if (cents > MAX_STORED_CENTS) return { value: null, error: `Must be at most ${formatCents(MAX_STORED_CENTS)}.` };
  return { value: cents, error: null };
}

export function parsePercentBpsInput(text: string): { value: number | null; error: string | null } {
  const clean = text.replace(/[%\s]/g, '');
  if (!clean) return { value: null, error: null };
  if (!decimal.test(clean)) return { value: null, error: 'Enter a percentage.' };
  const bps = Math.round(Number(clean) * 100);
  if (!Number.isFinite(bps) || bps < 0 || bps > 10_000) return { value: null, error: 'Must be between 0% and 100%.' };
  return { value: bps, error: null };
}

export function parseBonusMonthsInput(text: string): { value: number[]; error: string | null } {
  const t = text.trim();
  if (!t) return { value: [], error: null };
  const parts = t.split(/[,\s]+/).filter(Boolean).map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 1 || n > 12)) {
    return { value: [], error: 'List month numbers 1–12, e.g. 3, 12.' };
  }
  return { value: [...new Set(parts)].sort((a, b) => a - b), error: null };
}

/** Shared tax location + rate override fields used in both setup and Profile. */
export function TaxLocationFields({
  taxState,
  overrideText,
  overrideError,
  onStateChange,
  onOverrideChange,
}: {
  taxState: string;
  overrideText: string;
  overrideError: string | null;
  onStateChange: (code: string) => void;
  onOverrideChange: (text: string) => void;
}) {
  const stateId = useId();
  const overrideId = useId();
  const stateInfo = findStateTaxRate(taxState);
  const builtinBps = stateTaxRateBps(taxState);
  const parsedOverride = parsePercentBpsInput(overrideText);
  const overrideBps = parsedOverride.error ? null : parsedOverride.value;
  const effectiveBps = effectiveStateTaxBps(taxState, overrideBps);

  return (
    <div className="profile-tax-fields">
      <div className="terms-grid">
        <div className="field">
          <label htmlFor={stateId}>Tax location (state)</label>
          <select id={stateId} value={taxState} onChange={(e) => onStateChange(e.target.value)}>
            <option value="">Choose a state</option>
            {STATE_TAX_RATES.map((s) => (
              <option key={s.code} value={s.code}>
                {s.name} ({s.code})
              </option>
            ))}
          </select>
          <span className="field-hint">
            {stateInfo && builtinBps !== null
              ? `Built-in static rate for ${stateInfo.name}: ${formatPercent(builtinBps)}`
              : 'Select your state to use the built-in static rate table.'}
          </span>
        </div>

        <div className="field">
          <label htmlFor={overrideId}>Custom rate override (%)</label>
          <input
            id={overrideId}
            type="text"
            inputMode="decimal"
            value={overrideText}
            placeholder={builtinBps !== null ? `Built-in: ${formatPercent(builtinBps)}` : 'Leave blank for built-in rate'}
            aria-invalid={overrideError ? true : undefined}
            onChange={(e) => onOverrideChange(e.target.value)}
          />
          {overrideError ? (
            <span className="field-error">{overrideError}</span>
          ) : (
            <span className="field-hint">
              {overrideBps !== null
                ? `Your override (${formatPercent(overrideBps)}) overrides the built-in table.`
                : effectiveBps !== null
                  ? `Using built-in rate: ${formatPercent(effectiveBps)}`
                  : 'Optional: enter a percentage to override the static table.'}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/** Manages non-Plaid savings, investment, and retirement accounts in setup and Profile. */
export function ManualAccountsManager({
  accounts,
  onAdd,
  onUpdate,
  onDelete,
  onFormOpenChange,
  useModal = false,
}: {
  accounts: ManualAssetAccount[];
  onAdd: (account: ManualAssetAccountInput) => Promise<void>;
  onUpdate: (accountId: string, changes: ManualAssetAccountChanges) => Promise<void>;
  onDelete: (accountId: string) => Promise<void>;
  onFormOpenChange?: (open: boolean) => void;
  /** When true, opens Add/Edit inside a modal dialog so its Save button is unambiguous on Profile. */
  useModal?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ManualAssetAccount | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const openAdd = () => {
    setEditing(null);
    setAdding(true);
    onFormOpenChange?.(true);
  };

  const openEdit = (account: ManualAssetAccount) => {
    setAdding(false);
    setEditing(account);
    onFormOpenChange?.(true);
  };

  const closeForm = () => {
    setAdding(false);
    setEditing(null);
    onFormOpenChange?.(false);
  };

  async function remove(account: ManualAssetAccount) {
    setBusyId(account.id);
    try {
      await onDelete(account.id);
    } finally {
      setBusyId(null);
    }
  }

  const formNode = adding ? (
    <AccountForm
      title="Add non-Plaid account"
      initial={null}
      onSubmit={async (input) => {
        await onAdd(input);
        closeForm();
      }}
      onCancel={closeForm}
    />
  ) : editing ? (
    <AccountForm
      title={`Edit ${editing.name}`}
      initial={editing}
      onSubmit={async (input) => {
        await onUpdate(editing.id, input);
        closeForm();
      }}
      onCancel={closeForm}
    />
  ) : null;

  return (
    <div className="profile-accounts">
      <div className="section-title-row">
        <div>
          <h3>Savings, investment, and retirement accounts</h3>
          <p className="muted small">Non-Plaid balances (savings, brokerage, 401(k), IRA, HSA) included in your simulation.</p>
        </div>
        {!adding && !editing && (
          <button type="button" onClick={openAdd}>
            Add account
          </button>
        )}
      </div>

      {!useModal && formNode}

      {useModal && formNode && (
        <div className="sim-edit-overlay" role="dialog" aria-modal="true" aria-label={editing ? 'Edit non-Plaid account' : 'Add non-Plaid account'}>
          <div className="profile-modal card">{formNode}</div>
        </div>
      )}

      {accounts.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          No non-Plaid savings, investment, or retirement accounts added yet.
        </p>
      ) : (
        <ul className="profile-account-list">
          {accounts.map((a) => (
            <li key={a.id} className="profile-account-row">
              <div className="profile-account-info">
                <span className="profile-account-name">{a.name}</span>
                <span className="pill">
                  {KIND_LABEL[a.kind]}
                  {a.subtype ? ` · ${SUBTYPE_LABEL[a.subtype]}` : ''}
                </span>
              </div>
              <div className="row">
                <span className="num profile-account-balance">{formatCents(a.balanceCents)}</span>
                <button type="button" className="compact" onClick={() => openEdit(a)} disabled={busyId === a.id}>
                  Edit
                </button>
                <button type="button" className="compact danger" onClick={() => void remove(a)} disabled={busyId === a.id}>
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AccountForm({
  title,
  initial,
  onSubmit,
  onCancel,
}: {
  title: string;
  initial: ManualAssetAccount | null;
  onSubmit: (input: ManualAssetAccountInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [kind, setKind] = useState<AssetKind>(initial?.kind ?? 'savings');
  const [subtype, setSubtype] = useState<string>(initial?.subtype ?? '');
  const [balanceText, setBalanceText] = useState(initial ? centsToInput(initial.balanceCents) : '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const nameId = useId();
  const kindId = useId();
  const subtypeId = useId();
  const balanceId = useId();

  async function submit(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Enter an account name.');
      return;
    }
    const parsedBalance = parseDollarsInput(balanceText);
    if (parsedBalance.error) {
      setError(parsedBalance.error);
      return;
    }
    if (parsedBalance.value === null) {
      setError('Enter the current balance.');
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await onSubmit({
        name: trimmed,
        kind,
        subtype: kind === 'retirement' && subtype ? (subtype as AssetSubtype) : null,
        balanceCents: parsedBalance.value,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  return (
    <form aria-label={title} className="terms-form" onSubmit={submit} noValidate>
      <h4>{title}</h4>
      {error && (
        <p className="notice notice-bad" role="alert">
          {error}
        </p>
      )}
      <div className="terms-grid">
        <div className="field">
          <label htmlFor={nameId}>Account name</label>
          <input id={nameId} type="text" value={name} placeholder="e.g. Roth IRA" onChange={(e) => setName(e.target.value)} autoFocus />
        </div>
        <div className="field">
          <label htmlFor={kindId}>Account type</label>
          <select
            id={kindId}
            value={kind}
            onChange={(e) => {
              const next = e.target.value as AssetKind;
              setKind(next);
              if (next !== 'retirement') setSubtype('');
            }}
          >
            {ASSET_KIND_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        {kind === 'retirement' && (
          <div className="field">
            <label htmlFor={subtypeId}>Tax bucket</label>
            <select id={subtypeId} value={subtype} onChange={(e) => setSubtype(e.target.value)}>
              {RETIREMENT_SUBTYPE_OPTIONS.map(([value, label]) => (
                <option key={value || 'auto'} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field">
          <label htmlFor={balanceId}>Current balance ($)</label>
          <input id={balanceId} type="text" inputMode="decimal" value={balanceText} placeholder="0.00" onChange={(e) => setBalanceText(e.target.value)} />
        </div>
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save account'}
        </button>
        <button type="button" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </form>
  );
}
