import { Plaid, type PlaidClient } from 'plaid';
import type { Env } from '../../config/env.js';
import type { Institution, NormalizedAccount, NormalizedDebtProfile, TransactionSyncResult } from '../../domain/types.js';
import type { DataProvider, ProviderCredentials } from '../types.js';
import {
  mapPlaidAccount,
  mapPlaidCreditLiability,
  mapPlaidLineOfCredit,
  mapPlaidLoan,
  mapPlaidMortgage,
  mapPlaidStudentLoan,
  mapPlaidTransaction,
  plaidErrorBody,
  toPlaidProviderError,
} from './mappers.js';

/** Liabilities errors that just mean "this institution has no debt data", not failures. */
const NO_LIABILITIES_CODES = new Set(['PRODUCTS_NOT_SUPPORTED', 'NO_LIABILITY_ACCOUNTS', 'PRODUCT_NOT_ENABLED', 'ADDITIONAL_CONSENT_REQUIRED']);
const MAX_SYNC_RESTARTS = 3;
/** Per call, well under the client's default: neither a display name nor a balance's age is worth a long wait, and a later sync asks again. */
const QUICK_LOOKUP = { timeoutInSeconds: 5 };

export interface PlaidLinkTokenRequest {
  userId: string;
  /** Present for update mode (re-auth an existing Item). */
  accessToken?: string;
}

export class PlaidProvider implements DataProvider {
  readonly name = 'plaid' as const;

  constructor(
    private readonly client: PlaidClient,
    private readonly env: Env,
  ) {}

  // ─── Linking ────────────────────────────────────────────────────────────────

  async createLinkToken(req: PlaidLinkTokenRequest): Promise<string> {
    const webhook = this.env.PUBLIC_BASE_URL ? `${this.env.PUBLIC_BASE_URL}/webhooks/plaid` : undefined;
    try {
      const { link_token } = await this.client.link.createToken({
        client_name: 'Household Finance',
        language: 'en',
        country_codes: [Plaid.CountryCode.Us],
        user: { client_user_id: req.userId },
        webhook,
        redirect_uri: this.env.PLAID_REDIRECT_URI,
        ...(req.accessToken
          ? { access_token: req.accessToken } // update mode: products must be omitted
          : {
              products: this.env.PLAID_PRODUCTS as Plaid.Products[],
              required_if_supported_products: this.env.PLAID_REQUIRED_IF_SUPPORTED_PRODUCTS as Plaid.Products[],
              transactions: { days_requested: 730 },
            }),
      });
      return link_token;
    } catch (err) {
      throw toPlaidProviderError(err);
    }
  }

  /** The institution is null where Plaid can't say which one it is: only a failed exchange is an error. */
  async exchangePublicToken(publicToken: string): Promise<{ accessToken: string; itemId: string } & Institution> {
    try {
      const data = await this.client.item.exchangePublicToken({ public_token: publicToken });
      return { accessToken: data.access_token, itemId: data.item_id, ...(await this.lookUpInstitution({ accessToken: data.access_token })) };
    } catch (err) {
      throw toPlaidProviderError(err);
    }
  }

  /**
   * Never throws. While linking, the public token is spent by now, so failing here would lose the only
   * copy of the access token and leave the Item using a connection slot, all for a display name.
   */
  async lookUpInstitution({ accessToken }: Pick<ProviderCredentials, 'accessToken'>): Promise<Institution> {
    const found: Institution = { institutionId: null, institutionName: null };
    try {
      const { item } = await this.client.item.get({ access_token: accessToken }, QUICK_LOOKUP);
      found.institutionId = item.institution_id ?? null;
      found.institutionName = item.institution_name ?? null;
      if (item.institution_id) {
        const { institution } = await this.client.institutions.getById(
          { institution_id: item.institution_id, country_codes: [Plaid.CountryCode.Us] },
          QUICK_LOOKUP,
        );
        found.institutionName = institution.name;
      }
    } catch {
      // Keep what was found before the failure.
    }
    return found;
  }

  // ─── DataProvider ───────────────────────────────────────────────────────────

  async fetchAccounts({ accessToken }: ProviderCredentials): Promise<NormalizedAccount[]> {
    try {
      // /accounts/get returns cached balances (free). Swap to accounts.getBalance for
      // real-time balances if the product ever needs to-the-minute numbers (billed per call).
      const { accounts } = await this.client.accounts.get({ access_token: accessToken });
      return accounts.map(mapPlaidAccount);
    } catch (err) {
      throw toPlaidProviderError(err);
    }
  }

  /** Plaid keeps cached balances at least as new as its last transactions update. Free, unlike a real-time balance. */
  async balancesReadAt({ accessToken }: ProviderCredentials): Promise<Date | null> {
    try {
      const { status } = await this.client.item.get({ access_token: accessToken }, QUICK_LOOKUP);
      const readAt = new Date(status?.transactions?.last_successful_update ?? Number.NaN);
      return Number.isNaN(readAt.getTime()) ? null : readAt;
    } catch {
      return null; // A real problem with the bank shows in the calls that fetch its data.
    }
  }

  async syncTransactions({ accessToken }: ProviderCredentials, cursor: string | null): Promise<TransactionSyncResult> {
    for (let attempt = 0; attempt <= MAX_SYNC_RESTARTS; attempt++) {
      const added: Plaid.Transaction[] = [];
      const modified: Plaid.Transaction[] = [];
      const removed: Plaid.RemovedTransaction[] = [];
      let next = cursor ?? undefined;
      try {
        let hasMore = true;
        while (hasMore) {
          const data = await this.client.transactions.sync({ access_token: accessToken, cursor: next, count: 500 });
          added.push(...data.added);
          modified.push(...data.modified);
          removed.push(...data.removed);
          next = data.next_cursor;
          hasMore = data.has_more;
        }
        return {
          upserted: [...added, ...modified].map(mapPlaidTransaction),
          removedExternalIds: removed.map((r) => r.transaction_id).filter((id): id is string => Boolean(id)),
          nextCursor: next ?? '',
        };
      } catch (err) {
        // Plaid's documented recovery: discard the partial pages and restart from the
        // cursor we started with.
        if (plaidErrorBody(err)?.error_code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' && attempt < MAX_SYNC_RESTARTS) continue;
        throw toPlaidProviderError(err);
      }
    }
    throw new Error('unreachable');
  }

  async fetchDebtProfiles({ accessToken }: ProviderCredentials): Promise<NormalizedDebtProfile[]> {
    try {
      const { liabilities: l } = await this.client.liabilities.get({ access_token: accessToken });
      return [
        // First, because the last one stored wins: should a bank list a debt twice, its more detailed entry below is kept.
        ...(l.loan ?? []).map(mapPlaidLoan),
        ...(l.line_of_credit ?? []).map(mapPlaidLineOfCredit),
        ...(l.credit ?? []).map(mapPlaidCreditLiability),
        ...(l.mortgage ?? []).map(mapPlaidMortgage),
        ...(l.student ?? []).map(mapPlaidStudentLoan),
      ].filter((p): p is NormalizedDebtProfile => p !== null);
    } catch (err) {
      const code = plaidErrorBody(err)?.error_code;
      if (code && NO_LIABILITIES_CODES.has(code)) return [];
      throw toPlaidProviderError(err);
    }
  }

  async revoke({ accessToken }: ProviderCredentials): Promise<void> {
    try {
      await this.client.item.remove({ access_token: accessToken });
    } catch (err) {
      const e = toPlaidProviderError(err);
      if (e.kind !== 'disconnected') throw e; // already gone is fine
    }
  }
}
