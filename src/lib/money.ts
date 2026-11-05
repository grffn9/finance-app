/**
 * Convert a provider amount to integer cents.
 *
 * Plaid sends JSON numbers (12.34). Decimal strings ("-12.34", e.g. from user input) are
 * parsed digit-by-digit so we never round-trip through binary floating point.
 */
export function toCents(value: string | number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Invalid amount: ${value}`);
    return Math.round(value * 100);
  }
  const match = /^\s*([+-])?(\d*)(?:\.(\d*))?\s*$/.exec(value);
  if (!match || (match[2] === '' && (match[3] ?? '') === '')) throw new Error(`Invalid amount: "${value}"`);
  const sign = match[1] === '-' ? -1 : 1;
  const whole = Number(match[2] || '0');
  const frac = (match[3] ?? '').padEnd(3, '0');
  // Round half away from zero on the third decimal (providers should never send one).
  const cents = Number(frac.slice(0, 2)) + (Number(frac[2]) >= 5 ? 1 : 0);
  const result = sign * (whole * 100 + cents);
  return result === 0 ? 0 : result; // normalize -0
}

export function toCentsOrNull(value: string | number | null | undefined): number | null {
  return value === null || value === undefined || value === '' ? null : toCents(value);
}

/** 24.99 (percent) -> 2499 (basis points). */
export function percentToBps(percent: number | null | undefined): number | null {
  return percent === null || percent === undefined ? null : Math.round(percent * 100);
}
