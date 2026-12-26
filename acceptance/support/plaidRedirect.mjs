// Preloaded into the server (node --import) by startApp({ fakePlaidUrl }): points the Plaid
// SDK's environments at the local fake bank in fakePlaid.mjs. No real Plaid account or keys.
import { PlaidEnvironment } from 'plaid';

const url = process.env.ACCEPTANCE_FAKE_PLAID_URL;
if (url) {
  for (const name of Object.keys(PlaidEnvironment)) PlaidEnvironment[name] = url;
}
