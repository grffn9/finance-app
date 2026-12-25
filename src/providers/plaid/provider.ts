import type { PlaidApi, RemovedTransaction, Transaction } from 'plaid';
import { CountryCode, Products } from 'plaid';
import type { Env } from '../../config/env.js';
import type { Institution, NormalizedAccount, NormalizedDebtProfile, TransactionSyncResult } from '../../domain/types.js';
import type { DataProvider, ProviderCredentials } from '../types.js';
import {
  mapPlaidAccount,
  mapPlaidCreditLiability,
  mapPlaidMortgage,
  mapPlaidStudentLoan,
  mapPlaidTransaction,
  plaidErrorBody,
  toPlaidProviderError,
} from './mappers.js';

/** Liabilities errors that just mean "this institution has no debt data", not failures. */
const NO_LIABILITIES_CODES = new Set(['PRODUCTS_NOT_SUPPORTED', 'NO_LIABILITY_ACCOUNTS', 'PRODUCT_NOT_ENABLED', 'ADDITIONAL_CONSENT_REQUIRED']);
const MAX_SYNC_RESTARTS = 3;
/** Per call, well under the client's default: a display name isn't worth a long wait, and a later sync asks again. */
const INSTITUTION_LOOKUP = { timeout: 5_000 };

export interface PlaidLinkTokenRequest {
  userId: string;
  /** Present for update mode (re-auth an existing Item). */
  accessToken?: string;
}

export class PlaidProvider implements DataProvider {
  readonly name = 'plaid' as const;

  constructor(
    private readonly client: PlaidApi,
    private readonly env: Env,
  ) {}

  // ─── Linking ────────────────────────────────────────────────────────────────

  async createLinkToken(req: PlaidLinkTokenRequest): Promise<string> {
    const webhook = this.env.PUBLIC_BASE_URL ? `${this.env.PUBLIC_BASE_URL}/webhooks/plaid` : undefined;
    try {
      const res = await this.client.linkTokenCreate({
        client_name: 'Household Finance',
        language: 'en',
        country_codes: [CountryCode.Us],
        user: { client_user_id: req.userId },
        webhook,
        redirect_uri: this.env.PLAID_REDIRECT_URI,
        ...(req.accessToken
          ? { access_token: req.accessToken } // update mode: products must be omitted
          : {
              products: this.env.PLAID_PRODUCTS as Products[],
              required_if_supported_products: this.env.PLAID_REQUIRED_IF_SUPPORTED_PRODUCTS as Products[],
              transactions: { days_requested: 730 },
            }),
      });
      return res.data.link_token;
    } catch (err) {
      throw toPlaidProviderError(err);
    }
  }

  /** The institution is null where Plaid can't say which one it is: only a failed exchange is an error. */
  async exchangePublicToken(publicToken: string): Promise<{ accessToken: string; itemId: string } & Institution> {
    try {
      const { data } = await this.client.itemPublicTokenExchange({ public_token: publicToken });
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
      const { item } = (await this.client.itemGet({ access_token: accessToken }, INSTITUTION_LOOKUP)).data;
      found.institutionId = item.institution_id ?? null;
      found.institutionName = item.institution_name ?? null;
      if (item.institution_id) {
        const inst = await this.client.institutionsGetById(
          { institution_id: item.institution_id, country_codes: [CountryCode.Us] },
          INSTITUTION_LOOKUP,
        );
        found.institutionName = inst.data.institution.name;
      }
    } catch {
      // Keep what was found before the failure.
    }
    return found;
  }

  // ─── DataProvider ───────────────────────────────────────────────────────────

  async fetchAccounts({ accessToken }: ProviderCredentials): Promise<NormalizedAccount[]> {
    try {
      // /accounts/get returns cached balances (free). Swap to accountsBalanceGet for
      // real-time balances if the product ever needs to-the-minute numbers (billed per call).
      const { data } = await this.client.accountsGet({ access_token: accessToken });
      return data.accounts.map(mapPlaidAccount);
    } catch (err) {
      throw toPlaidProviderError(err);
    }
  }

  async syncTransactions({ accessToken }: ProviderCredentials, cursor: string | null): Promise<TransactionSyncResult> {
    for (let attempt = 0; attempt <= MAX_SYNC_RESTARTS; attempt++) {
      const added: Transaction[] = [];
      const modified: Transaction[] = [];
      const removed: RemovedTransaction[] = [];
      let next = cursor ?? undefined;
      try {
        let hasMore = true;
        while (hasMore) {
          const { data } = await this.client.transactionsSync({ access_token: accessToken, cursor: next, count: 500 });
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
      const { data } = await this.client.liabilitiesGet({ access_token: accessToken });
      const l = data.liabilities;
      return [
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
      await this.client.itemRemove({ access_token: accessToken });
    } catch (err) {
      const e = toPlaidProviderError(err);
      if (e.kind !== 'disconnected') throw e; // already gone is fine
    }
  }
}
