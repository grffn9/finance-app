import { PlaidClient, PlaidEnvironment } from 'plaid';
import type { Env } from '../../config/env.js';

const ENVIRONMENTS = { sandbox: PlaidEnvironment.Sandbox, production: PlaidEnvironment.Production };

/** Every setting is given here, because the SDK fills a missing one from process.env or falls back to Production. */
export function createPlaidClient(env: Env): PlaidClient {
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET) throw new Error('Plaid is not configured');
  return new PlaidClient({
    environment: ENVIRONMENTS[env.PLAID_ENV],
    clientId: env.PLAID_CLIENT_ID,
    secret: env.PLAID_SECRET,
    version: '2020-09-14',
    timeoutInSeconds: 30,
    maxRetries: 0,
  });
}
