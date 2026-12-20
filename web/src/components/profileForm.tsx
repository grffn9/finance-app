import { useId } from 'react';
import { effectiveStateTaxBps, findStateTaxRate, STATE_TAX_RATES, stateTaxRateBps } from '../../../src/simulation/taxTables';
import { formatCents } from '../format';
import { formatPercent } from '../simulation/fields';
import { MAX_STORED_CENTS, type PayFrequency } from '../types';

export const PAY_FREQUENCY_OPTIONS: ReadonlyArray<readonly [PayFrequency, string]> = [
  ['MONTHLY', 'Monthly'],
  ['SEMI_MONTHLY', 'Twice a month (semi-monthly)'],
  ['BIWEEKLY', 'Every two weeks (biweekly)'],
  ['WEEKLY', 'Weekly'],
];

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
