// A tiny stand-in for Plaid's HTTP API: one bank ("Acceptance Credit Union") whose accounts,
// balances and transactions a test changes between syncs. Implements only the endpoints the
// app calls through the official Plaid SDK.
import { createServer } from 'node:http';
import { freePort } from './app.mjs';

export const INSTITUTION = 'Acceptance Credit Union';

export async function startFakePlaid() {
  /** @type {Map<string, any>} account_id -> Plaid AccountBase (+ liability) */
  const accounts = new Map();
  /** Every transaction ever added, in order; the sync cursor is an index into this list. */
  const transactions = [];
  let nextId = 1;
  let calls = [];

  const state = {
    url: '',
    calls: () => calls,
    /**
     * @param {{ id: string, name: string, type: 'depository'|'credit'|'loan'|'investment', subtype?: string,
     *   balanceCents: number, limitCents?: number, aprPercent?: number, minimumPaymentCents?: number }} a
     */
    addAccount(a) {
      accounts.set(a.id, a);
    },
    setBalance(id, balanceCents) {
      accounts.get(id).balanceCents = balanceCents;
    },
    /**
     * @param {{ accountId: string, amountCents: number, date: string, name: string, merchant?: string,
     *   category?: string, detailed?: string }} t  amountCents > 0 = money out
     */
    addTransaction(t) {
      transactions.push({ id: `txn-${nextId++}`, ...t });
    },
    close: () => new Promise((r) => server.close(r)),
  };

  const plaidAccount = (a) => ({
    account_id: a.id,
    name: a.name,
    official_name: a.name,
    mask: a.id.slice(-4).padStart(4, '0'),
    type: a.type,
    subtype: a.subtype ?? null,
    balances: {
      current: a.balanceCents / 100,
      available: a.type === 'depository' ? a.balanceCents / 100 : null,
      limit: a.limitCents != null ? a.limitCents / 100 : null,
      iso_currency_code: 'USD',
      unofficial_currency_code: null,
    },
  });
  const plaidTxn = (t) => ({
    transaction_id: t.id,
    account_id: t.accountId,
    amount: t.amountCents / 100,
    iso_currency_code: 'USD',
    unofficial_currency_code: null,
    date: t.date,
    authorized_date: t.date,
    name: t.name,
    merchant_name: t.merchant ?? null,
    pending: false,
    payment_channel: 'other',
    personal_finance_category: t.category ? { primary: t.category, detailed: t.detailed ?? t.category, confidence_level: 'HIGH' } : null,
  });
  const item = { item_id: 'item-acceptance', institution_id: 'ins_acceptance', webhook: null, error: null, available_products: [], billed_products: ['transactions'], consent_expiration_time: null, update_type: 'background' };

  const routes = {
    '/link/token/create': () => ({ link_token: 'link-sandbox-acceptance', expiration: new Date(Date.now() + 3600_000).toISOString() }),
    '/item/public_token/exchange': () => ({ access_token: 'access-sandbox-acceptance', item_id: item.item_id }),
    '/item/get': () => ({ item, status: null }),
    '/institutions/get_by_id': () => ({ institution: { institution_id: item.institution_id, name: INSTITUTION, products: [], country_codes: ['US'], routing_numbers: [], oauth: false } }),
    '/accounts/get': () => ({ accounts: [...accounts.values()].map(plaidAccount), item }),
    '/accounts/balance/get': () => ({ accounts: [...accounts.values()].map(plaidAccount), item }),
    '/transactions/sync': (body) => {
      const from = Number(body.cursor || 0);
      return {
        added: transactions.slice(from).map(plaidTxn),
        modified: [],
        removed: [],
        next_cursor: String(transactions.length),
        has_more: false,
        accounts: [...accounts.values()].map(plaidAccount),
      };
    },
    '/liabilities/get': () => ({
      accounts: [...accounts.values()].map(plaidAccount),
      item,
      liabilities: {
        credit: [...accounts.values()]
          .filter((a) => a.type === 'credit')
          .map((a) => ({
            account_id: a.id,
            aprs: [{ apr_percentage: a.aprPercent ?? 20, apr_type: 'purchase_apr', balance_subject_to_apr: a.balanceCents / 100, interest_charge_amount: null }],
            is_overdue: false,
            last_payment_amount: null,
            last_payment_date: null,
            last_statement_issue_date: null,
            last_statement_balance: a.balanceCents / 100,
            minimum_payment_amount: (a.minimumPaymentCents ?? 2500) / 100,
            next_payment_due_date: null,
          })),
        mortgage: [],
        student: [],
      },
    }),
    '/item/remove': () => ({}),
  };

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      calls.push(path);
      const handler = routes[path];
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {}
      res.setHeader('content-type', 'application/json');
      if (!handler) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error_type: 'INVALID_REQUEST', error_code: 'UNKNOWN_FIELDS', error_message: `fake Plaid has no ${path}`, request_id: 'fake' }));
        return;
      }
      res.end(JSON.stringify({ request_id: 'fake', ...handler(body) }));
    });
  });
  const port = await freePort();
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  state.url = `http://127.0.0.1:${port}`;
  return state;
}

/** Links the fake bank to a user through the existing CLI/console API, which runs the first sync. */
export async function linkFakeBank(app, userId) {
  const res = await app.api('/api/link/plaid/exchange', {
    method: 'POST',
    body: JSON.stringify({ userId, publicToken: 'public-sandbox-acceptance' }),
  });
  if (res.status !== 200) throw new Error(`linking the fake bank failed: ${res.status} ${JSON.stringify(res.body)}\n${app.output}`);
  return res.body;
}

/** "Sync now" for every bank login a user has, through the existing CLI/console API. */
export async function syncNow(app, userId) {
  const { status, body } = await app.api(`/api/users/${userId}/connections`);
  if (status !== 200) throw new Error(`listing connections failed: ${status} ${JSON.stringify(body)}`);
  for (const c of body.filter((c) => c.provider === 'plaid')) {
    const res = await app.api(`/api/connections/${c.id}/sync`, { method: 'POST', body: JSON.stringify({ userId }) });
    if (res.status !== 200) throw new Error(`sync failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
}
