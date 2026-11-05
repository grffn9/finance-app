import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';
import type { Env } from '../../config/env.js';

export function createPlaidClient(env: Env): PlaidApi {
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET) throw new Error('Plaid is not configured');
  return new PlaidApi(
    new Configuration({
      basePath: PlaidEnvironments[env.PLAID_ENV],
      baseOptions: {
        headers: {
          'PLAID-CLIENT-ID': env.PLAID_CLIENT_ID,
          'PLAID-SECRET': env.PLAID_SECRET,
          'Plaid-Version': '2020-09-14',
        },
        timeout: 30_000,
      },
    }),
  );
}
