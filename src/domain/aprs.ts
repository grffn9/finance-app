import type { NormalizedApr } from './types.js';

/**
 * A card's balance split by the APR each part charges, from the per-balance APRs its bank reports
 * (`DebtProfile.aprsJson`). Pure, with no server imports.
 */
export interface AprBalance {
  aprBps: number;
  balanceCents: number;
}

/** Stored per-balance APRs. Anything that isn't a rate with a whole number of cents (or none) is left out. */
export function parseAprs(json: string | null | undefined): NormalizedApr[] {
  if (!json) return [];
  let stored: unknown;
  try {
    stored = JSON.parse(json);
  } catch {
    return [];
  }
  return Array.isArray(stored) ? stored.filter(isApr) : [];
}

function isApr(a: unknown): a is NormalizedApr {
  if (typeof a !== 'object' || a === null) return false;
  const { type, bps, balanceSubjectCents: cents } = a as Record<string, unknown>;
  return typeof type === 'string' && Number.isSafeInteger(bps) && (bps as number) >= 0 && (cents === null || Number.isSafeInteger(cents));
}

/**
 * Splits `balanceCents` by the reported balances, as the simulation does (`splitBalance` in
 * src/simulation/debts.ts). What they don't cover charges `aprBps`. Reported balances come from the
 * last statement, so they can add up to more than is owed now: then each is scaled down in
 * proportion. The parts always add up to the balance to the cent, with one part per rate.
 */
export function splitByApr(balanceCents: number, aprBps: number, aprs: readonly NormalizedApr[]): AprBalance[] {
  const reported = aprs.filter((a) => (a.balanceSubjectCents ?? 0) > 0);
  const total = reported.reduce((s, a) => s + a.balanceSubjectCents!, 0);
  const parts = new Map<number, number>();
  const add = (rate: number, cents: number) => {
    if (cents > 0) parts.set(rate, (parts.get(rate) ?? 0) + cents);
  };
  // Rounding the running total, not each part, is what keeps the parts adding up to the balance.
  const upTo = (reportedCents: number) => (total > balanceCents ? Math.round(balanceCents * (reportedCents / total)) : reportedCents);
  let seen = 0;
  for (const a of reported) {
    add(a.bps, upTo(seen + a.balanceSubjectCents!) - upTo(seen));
    seen += a.balanceSubjectCents!;
  }
  add(aprBps, balanceCents - upTo(seen));
  return [...parts].map(([rate, cents]) => ({ aprBps: rate, balanceCents: cents }));
}
