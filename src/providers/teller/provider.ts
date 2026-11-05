import type { NormalizedAccount, NormalizedDebtProfile, NormalizedTransaction, TransactionSyncResult } from '../../domain/types.js';
import type { DataProvider, ProviderCredentials } from '../types.js';
import type { TellerClient } from './client.js';
import { mapTellerAccount, mapTellerTransaction } from './mappers.js';

const PAGE_SIZE = 250;
/** Re-read this many days before the last sync to catch pending→posted and late edits. */
const LOOKBACK_DAYS = 30;

export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return isoDate(d);
}

export class TellerProvider implements DataProvider {
  readonly name = 'teller' as const;

  constructor(
    private readonly client: TellerClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async fetchAccounts({ accessToken }: ProviderCredentials): Promise<NormalizedAccount[]> {
    const accounts = await this.client.listAccounts(accessToken);
    return Promise.all(
      accounts.map(async (a) => {
        const balances = a.status === 'open' && a.links.balances != null ?await this.client.getBalances(accessToken, a.id) : null;
        return mapTellerAccount(a, balances);
      }),
    );
  }

  /**
   * Teller has no change feed, so each sync re-reads a trailing window and the caller
   * reconciles it. `cursor` is the date of the last successful sync; null = full history.
   */
  async syncTransactions({ accessToken }: ProviderCredentials, cursor: string | null, accounts: NormalizedAccount[]): Promise<TransactionSyncResult> {
    const windowStart = cursor ? addDays(cursor, -LOOKBACK_DAYS) : '1970-01-01';
    const eligible = accounts.filter((a) => a.supportsTransactions && !a.isClosed);
    const upserted: NormalizedTransaction[] = [];

    for (const account of eligible) {
      const tellerType = account.type === 'credit' ? 'credit' : 'depository';
      let fromId: string | undefined;
      // Page backwards (newest → oldest) until an empty page. We deliberately don't stop on
      // a short page: the window is treated as authoritative, so missing a page would
      // delete real transactions during reconciliation.
      for (;;) {
        const page = await this.client.listTransactions(accessToken, account.externalId, {
          count: PAGE_SIZE,
          from_id: fromId,
          start_date: cursor ? windowStart : undefined,
        });
        if (page.length === 0) break;
        for (const t of page) {
          if (t.date >= windowStart) upserted.push(mapTellerTransaction(t, tellerType));
        }
        fromId = page[page.length - 1]!.id;
      }
    }

    return {
      kind: 'window',
      upserted,
      windowStart,
      accountExternalIds: eligible.map((a) => a.externalId),
      nextCursor: isoDate(this.now()),
    };
  }

  /** Teller exposes balances only — APR, minimum payment and due date come from ManualDebtTerms. */
  async fetchDebtProfiles(): Promise<NormalizedDebtProfile[]> {
    return [];
  }

  async revoke({ accessToken }: ProviderCredentials, accountExternalIds: string[]): Promise<void> {
    for (const id of accountExternalIds) {
      try {
        await this.client.deleteAccount(accessToken, id);
      } catch (err) {
        const kind = (err as { kind?: string }).kind;
        if (kind !== 'disconnected' && kind !== 'reauth_required') throw err;
      }
    }
  }
}
