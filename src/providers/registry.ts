import { plaidEnabled, type Env } from '../config/env.js';
import type { ProviderName } from '../domain/types.js';
import { createPlaidClient } from './plaid/client.js';
import { PlaidProvider } from './plaid/provider.js';
import { PlaidWebhookVerifier } from './plaid/webhook.js';
import type { DataProvider } from './types.js';

export interface Providers {
  plaid?: PlaidProvider;
  plaidWebhooks?: PlaidWebhookVerifier;
  get(name: ProviderName): DataProvider;
}

export function createProviders(env: Env): Providers {
  const providers: Omit<Providers, 'get'> = {};
  if (plaidEnabled(env)) {
    const client = createPlaidClient(env);
    providers.plaid = new PlaidProvider(client, env);
    providers.plaidWebhooks = new PlaidWebhookVerifier(client);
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
