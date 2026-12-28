import { type FormEvent, useId, useState } from 'react';
import {
  type AccountCategory,
  assetCategory,
  describeLinked,
  duplicateWarnings,
  findLikelyDuplicate,
  type LinkedAccount,
  linkedAccounts,
  linkedCategory,
} from '../accountKinds';
import { type Api, UnauthorizedError } from '../api';
import { formatCents } from '../format';
import {
  type Account,
  type AppConfig,
  type AssetKind,
  type AssetSubtype,
  type Connection,
  MANUAL_PROVIDER,
  type ManualAssetAccount,
  type SessionUser,
} from '../types';
import { DEBT_KINDS, type DebtField, parseManualDebt } from './AddDebtForm';
import { FormInput } from './EditTermsForm';
import { Dialog } from './formDialog';
import { centsToInput, parseDollarsInput } from './profileForm';

const ASSET_KINDS: ReadonlyArray<readonly [AssetKind, string]> = [
  ['checking', 'Checking'],
  ['savings', 'Savings'],
  ['investment', 'Investment (Brokerage)'],
  ['retirement', 'Retirement (401(k), IRA)'],
];

const TAX_BUCKETS: ReadonlyArray<readonly [AssetSubtype | '', string]> = [
  ['', 'Auto-detect from name'],
  ['traditional', 'Traditional (pre-tax)'],
  ['roth', 'Roth (after-tax)'],
  ['hsa', 'HSA'],
];

const CATEGORY_LABEL: Partial<Record<AccountCategory, string>> = {
  checking: 'Checking',
  savings: 'Savings',
  taxable: 'Investment',
  traditional: 'Retirement · Traditional',
  roth: 'Retirement · Roth',
  hsa: 'HSA',
  credit: 'Credit card',
};

const DEBT_LABEL = new Map<string, string>(DEBT_KINDS);
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function accountLabel(a: Account): string {
  const category = linkedCategory(a);
  const label = category && CATEGORY_LABEL[category];
  if (label) return label;
  if (a.type !== 'loan') return capitalize(a.subtype ?? a.type);
  return DEBT_LABEL.get(a.subtype ?? '') ?? (a.subtype ? `${capitalize(a.subtype)} loan` : 'Loan');
}

/** What the form is open on: a new account, or one added by hand before. */
type Editing = { what: 'new' } | { what: 'asset'; asset: ManualAssetAccount } | { what: 'debt'; debt: Account };

/** One row of the "added by hand" list, whether it is money or a debt. */
interface ManualRow {
  id: string;
  name: string;
  balanceCents: number | null;
  label: string;
  category: AccountCategory | null;
  edit: Editing;
  remove: () => void;
}

/**
 * Every account a member has, in setup and on Profile: linked banks first (as many as they like), then
 * the ones no bank connection reports, added by hand. Money they have is kept with the profile; debts
 * are the same ones the Debts list shows.
 */
export function AccountsManager({
  api,
  user,
  config,
  connections,
  assets,
  onConnect,
  onAssetsChange,
  onDebtsChange,
  onError,
  onFormOpenChange,
  useModal = false,
}: {
  api: Api;
  user: SessionUser;
  config: AppConfig | null;
  /** The member's own connections, including the one holding debts added by hand. */
  connections: Connection[];
  assets: ManualAssetAccount[];
  onConnect: () => void;
  onAssetsChange: (change: (prev: ManualAssetAccount[]) => ManualAssetAccount[]) => void;
  /** Reloads `connections` after a debt was added, changed or removed. */
  onDebtsChange: () => Promise<unknown>;
  onError: (err: unknown) => void;
  onFormOpenChange?: (open: boolean) => void;
  /** Opens the form in a dialog, so its Save button isn't next to the page's own. */
  useModal?: boolean;
}) {
  const [editing, setEditing] = useState<Editing | null>(null);
  /** Accounts being removed. There can be several, since the other rows stay usable. */
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  /** The form is saving. No other account can be opened until it is done, or its result would land on that one's form. */
  const [saving, setSaving] = useState(false);
  const banksId = useId();
  const manualId = useId();

  const banks = connections.filter((c) => c.provider !== MANUAL_PROVIDER);
  const debts = connections.filter((c) => c.provider === MANUAL_PROVIDER).flatMap((c) => c.accounts.filter((a) => !a.isClosed));
  const linked = linkedAccounts(connections);

  const open = (next: Editing | null) => {
    setEditing(next);
    onFormOpenChange?.(next !== null);
  };

  async function remove(id: string, action: () => Promise<unknown>) {
    setRemoving((prev) => new Set(prev).add(id));
    try {
      await action();
    } catch (err) {
      onError(err);
    } finally {
      setRemoving((prev) => new Set([...prev].filter((x) => x !== id)));
    }
  }

  const removeAsset = (a: ManualAssetAccount) =>
    void remove(a.id, async () => {
      await api.deleteProfileAccount(a.id);
      onAssetsChange((prev) => prev.filter((x) => x.id !== a.id));
    });

  const removeDebt = (a: Account) => {
    if (!window.confirm(`Delete ${a.name}? It was added by hand, so its balance history goes too.`)) return;
    void remove(a.id, async () => {
      await api.deleteManualDebt(a.id, user.id);
      await onDebtsChange();
    });
  };

  async function saved(asset: ManualAssetAccount | null) {
    open(null);
    if (asset) {
      onAssetsChange((prev) => (prev.some((a) => a.id === asset.id) ? prev.map((a) => (a.id === asset.id ? asset : a)) : [...prev, asset]));
      return;
    }
    // The debt is saved by now: a failed refresh must not look like a failed save.
    await onDebtsChange().catch(onError);
  }

  const rows: ManualRow[] = [
    ...assets.map((a): ManualRow => {
      const category = assetCategory(a);
      return { ...a, category, label: CATEGORY_LABEL[category]!, edit: { what: 'asset', asset: a }, remove: () => removeAsset(a) };
    }),
    ...debts.map(
      (a): ManualRow => ({
        id: a.id,
        name: a.name,
        balanceCents: a.currentBalanceCents,
        category: linkedCategory(a),
        label: accountLabel(a),
        edit: { what: 'debt', debt: a },
        remove: () => removeDebt(a),
      }),
    ),
  ];

  const form = editing && (
    <ManualAccountForm
      key={formKey(editing)}
      api={api}
      user={user}
      editing={editing}
      linked={linked}
      saving={saving}
      onSavingChange={setSaving}
      onSaved={saved}
      onUnauthorized={onError}
      onCancel={() => open(null)}
    />
  );

  return (
    <div className="profile-accounts">
      <section className="profile-accounts" aria-labelledby={banksId} aria-hidden={(useModal && editing !== null) || undefined}>
        <div className="section-title-row">
          <div>
            <h3 id={banksId}>Your accounts</h3>
            <p className="muted small">
              Connect every bank, card issuer and brokerage you use. One sign-in brings in all the accounts you choose there: checking, savings,
              credit cards, loans, investments and retirement.
            </p>
          </div>
          <button
            type="button"
            disabled={!config?.plaid}
            title={config && !config.plaid ? 'Plaid is not configured on the server (PLAID_CLIENT_ID / PLAID_SECRET).' : undefined}
            onClick={onConnect}
          >
            {banks.length > 0 ? 'Connect another bank' : 'Connect a bank'}
          </button>
        </div>
        {config && !config.plaid && (
          <p className="muted small">Plaid is not configured on this server. You can add accounts by hand below and link banks later.</p>
        )}
        {banks.length === 0 && <p className="muted small">No banks connected yet.</p>}
        {banks.map((c) => (
          <LinkedBank key={c.id} bank={c} meId={user.id} />
        ))}
      </section>

      <section className="profile-accounts profile-accounts-manual" aria-labelledby={manualId}>
        <div className="section-title-row">
          <div>
            <h3 id={manualId}>Can’t find your bank or account?</h3>
            <p className="muted small">
              Add it by hand: checking, savings, investments, retirement, credit cards, loans or any other debt. You keep the balance up to date
              yourself. Skip accounts already listed above, or they’d be counted twice.
            </p>
          </div>
          {!editing && (
            <button type="button" onClick={() => open({ what: 'new' })} disabled={saving}>
              Add account by hand
            </button>
          )}
        </div>

        {form && !useModal && form}
        {form && useModal && (
          <Dialog label={formTitle(editing)} onClose={() => open(null)}>
            {form}
          </Dialog>
        )}

        {rows.length > 0 && (
          <ul className="profile-account-list" aria-label="Added by hand">
            {rows.map((r) => {
              const twin = r.category && findLikelyDuplicate({ name: r.name, category: r.category, balanceCents: r.balanceCents }, linked);
              return (
                <li key={r.id} className="profile-account-row">
                  <div className="profile-account-info">
                    <span className="profile-account-name">{r.name}</span>
                    <span className="pill">{r.label}</span>
                  </div>
                  <div className="row">
                    <span className="num profile-account-balance">{formatCents(r.balanceCents)}</span>
                    <button type="button" className="compact" aria-label={`Edit ${r.name}`} onClick={() => open(r.edit)} disabled={saving || removing.has(r.id)}>
                      Edit
                    </button>
                    <button type="button" className="compact danger" aria-label={`Remove ${r.name}`} onClick={r.remove} disabled={removing.has(r.id)}>
                      Remove
                    </button>
                  </div>
                  {twin && (
                    <p className="notice notice-warn small profile-account-warning">
                      This may be counted twice. It looks like {describeLinked(twin)}, which is linked. If it’s the same account, remove this one.
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

function LinkedBank({ bank, meId }: { bank: Connection; meId: string }) {
  const accounts = bank.accounts.filter((a) => !a.isClosed);
  return (
    <div role="group" aria-label={bank.institutionName}>
      <p className="profile-bank-name">
        {bank.institutionName}
        {bank.status !== 'active' && <span className="pill pill-warn">Needs attention on the Accounts tab</span>}
      </p>
      {accounts.length === 0 ? (
        <p className="muted small">No accounts yet. They appear after the first successful sync.</p>
      ) : (
        <ul className="profile-account-list">
          {accounts.map((a) => (
            <li key={a.id} className="profile-account-row">
              <div className="profile-account-info">
                <span className="profile-account-name">{a.name}</span>
                {a.mask && <span className="muted small">••{a.mask}</span>}
                <span className="pill">{accountLabel(a)}</span>
              </div>
              <span className="num profile-account-balance">{formatCents(a.currentBalanceCents, a.currency)}</span>
            </li>
          ))}
        </ul>
      )}
      {duplicateWarnings(bank, meId).map((text) => (
        <p key={text} className="notice notice-warn small">
          {text}
        </p>
      ))}
    </div>
  );
}

const formTitle = (e: Editing | null) =>
  e?.what === 'asset' ? `Edit ${e.asset.name}` : e?.what === 'debt' ? `Edit ${e.debt.name}` : 'Add account by hand';

/** One per account, so choosing another account starts the form again with that account's values. */
const formKey = (e: Editing) => (e.what === 'asset' ? `asset:${e.asset.id}` : e.what === 'debt' ? `debt:${e.debt.id}` : 'new');

const BLANK: Record<DebtField, string> = { name: '', balance: '', limit: '', apr: '', minimum: '', dueDay: '', paymentMatch: '' };
const DEBT_PREFIX = 'debt:';

function initialType(e: Editing): string {
  if (e.what === 'asset') return e.asset.kind;
  return e.what === 'debt' ? `${DEBT_PREFIX}${e.debt.subtype ?? 'other'}` : 'checking';
}

function initialValues(e: Editing): Record<DebtField, string> {
  if (e.what === 'asset') return { ...BLANK, name: e.asset.name, balance: centsToInput(e.asset.balanceCents) };
  if (e.what === 'debt') {
    return { ...BLANK, name: e.debt.name, balance: centsToInput(e.debt.currentBalanceCents), limit: centsToInput(e.debt.creditLimitCents) };
  }
  return BLANK;
}

function ManualAccountForm({
  api,
  user,
  editing,
  linked,
  saving,
  onSavingChange,
  onSaved,
  onUnauthorized,
  onCancel,
}: {
  api: Api;
  user: SessionUser;
  editing: Editing;
  linked: LinkedAccount[];
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  /** The saved money account, or null when a debt was saved. */
  onSaved: (asset: ManualAssetAccount | null) => Promise<void>;
  onUnauthorized: (err: UnauthorizedError) => void;
  onCancel: () => void;
}) {
  /** An AssetKind, or "debt:" and one of DEBT_KINDS. */
  const [type, setType] = useState(() => initialType(editing));
  const [subtype, setSubtype] = useState<AssetSubtype | ''>(editing.what === 'asset' ? (editing.asset.subtype ?? '') : '');
  const [values, setValues] = useState(() => initialValues(editing));
  const [errors, setErrors] = useState<Partial<Record<DebtField, string>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const id = useId();

  const debtKind = type.startsWith(DEBT_PREFIX) ? type.slice(DEBT_PREFIX.length) : null;
  const isCard = editing.what === 'debt' ? editing.debt.type === 'credit' : debtKind === 'credit card';
  const name = values.name.trim();
  const assetInput = { name, kind: type as AssetKind, subtype: type === 'retirement' && subtype ? subtype : null };
  const category: AccountCategory = debtKind === null ? assetCategory(assetInput) : isCard ? 'credit' : `loan:${debtKind}`;
  const twin = findLikelyDuplicate({ name, category, balanceCents: parseDollarsInput(values.balance).value }, linked);

  /** Undefined when the form has errors to fix first. */
  async function save(): Promise<ManualAssetAccount | null | undefined> {
    if (debtKind !== null) {
      const { debt, errors: found } = parseManualDebt(values, isCard ? 'credit card' : debtKind);
      setErrors(found);
      if (!debt) return undefined;
      onSavingChange(true);
      if (editing.what === 'debt') {
        const limit = isCard ? { creditLimitCents: debt.creditLimitCents ?? null } : {};
        // Sending a balance says it is right as of today, so a rename leaves it out.
        const balance = debt.balanceCents === editing.debt.currentBalanceCents ? {} : { balanceCents: debt.balanceCents };
        await api.updateManualDebt(editing.debt.id, user.id, { name: debt.name, ...balance, ...limit });
      } else {
        await api.addManualDebt(user.id, debt);
      }
      return null;
    }
    const balance = parseDollarsInput(values.balance);
    const found: typeof errors = {};
    if (!name) found.name = 'Enter an account name.';
    else if (name.length > 80) found.name = 'Keep the name to 80 characters or fewer.';
    if (balance.error) found.balance = balance.error;
    else if (balance.value === null) found.balance = 'Enter the current balance.';
    setErrors(found);
    if (Object.keys(found).length) return undefined;
    onSavingChange(true);
    const input = { ...assetInput, balanceCents: balance.value! };
    return editing.what === 'asset' ? api.updateProfileAccount(editing.asset.id, input) : api.addProfileAccount(input);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setFailure(null);
    try {
      const result = await save();
      if (result !== undefined) await onSaved(result);
    } catch (err) {
      if (err instanceof UnauthorizedError) return onUnauthorized(err);
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      onSavingChange(false);
    }
  }

  const input = (field: DebtField, label: string, more: { mode?: 'decimal' | 'numeric' | 'text'; placeholder?: string; autoFocus?: boolean } = {}) => (
    <FormInput
      id={`${id}-${field}`}
      label={label}
      value={values[field]}
      error={errors[field]}
      mode="decimal"
      {...more}
      onChange={(v) => setValues((x) => ({ ...x, [field]: v }))}
    />
  );

  return (
    <form aria-label={formTitle(editing)} className="terms-form" onSubmit={submit} noValidate>
      <h4 className="dialog-title">{formTitle(editing)}</h4>
      {failure && (
        <p className="notice notice-bad" role="alert">
          {failure}
        </p>
      )}
      <div className="terms-grid">
        {input('name', 'Account name', { mode: 'text', placeholder: debtKind === null ? 'e.g. Fidelity 401(k)' : 'e.g. Family loan', autoFocus: true })}
        {editing.what !== 'debt' && (
          <label className="field">
            <span>Account type</span>
            <select value={type} onChange={(e) => setType(e.target.value)}>
              <optgroup label="Money you have">
                {ASSET_KINDS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </optgroup>
              {editing.what === 'new' && (
                <optgroup label="Money you owe">
                  {DEBT_KINDS.map(([value, label]) => (
                    <option key={value} value={`${DEBT_PREFIX}${value}`}>
                      {label}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        )}
        {type === 'retirement' && (
          <label className="field">
            <span>Tax bucket</span>
            <select value={subtype} onChange={(e) => setSubtype(e.target.value as AssetSubtype | '')}>
              {TAX_BUCKETS.map(([value, label]) => (
                <option key={value || 'auto'} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        {input('balance', debtKind === null ? 'Current balance ($)' : 'Balance owed ($)', { placeholder: '0.00' })}
        {isCard && input('limit', 'Credit limit ($)')}
        {debtKind !== null && editing.what === 'new' && (
          <>
            {input('apr', 'APR (%)')}
            {input('minimum', 'Minimum payment ($)')}
            {input('dueDay', 'Due day of month', { mode: 'numeric' })}
          </>
        )}
      </div>
      {editing.what === 'debt' && (
        <p className="muted small">To change its APR, minimum payment or due day, use Edit in the Debts list on the Accounts tab.</p>
      )}
      {twin && (
        <p className="notice notice-warn small" role="status">
          This looks like {describeLinked(twin)}, which is already linked. Adding it by hand too would count it twice.
        </p>
      )}
      <div className="row dialog-actions">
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
