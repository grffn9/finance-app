import type { Account, Connection } from './types';

/** How many balances behind a total are unknown (so it counts them as $0), and how many are from an earlier sync. */
export interface BalanceGaps {
  missing: number;
  old: number;
}

/** The bank sent no balance in its last sync, so the one before it was kept. */
export function isOldBalance(a: Account, c: Pick<Connection, 'lastSyncedAt'>): boolean {
  return a.currentBalanceCents !== null && a.balanceAsOf !== null && c.lastSyncedAt !== null && Date.parse(a.balanceAsOf) < Date.parse(c.lastSyncedAt);
}

/** "1 balance missing, 2 out of date", or null when every balance is known and current. */
export function gapsText({ missing, old }: BalanceGaps): string | null {
  const balances = (n: number) => `${n} ${n === 1 ? 'balance' : 'balances'}`;
  const parts = [missing > 0 && `${balances(missing)} missing`, old > 0 && `${missing > 0 ? old : balances(old)} out of date`].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : null;
}
