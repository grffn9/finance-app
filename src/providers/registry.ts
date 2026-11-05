import { plaidEnabled, tellerEnabled, type Env } from '../config/env.js';
import type { ProviderName } from '../domain/types.js';
import { createPlaidClient } from './plaid/client.js';
import { PlaidProvider } from './plaid/provider.js';
import { PlaidWebhookVerifier } from './plaid/webhook.js';
import { TellerClient } from './teller/client.js';
import { TellerProvider } from './teller/provider.js';
import type { DataProvider } from './types.js';

/**
 * Which aggregator to use for a given institution. Product decision, not a technical one,
 * so it lives in one obvious place. Unlisted institutions default to Plaid (widest coverage).
 *
 *  - Schwab → Plaid: Plaid has an OAuth integration with Schwab; Teller's coverage of
 *    brokerages is thin.
 *  - Capital One → Teller: cheaper to scale connections (development tier = 100 free real
 *    enrollments). Trade-off: no APR / min payment / due date, see ManualDebtTerms.
 */
const INSTITUTION_ROUTING: Array<{ match: RegExp; provider: ProviderName }> = [
  { match: /schwab/i, provider: 'plaid' },
  { match: /capital\s*one/i, provider: 'teller' },
];

export function providerForInstitution(institutionName: string): ProviderName {
  return INSTITUTION_ROUTING.find((r) => r.match.test(institutionName))?.provider ?? 'plaid';
}

export interface Providers {
  plaid?: PlaidProvider;
  plaidWebhooks?: PlaidWebhookVerifier;
  teller?: TellerProvider;
  get(name: ProviderName): DataProvider;
}

export function createProviders(env: Env): Providers {
  const providers: Omit<Providers, 'get'> = {};
  if (plaidEnabled(env)) {
    const client = createPlaidClient(env);
    providers.plaid = new PlaidProvider(client, env);
    providers.plaidWebhooks = new PlaidWebhookVerifier(client);
  }
  if (tellerEnabled(env)) {
    providers.teller = new TellerProvider(new TellerClient(env));
  }
  return {
    ...providers,
    get(name) {
      const p = providers[name];
      if (!p) throw new Error(`Provider "${name}" is not configured — check your .env`);
      return p;
    },
  };
}
