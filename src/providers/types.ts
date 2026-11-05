import type {
  NormalizedAccount,
  NormalizedDebtProfile,
  ProviderName,
  TransactionSyncResult,
} from '../domain/types.js';

export interface ProviderCredentials {
  accessToken: string;
  /** Plaid item_id / Teller enrollment_id. */
  externalId: string;
}

export interface DataProvider {
  readonly name: ProviderName;
  fetchAccounts(creds: ProviderCredentials): Promise<NormalizedAccount[]>;
  syncTransactions(
    creds: ProviderCredentials,
    cursor: string | null,
    accounts: NormalizedAccount[],
  ): Promise<TransactionSyncResult>;
  /** Empty array when the provider/institution has no structured debt data. */
  fetchDebtProfiles(creds: ProviderCredentials): Promise<NormalizedDebtProfile[]>;
  /** Revoke our access at the provider (stops billing). */
  revoke(creds: ProviderCredentials, accountExternalIds: string[]): Promise<void>;
}

export type ProviderErrorKind =
  /** User must re-authenticate (Plaid update mode / Teller Connect with enrollmentId). */
  | 'reauth_required'
  /** Access is gone for good (revoked, item removed). Re-link from scratch. */
  | 'disconnected'
  | 'rate_limited'
  /** Institution or provider hiccup — retry later, don't bother the user. */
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
