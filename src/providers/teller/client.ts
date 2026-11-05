import { readFileSync } from 'node:fs';
import { Agent, request } from 'node:https';
import type { Env } from '../../config/env.js';
import { ProviderError, type ProviderErrorKind } from '../types.js';

const BASE_URL = 'https://api.teller.io';
const TIMEOUT_MS = 30_000;
const MAX_RETRIES = 3;

export interface TellerAccount {
  id: string;
  enrollment_id: string;
  institution: { id: string; name: string };
  name: string;
  type: 'depository' | 'credit';
  subtype: string;
  currency: string;
  last_four: string | null;
  status: 'open' | 'closed';
  links: { self: string; balances?: string; transactions?: string; details?: string };
}

export interface TellerBalances {
  account_id: string;
  ledger: string | null;
  available: string | null;
}

export interface TellerTransaction {
  id: string;
  account_id: string;
  amount: string;
  date: string;
  description: string;
  status: 'posted' | 'pending';
  type: string;
  running_balance: string | null;
  details?: {
    processing_status?: 'pending' | 'complete';
    category?: string | null;
    counterparty?: { name?: string | null; type?: string | null } | null;
  };
}

/**
 * Minimal Teller REST client.
 *
 * Teller authenticates the *application* with an mTLS client certificate (required outside
 * sandbox) and the *user* with the access token as the HTTP Basic username. Built on
 * node:https because the certificate has to ride on the TLS socket itself.
 */
export class TellerClient {
  private readonly agent: Agent;

  constructor(env: Env) {
    this.agent = new Agent({
      keepAlive: true,
      ...(env.TELLER_CERT_PATH && env.TELLER_KEY_PATH
        ? { cert: readFileSync(env.TELLER_CERT_PATH), key: readFileSync(env.TELLER_KEY_PATH) }
        : {}),
    });
  }

  listAccounts(token: string) {
    return this.call<TellerAccount[]>('GET', '/accounts', token);
  }

  getBalances(token: string, accountId: string) {
    return this.call<TellerBalances>('GET', `/accounts/${encodeURIComponent(accountId)}/balances`, token);
  }

  listTransactions(token: string, accountId: string, query: { count?: number; from_id?: string; start_date?: string }) {
    const qs = new URLSearchParams(
      Object.entries(query)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, String(v)]),
    );
    return this.call<TellerTransaction[]>('GET', `/accounts/${encodeURIComponent(accountId)}/transactions?${qs}`, token);
  }

  deleteAccount(token: string, accountId: string) {
    return this.call<void>('DELETE', `/accounts/${encodeURIComponent(accountId)}`, token);
  }

  private async call<T>(method: string, path: string, token: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(method, path, token);
      } catch (err) {
        const retryable = err instanceof ProviderError && (err.kind === 'transient' || err.kind === 'rate_limited');
        if (!retryable || attempt >= MAX_RETRIES) throw err;
        const backoff = 500 * 2 ** attempt + Math.random() * 250;
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }

  private once<T>(method: string, path: string, token: string): Promise<T> {
    const url = new URL(path, BASE_URL);
    return new Promise<T>((resolve, reject) => {
      const req = request(
        url,
        {
          method,
          agent: this.agent,
          timeout: TIMEOUT_MS,
          headers: {
            Authorization: `Basic ${Buffer.from(`${token}:`).toString('base64')}`,
            Accept: 'application/json',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const text = Buffer.concat(chunks).toString('utf8');
            if (status >= 200 && status < 300) {
              resolve((text ? JSON.parse(text) : undefined) as T);
            } else {
              reject(toTellerProviderError(status, text));
            }
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('Teller request timed out')));
      req.on('error', (e) => reject(new ProviderError('teller', 'transient', 'NETWORK', e.message)));
      req.end();
    });
  }
}

export function toTellerProviderError(status: number, body: string): ProviderError {
  let code = `http_${status}`;
  let message = body.slice(0, 500);
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string; message?: string } };
    code = parsed.error?.code ?? code;
    message = parsed.error?.message ?? message;
  } catch {
    // non-JSON body; keep raw text
  }

  let kind: ProviderErrorKind;
  if (code.startsWith('enrollment.disconnected')) kind = 'reauth_required';
  else if (status === 403 || status === 410) kind = 'disconnected'; // token revoked / account closed
  else if (status === 429) kind = 'rate_limited';
  else if (status >= 500) kind = 'transient';
  else kind = 'fatal'; // 400 (often: missing/invalid client cert), 401, 404, 422
  return new ProviderError('teller', kind, code, message);
}
