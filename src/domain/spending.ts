const DAY_MS = 86_400_000;

export const TARGET_CADENCES = ['weekly', 'monthly'] as const;
export type TargetCadence = (typeof TARGET_CADENCES)[number];

/** Formats a Date as a local YYYY-MM-DD calendar string. */
export function localIsoDay(d: Date = new Date()): string {
  const year = String(d.getFullYear()).padStart(4, '0');
  return `${year}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Milliseconds at UTC midnight (plus `hour`) of year `y`, month `m` (1–12), day `d`. Unlike
 * `Date.UTC`, which reads years 0–99 as 1900–1999, every four-digit year means itself. Out-of-range
 * months and days roll over as with `Date.UTC`.
 */
export function utcDayMs(y: number, m: number, d: number, hour = 0): number {
  const t = new Date(0);
  t.setUTCFullYear(y, m - 1, d);
  t.setUTCHours(hour, 0, 0, 0);
  return t.getTime();
}

/** The UTC calendar day of `ms` as YYYY-MM-DD (years before 0 are written with a sign, e.g. -0001). */
function isoDayOfUtcMs(ms: number): string {
  const t = new Date(ms);
  const y = t.getUTCFullYear();
  const year = y < 0 ? `-${String(-y).padStart(4, '0')}` : String(y).padStart(4, '0');
  return `${year}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}

/** Convert a calendar day or a signed week bound at the given UTC hour. */
export function isoDayToUtcDate(iso: string, hour = 0): Date {
  const parts = /^(-?\d{4,})-(\d{2})-(\d{2})$/.exec(iso);
  if (!parts) return new Date(NaN);
  const [, year, month, day] = parts;
  return new Date(utcDayMs(Number(year), Number(month), Number(day), hour));
}

/**
 * True for a real calendar day written YYYY-MM-DD. Rejects strings that only look like one, such as
 * 2027-02-30 or 2026-13-01, which would otherwise sort between real days and land in the wrong period.
 */
export function isIsoCalendarDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  const t = new Date(utcDayMs(y, m, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** Case- and whitespace-insensitive key for a target name, used for uniqueness and category matching. */
export function targetNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/** Converts a weekly or monthly target amount into its monthly equivalent in integer cents. */
export function monthlyEquivalentCents(cadence: TargetCadence, amountCents: number): number {
  return cadence === 'weekly' ? Math.round((amountCents * 52) / 12) : amountCents;
}

/** Average month of a paycheck: weekly x52/12, biweekly x26/12, semi-monthly x2, monthly x1. */
export function paycheckMonthlyCents(payFrequency: string, netCents: number): number {
  switch (payFrequency) {
    case 'WEEKLY':
      return Math.round((netCents * 52) / 12);
    case 'BIWEEKLY':
      return Math.round((netCents * 26) / 12);
    case 'SEMI_MONTHLY':
      return netCents * 2;
    default:
      return netCents;
  }
}

/** Computes Sunday–Saturday week bounds and calendar month bounds for an ISO YYYY-MM-DD date. */
export function periodBounds(asOf: string): { weekStart: string; weekEnd: string; monthStart: string; monthEnd: string } {
  const [y, m, day] = asOf.split('-').map(Number) as [number, number, number];
  const utc = utcDayMs(y, m, day);
  const dow = new Date(utc).getUTCDay();
  const weekStartMs = utc - dow * DAY_MS;
  const weekEndMs = weekStartMs + 6 * DAY_MS;
  const lastDay = new Date(utcDayMs(y, m + 1, 0)).getUTCDate();
  const ym = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
  return {
    weekStart: isoDayOfUtcMs(weekStartMs),
    weekEnd: isoDayOfUtcMs(weekEndMs),
    monthStart: `${ym}-01`,
    monthEnd: `${ym}-${String(lastDay).padStart(2, '0')}`,
  };
}

type Bounds = ReturnType<typeof periodBounds>;

/** A target's current period and its spent, remaining and over figures (spending never goes below 0). */
export function targetPeriod(bounds: Bounds, cadence: TargetCadence, amountCents: number, rawSpentCents: number) {
  const weekly = cadence === 'weekly';
  const spentCents = Math.max(0, rawSpentCents);
  return {
    periodStart: weekly ? bounds.weekStart : bounds.monthStart,
    periodEnd: weekly ? bounds.weekEnd : bounds.monthEnd,
    spentCents,
    remainingCents: Math.max(0, amountCents - spentCents),
    overCents: Math.max(0, spentCents - amountCents),
  };
}

type Figure = 'amountCents' | 'spentCents' | 'remainingCents' | 'overCents';

/** Weekly, monthly and combined totals over the active targets on screen. */
export function spendingTotals(targets: ReadonlyArray<{ cadence: TargetCadence } & Record<Figure, number>>) {
  const sum = (key: Figure, cadence?: TargetCadence) =>
    targets.reduce((s, t) => (cadence === undefined || t.cadence === cadence ? s + t[key] : s), 0);
  return {
    weeklyTargetCents: sum('amountCents', 'weekly'),
    weeklySpentCents: sum('spentCents', 'weekly'),
    weeklyRemainingCents: sum('remainingCents', 'weekly'),
    weeklyOverCents: sum('overCents', 'weekly'),
    monthlyTargetCents: sum('amountCents', 'monthly'),
    monthlySpentCents: sum('spentCents', 'monthly'),
    monthlyRemainingCents: sum('remainingCents', 'monthly'),
    monthlyOverCents: sum('overCents', 'monthly'),
    totalSpentCents: sum('spentCents'),
    totalRemainingCents: sum('remainingCents'),
    totalOverCents: sum('overCents'),
  };
}
export type SpendingTotals = ReturnType<typeof spendingTotals>;

/**
 * A purchase must fit both the category's remaining period target and cash after the saved reserve.
 * With `remainingTargetCents` null (what is left can't be told) the verdict is always `incomplete`.
 */
export function canIBuy(amountCents: number, remainingTargetCents: number | null, availableCashCents: number) {
  const remainingTargetAfterCents = remainingTargetCents === null ? null : remainingTargetCents - amountCents;
  const cashBufferAfterCents = availableCashCents - amountCents;
  const verdict = remainingTargetAfterCents === null ? 'incomplete' : remainingTargetAfterCents < 0 ? 'over-target' : cashBufferAfterCents < 0 ? 'over-buffer' : 'yes';
  return { verdict, canAfford: verdict === 'yes', remainingTargetAfterCents, cashBufferAfterCents };
}

/** Take-home minus debt minimums and active targets' monthly equivalents, floored at 0. */
export function debtPaydownCapacity(takeHomeCents: number | null, minimumDebtPaymentsCents: number, activeTargetsMonthlyCents: number) {
  const available = takeHomeCents === null ? null : takeHomeCents - minimumDebtPaymentsCents - activeTargetsMonthlyCents;
  return {
    remainingDebtPaydownCapacityCents: available === null ? null : Math.max(0, available),
    overCommittedCents: Math.max(0, -(available ?? 0)),
  };
}
