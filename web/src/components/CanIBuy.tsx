import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { localIsoDay } from '../../../src/domain/spending';
import { type Api, UnauthorizedError } from '../api';
import { formatCents } from '../format';
import type { CanIBuyResponse, CategoryTargetSummary, Scope } from '../types';
import { MAX_STORED_CENTS } from '../types';
import { parseDollarsInput } from './profileForm';

type Panel = 'check' | 'log' | null;

const VERDICT_TEXT: Record<string, string> = {
  yes: 'Yes, you can buy this. It fits within your target and your cash buffer.',
  'over-target': 'No, this is over your remaining target.',
  'over-buffer': 'No, this would take you below your cash buffer.',
  incomplete: 'Can’t say: only its owner can check this category, because some of its purchases may be private.',
};

function parseAmount(text: string): { cents: number } | { error: string } {
  const parsed = parseDollarsInput(text);
  if (parsed.error) return { error: parsed.error };
  if (parsed.value === null || parsed.value <= 0 || parsed.value > MAX_STORED_CENTS) return { error: 'Enter an amount greater than $0.00.' };
  return { cents: parsed.value };
}

/** "Can I buy this?" against a category's remaining target and the cash buffer, plus quick purchase logging. */
export function CanIBuy({ api, targets, scope, day, onLogged, onUnauthorized }: {
  api: Api;
  /** The member's own active targets: purchases can only be logged to these. */
  targets: CategoryTargetSummary[];
  scope: Scope;
  /** The local calendar day; a new one answers an open check again. */
  day: string;
  /** Called after a purchase is saved so the target totals can refresh. */
  onLogged: () => void;
  onUnauthorized: () => void;
}) {
  const ids = useId();
  const [panel, setPanel] = useState<Panel>(null);
  const [amountText, setAmountText] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [description, setDescription] = useState('');
  const [answer, setAnswer] = useState<CanIBuyResponse | null>(null);
  const [logged, setLogged] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const latestCheck = useRef(0);

  const selectedId = targets.some((t) => t.id === categoryId) ? categoryId : (targets[0]?.id ?? '');

  // Only an answer for the amount and category now in the form is shown or can be logged.
  const currentAmount = parseAmount(amountText);
  const shown = answer && !('error' in currentAmount) && answer.amountCents === currentAmount.cents && answer.categoryId === selectedId && answer.scope === scope ? answer : null;

  const open = (next: Panel) => {
    if (next !== 'check') latestCheck.current++;
    if (next !== panel) setAnswer(null);
    setPanel(next);
    setError(null);
    setLogged(null);
  };

  const fail = (err: unknown, fallback: string) => {
    if (err instanceof UnauthorizedError) onUnauthorized();
    else setError(err instanceof Error ? err.message : fallback);
  };

  const save = async (cents: number, text: string, targetId: string) => {
    setSaving(true);
    setError(null);
    try {
      const target = targets.find((t) => t.id === targetId);
      await api.createManualTransaction({ description: text, amountCents: cents, date: localIsoDay(), categoryTargetId: targetId });
      open(null);
      setLogged(`Logged ${text}: ${formatCents(cents)} in ${target?.name ?? 'the category'}.`);
      setAmountText('');
      setDescription('');
      onLogged();
    } catch (err) {
      fail(err, 'Could not log the purchase.');
    } finally {
      setSaving(false);
    }
  };

  const runCheck = async (cents: number, forId: string, speak: boolean) => {
    const ticket = ++latestCheck.current;
    if (speak) setError(null);
    try {
      const result = await api.canIBuy(cents, forId, scope, localIsoDay());
      if (ticket !== latestCheck.current) return;
      setAnswer(result);
      setError(null);
    } catch (err) {
      if (ticket === latestCheck.current && (speak || err instanceof UnauthorizedError)) fail(err, 'Could not check this purchase.');
    }
  };

  const check = async (e: FormEvent) => {
    e.preventDefault();
    setLogged(null);
    const amount = parseAmount(amountText);
    if ('error' in amount) return setError(amount.error);
    if (!selectedId) return setError('Choose a category.');
    await runCheck(amount.cents, selectedId, true);
  };

  // Answer as the amount or category changes, so the verdict is usually there before "Check" is pressed.
  useEffect(() => {
    if (panel !== 'check') return;
    const amount = parseAmount(amountText);
    if ('error' in amount || !selectedId) {
      setAnswer(null);
      return;
    }
    setAnswer(null); // yesterday's verdict must not outlive a check that fails
    void runCheck(amount.cents, selectedId, false);
    return () => { latestCheck.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel, amountText, selectedId, scope, day]);

  const logOnly = async (e: FormEvent) => {
    e.preventDefault();
    const amount = parseAmount(amountText);
    if ('error' in amount) return setError(amount.error);
    if (!description.trim()) return setError('Enter a description.');
    if (!selectedId) return setError('Choose a category.');
    await save(amount.cents, description.trim(), selectedId);
  };

  const categoryField = (
    <label>Category
      <select value={selectedId} onChange={(e) => setCategoryId(e.target.value)}>
        {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
    </label>
  );

  return (
    <section aria-labelledby={`${ids}-heading`} className="card can-i-buy">
      <h2 id={`${ids}-heading`}>Spending</h2>
      <div className="mobile-scope can-i-buy-nav">
        <button type="button" className={panel === 'check' ? 'primary' : ''} aria-expanded={panel === 'check'} onClick={() => open('check')}>Can I buy this?</button>
        <button type="button" className={panel === 'log' ? 'primary' : ''} aria-expanded={panel === 'log'} onClick={() => open('log')}>Log a purchase</button>
        {panel && <button type="button" onClick={() => open(null)}>Home</button>}
      </div>
      {targets.length === 0 && panel && <p className="muted">Add a category target on the desktop app first.</p>}
      {error && <p className="notice notice-bad" role="alert">{error}</p>}
      {logged && <p className="notice" role="status">{logged}</p>}
      {panel === 'check' && targets.length > 0 && (
        <form className="can-i-buy-form" onSubmit={(e) => void check(e)}>
          <label>Amount
            <input inputMode="decimal" value={amountText} onChange={(e) => setAmountText(e.target.value)} placeholder="0.00" />
          </label>
          {categoryField}
          <label>Description (optional)
            <input value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
          <button type="submit" className="primary">Check</button>
          {shown && (
            <div role="status" className="can-i-buy-answer">
              <p><strong>{VERDICT_TEXT[shown.verdict] ?? shown.verdict}</strong></p>
              {shown.remainingTargetAfterCents !== null && <p>Target left after: {formatCents(shown.remainingTargetAfterCents)}</p>}
              <p>Cash buffer after: {formatCents(shown.cashBufferAfterCents)}</p>
              <button type="button" className="primary" disabled={saving} onClick={() => void save(shown.amountCents, description.trim() || shown.categoryName, shown.categoryId)}>Log purchase</button>
            </div>
          )}
        </form>
      )}
      {panel === 'log' && targets.length > 0 && (
        <form className="can-i-buy-form" onSubmit={(e) => void logOnly(e)}>
          <label>Description
            <input value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
          <label>Amount
            <input inputMode="decimal" value={amountText} onChange={(e) => setAmountText(e.target.value)} placeholder="0.00" />
          </label>
          {categoryField}
          <button type="submit" className="primary" disabled={saving}>Save</button>
        </form>
      )}
    </section>
  );
}
