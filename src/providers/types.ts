import type {
  Institution,
  NormalizedAccount,
  NormalizedDebtProfile,
  ProviderName,
  TransactionSyncResult,
} from '../domain/types.js';

export interface ProviderCredentials {
  accessToken: string;
  /** Plaid item_id. */
  externalId: string;
}

/**
 * Kept as an interface even with one provider: the sync engine and tests depend on this,
 * not on Plaid, so adding a second aggregator later doesn't touch them.
 */
export interface DataProvider {
  readonly name: ProviderName;
  fetchAccounts(creds: ProviderCredentials): Promise<NormalizedAccount[]>;
  syncTransactions(creds: ProviderCredentials, cursor: string | null): Promise<TransactionSyncResult>;
  /** Empty array when the institution has no structured debt data. */
  fetchDebtProfiles(creds: ProviderCredentials): Promise<NormalizedDebtProfile[]>;
  /**
   * When the provider last read this bank: the balances `fetchAccounts` brings next are at least this new. Null where the
   * provider can't say. Only sharpens the household plan, so it never throws and never takes long.
   */
  balancesReadAt?(creds: ProviderCredentials): Promise<Date | null>;
  /** Which bank this is, null where the provider can't say. For display only, so it never throws and never takes long. */
  lookUpInstitution?(creds: ProviderCredentials): Promise<Institution>;
  /** Revoke our access at the provider (frees the connection slot). */
  revoke(creds: ProviderCredentials): Promise<void>;
}

export type ProviderErrorKind =
  /** User must re-authenticate (Plaid Link update mode). */
  | 'reauth_required'
  /** Access is gone for good (revoked, item removed). Re-link from scratch. */
  | 'disconnected'
  | 'rate_limited'
  /** Institution or provider hiccup: retry later, don't bother the user. */
  | 'transient'
  /** Our bug or misconfiguration. */
  | 'fatal';

export class ProviderError extends Error {
  constructor(
    readonly provider: ProviderName,
    readonly kind: ProviderErrorKind,
    readonly code: string,
    message: string,
  ) {
    super(`[${provider}:${code}] ${message}`);
    this.name = 'ProviderError';
  }
}
