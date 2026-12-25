import { createContext, type CSSProperties, type ReactNode, useContext, useEffect, useId, useState } from 'react';
import { display, inputModeFor, type Kind, parseInput, type Range, toText } from './fields';

/**
 * Form controls for the simulation form. Each input keeps its own text, parses it on every change,
 * and reports parse errors to the page by a unique `name`, so the page can block submitting while
 * anything is invalid.
 */

export interface FormState {
  setError(name: string, message: string | null): void;
  errors: Readonly<Record<string, string>>;
  /** Set after a submit attempt, so untouched invalid fields (blank list cells) show their errors. */
  submitted: boolean;
  /** Changes when the answers on screen are replaced by newly loaded ones. */
  revision?: number;
  /** The saved answers are still loading, so nothing can be edited yet. */
  locked?: boolean;
}

export const FormCtx = createContext<FormState>({ setError() {}, errors: {}, submitted: false });

/**
 * Wraps the form's inputs. They keep their own text, so they are remounted when loaded answers
 * replace the ones on screen, and disabled until then so an edit can't start from old answers.
 */
export function FormFields({ children }: { children: ReactNode }) {
  const { revision, locked } = useContext(FormCtx);
  return (
    <fieldset key={revision} className="sim-fields" disabled={locked}>
      {children}
    </fieldset>
  );
}

/** Where a blank field's value comes from: the bank, transactions, terms typed on the Accounts tab, the member's profile, or a default. */
export type Source = 'bank' | 'transactions' | 'terms' | 'profile' | 'default';
const SOURCE_LABEL: Record<Source, string> = { bank: 'Bank', transactions: 'Detected', terms: 'Accounts tab', profile: 'Profile', default: 'Default' };

/** What the server will use when a field is left blank. */
export interface Fallback {
  source: Source;
  text: string;
}

export function fallback(source: Source, kind: Kind, value: unknown): Fallback | undefined {
  return value === null || value === undefined ? undefined : { source, text: display(kind, value) };
}

export const fallbackText = (f: Fallback | undefined) => (f ? `${SOURCE_LABEL[f.source]}: ${f.text}` : undefined);

/** Registers a validation message for as long as the field is on screen. */
function useFieldError(name: string, message: string | null) {
  const { setError } = useContext(FormCtx);
  useEffect(() => {
    setError(name, message);
  }, [name, message, setError]);
  useEffect(() => () => setError(name, null), [name, setError]);
}

interface InputProps<T> {
  /** Unique key for error tracking, e.g. "earners.u_alex.age". */
  name: string;
  label: ReactNode;
  /** Keep the label for screen readers only (repeated rows in a list). */
  hideLabel?: boolean;
  kind: Kind;
  value: T | null;
  onChange(value: T | null): void;
  fallback?: Fallback;
  /** Blank is not allowed: shown as "Required", and an error inside lists. */
  required?: boolean;
  /** Required answers the server checks; blank is allowed while drafting. */
  needed?: boolean;
  range?: Range;
  hint?: string;
}

export function TextField<T>({ name, label, hideLabel, kind, value, onChange, fallback: fb, required, needed, range, hint }: InputProps<T>) {
  const { submitted } = useContext(FormCtx);
  const [text, setText] = useState(() => toText(kind, value));
  const [touched, setTouched] = useState(false);
  const id = useId();

  const parsed = parseInput(kind, text, range);
  const error = 'error' in parsed ? parsed.error : required && parsed.value === null ? 'Required.' : null;
  useFieldError(name, error);
  const shown = error && (touched || submitted || text !== '') ? error : null;

  return (
    <div className="field">
      <label htmlFor={id} className={hideLabel ? 'sr-only' : undefined}>
        {label}
      </label>
      <input
        id={id}
        value={text}
        inputMode={inputModeFor(kind)}
        placeholder={fallbackText(fb) ?? (required || needed ? 'Required' : '')}
        aria-invalid={shown ? true : undefined}
        aria-describedby={shown ? `${id}-err` : hint ? `${id}-hint` : undefined}
        onBlur={() => setTouched(true)}
        onChange={(e) => {
          setText(e.target.value);
          const p = parseInput(kind, e.target.value, range);
          if ('value' in p) onChange(p.value as T | null);
        }}
      />
      {shown && (
        <span id={`${id}-err`} className="field-error">
          {shown}
        </span>
      )}
      {shown ? null : hint ? (
        <span id={`${id}-hint`} className="field-hint">
          {hint}
        </span>
      ) : (
        <span aria-hidden="true" />
      )}
    </div>
  );
}

export function ChoiceField<T extends string>({
  name,
  label,
  hideLabel,
  value,
  options,
  onChange,
  fallback: fb,
  needed,
  required,
}: {
  name: string;
  label: ReactNode;
  hideLabel?: boolean;
  value: T | null;
  options: ReadonlyArray<readonly [T, string]>;
  onChange(value: T | null): void;
  fallback?: Fallback;
  needed?: boolean;
  required?: boolean;
}) {
  const { submitted } = useContext(FormCtx);
  const error = required && value === null ? 'Required.' : null;
  useFieldError(name, error);
  const blank = fallbackText(fb) ?? (needed || required ? 'Required: choose one' : 'Not set');
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id} className={hideLabel ? 'sr-only' : undefined}>
        {label}
      </label>
      <select
        id={id}
        className={value === null ? 'is-placeholder' : undefined}
        value={value ?? ''}
        aria-invalid={error && submitted ? true : undefined}
        onChange={(e) => onChange(e.target.value === '' ? null : (e.target.value as T))}
      >
        <option value="">{blank}</option>
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
      {error && submitted ? <span className="field-error">{error}</span> : <span aria-hidden="true" />}
    </div>
  );
}

const YES_NO = [
  ['yes', 'Yes'],
  ['no', 'No'],
] as const;

export function BoolField({ name, label, value, onChange, fallback: fb }: { name: string; label: string; value: boolean | null; onChange(value: boolean | null): void; fallback?: Fallback }) {
  return (
    <ChoiceField
      name={name}
      label={label}
      value={value === null ? null : value ? 'yes' : 'no'}
      options={YES_NO}
      fallback={fb}
      onChange={(v) => onChange(v === null ? null : v === 'yes')}
    />
  );
}

// ─── Lists ────────────────────────────────────────────────────────────────────

export type Column<R> =
  | { key: keyof R & string; label: string; kind: Kind; range?: Range; optional?: boolean }
  | { key: keyof R & string; label: string; options: ReadonlyArray<readonly [string, string]>; optional?: boolean };

/**
 * A list of rows (bonus ratings, planned expenses, …). While `rows` is null the server uses
 * `fallbackRows` (detected from bank data or a default), shown read-only with a Customize button.
 */
export function ListEditor<R extends object>({
  name,
  legend,
  rows,
  fallbackRows,
  fallbackSource,
  describe,
  columns,
  newRow,
  onChange,
  hint,
  max,
}: {
  name: string;
  legend: string;
  rows: R[] | null;
  /** Most rows the server accepts; adding stops there. */
  max?: number;
  fallbackRows: R[];
  fallbackSource: Source;
  describe(row: R): string;
  columns: Array<Column<R>>;
  newRow(): R;
  onChange(rows: R[] | null): void;
  hint?: string;
}) {
  // Remount the inputs whenever rows are replaced wholesale (customize / reset).
  const [generation, setGeneration] = useState(0);
  const replace = (next: R[] | null) => {
    setGeneration((g) => g + 1);
    onChange(next);
  };
  const resetLabel = fallbackSource === 'default' ? 'Use defaults' : 'Use detected values';
  const sourcePill = fallbackSource === 'default' ? 'Default' : fallbackSource === 'transactions' ? 'Detected' : 'From bank';

  return (
    <fieldset className="list-editor">
      <legend className="list-title">{legend}</legend>
      {rows === null && (
        <div className="list-tools">
          {fallbackRows.length > 0 && <span className="pill">{sourcePill}</span>}
          <button type="button" className="compact" onClick={() => replace(fallbackRows.length ? structuredClone(fallbackRows) : [newRow()])}>
            {fallbackRows.length ? 'Customize' : 'Add'}
          </button>
        </div>
      )}
      {hint && <p className="list-hint">{hint}</p>}
      {rows === null ? (
        fallbackRows.length > 0 ? (
          <ul className="chips">
            {fallbackRows.map((r, i) => (
              <li key={i}>{describe(r)}</li>
            ))}
          </ul>
        ) : (
          <p className="list-empty">None yet.</p>
        )
      ) : (
        <>
          <div className="list-rows">
            {rows.map((row, i) => (
              <div className="list-row" key={`${generation}-${i}`} style={{ '--cols': columns.length } as CSSProperties}>
                {columns.map((c) => {
                  const cellName = `${name}.${i}.${c.key}`;
                  // Visible column labels on the first row only; every cell keeps a unique accessible name.
                  const cellLabel = (
                    <>
                      {c.label}
                      <span className="sr-only"> {i + 1}</span>
                    </>
                  );
                  const value = (row as Record<string, unknown>)[c.key] ?? null;
                  const set = (v: unknown) => onChange(rows.map((r, j) => (j === i ? { ...r, [c.key]: v } : r)));
                  return 'options' in c ? (
                    <ChoiceField key={c.key} name={cellName} label={cellLabel} hideLabel={i > 0} value={value as string | null} options={c.options} required={!c.optional} onChange={set} />
                  ) : (
                    <TextField key={c.key} name={cellName} label={cellLabel} hideLabel={i > 0} kind={c.kind} range={c.range} value={value} required={!c.optional} onChange={set} />
                  );
                })}
                <button type="button" className="compact list-row-remove" aria-label={`Remove ${legend.toLowerCase()} row ${i + 1}`} onClick={() => replace(rows.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </div>
            ))}
          </div>
          <div className="list-actions">
            <button type="button" className="compact" disabled={max !== undefined && rows.length >= max} onClick={() => onChange([...rows, newRow()])}>
              Add a row
            </button>
            {max !== undefined && rows.length >= max && <span className="list-hint">You can add up to {max}.</span>}
            <button type="button" className="link small" onClick={() => replace(null)}>
              {resetLabel}
            </button>
          </div>
        </>
      )}
    </fieldset>
  );
}

/** A card for one person, debt or topic. Children are usually `Subgroup`s. */
export function Group({ legend, children, note }: { legend: string; children: ReactNode; note?: ReactNode }) {
  return (
    <fieldset className="card sim-group">
      <legend>{legend}</legend>
      {note && <p className="sim-group-note">{note}</p>}
      {children}
    </fieldset>
  );
}

/** A titled block of aligned fields inside a Group. */
export function Subgroup({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className="sim-sub">
      {title && <h4>{title}</h4>}
      <div className="sim-grid">{children}</div>
    </div>
  );
}
