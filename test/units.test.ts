import { generateKeyPairSync, createHmac, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TokenCipher } from '../src/lib/crypto.js';
import { KeyedSerializer } from '../src/lib/keyedSerializer.js';
import { percentToBps, toCents } from '../src/lib/money.js';
import { headlineAprBps, mapPlaidCreditLiability, mapPlaidTransaction, toPlaidProviderError } from '../src/providers/plaid/mappers.js';
import { providerForInstitution } from '../src/providers/registry.js';
import { toTellerProviderError } from '../src/providers/teller/client.js';
import { mapTellerAccount, mapTellerTransaction } from '../src/providers/teller/mappers.js';
import { parseEd25519PublicKey, verifyTellerEnrollment, verifyTellerWebhook } from '../src/providers/teller/signatures.js';
import { nextDueDateFromDay } from '../src/services/debtService.js';

describe('toCents', () => {
  it.each([
    ['12.34', 1234],
    ['-12.34', -1234],
    ['0.1', 10],
    ['.5', 50],
    ['100', 10000],
    ['-0.00', 0],
    ['1.005', 101],
    [12.34, 1234],
    [0.1 + 0.2, 30],
    [-1.01, -101],
  ])('%s → %d', (input, expected) => {
    expect(toCents(input)).toBe(expected);
  });

  it.each(['', 'abc', '1.2.3', '$5'])('rejects %j', (bad) => {
    expect(() => toCents(bad)).toThrow();
  });

  it('percentToBps', () => {
    expect(percentToBps(24.99)).toBe(2499);
    expect(percentToBps(null)).toBeNull();
  });
});

describe('TokenCipher', () => {
  const key = Buffer.alloc(32, 7).toString('base64');
  const cipher = new TokenCipher(key);

  it('round-trips', () => {
    const env = cipher.encrypt('access-sandbox-123', 'plaid:item_1');
    expect(env).not.toContain('access-sandbox-123');
    expect(cipher.decrypt(env, 'plaid:item_1')).toBe('access-sandbox-123');
  });

  it('uses a fresh IV each time', () => {
    expect(cipher.encrypt('x', 'a')).not.toBe(cipher.encrypt('x', 'a'));
  });

  it('refuses a ciphertext moved to another connection (AAD mismatch)', () => {
    const env = cipher.encrypt('secret', 'plaid:item_1');
    expect(() => cipher.decrypt(env, 'plaid:item_2')).toThrow();
  });

  it('detects tampering', () => {
    const [v, iv, tag, ct] = cipher.encrypt('secret', 'a').split('.');
    const flipped = Buffer.from(ct!, 'base64url');
    flipped[0]! ^= 1;
    expect(() => cipher.decrypt([v, iv, tag, flipped.toString('base64url')].join('.'), 'a')).toThrow();
  });
});

describe('Teller webhook signature', () => {
  const secret = 'whsec_test';
  const body = '{"id":"wh_1","type":"webhook.test","payload":{}}';
  const now = 1_700_000_000;
  const sig = (s: string, t = now) => createHmac('sha256', s).update(`${t}.${body}`).digest('hex');

  it('accepts a valid signature', () => {
    expect(verifyTellerWebhook(body, `t=${now},v1=${sig(secret)}`, [secret], now)).toBe(true);
  });

  it('accepts during rotation when only one v1 matches our secret', () => {
    expect(verifyTellerWebhook(body, `t=${now},v1=${sig('old')},v1=${sig(secret)}`, [secret], now)).toBe(true);
  });

  it('rejects a modified body', () => {
    expect(verifyTellerWebhook(body + ' ', `t=${now},v1=${sig(secret)}`, [secret], now)).toBe(false);
  });

  it('rejects replays older than 3 minutes', () => {
    expect(verifyTellerWebhook(body, `t=${now - 181},v1=${sig(secret, now - 181)}`, [secret], now)).toBe(false);
  });

  it('rejects when no secret is configured', () => {
    expect(verifyTellerWebhook(body, `t=${now},v1=${sig(secret)}`, [], now)).toBe(false);
  });
});

describe('Teller enrollment signature', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const proof = { nonce: 'n1', accessToken: 'token_abc', userId: 'usr_1', enrollmentId: 'enr_1', environment: 'sandbox' };
  const good = sign(null, Buffer.from('n1.token_abc.usr_1.enr_1.sandbox'), privateKey).toString('base64');

  it('verifies with a raw base64 public key', () => {
    expect(verifyTellerEnrollment({ ...proof, signatures: [good] }, parseEd25519PublicKey(raw))).toBe(true);
  });

  it('verifies with a PEM public key', () => {
    const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
    expect(verifyTellerEnrollment({ ...proof, signatures: [good] }, parseEd25519PublicKey(pem))).toBe(true);
  });

  it('rejects a swapped access token', () => {
    expect(verifyTellerEnrollment({ ...proof, accessToken: 'token_evil', signatures: [good] }, parseEd25519PublicKey(raw))).toBe(false);
  });
});

describe('Plaid mappers', () => {
  it('keeps Plaid sign convention (positive = outflow)', () => {
    const t = mapPlaidTransaction({
      transaction_id: 't1',
      account_id: 'a1',
      amount: 42.5,
      iso_currency_code: 'USD',
      date: '2026-10-01',
      name: 'COFFEE',
      merchant_name: 'Blue Bottle',
      pending: false,
      personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'x' },
    } as never);
    expect(t).toMatchObject({ amountCents: 4250, merchantName: 'Blue Bottle', category: 'FOOD_AND_DRINK' });
  });

  it('maps credit liabilities and picks purchase APR as headline', () => {
    const p = mapPlaidCreditLiability({
      account_id: 'a1',
      aprs: [
        { apr_type: 'cash_apr', apr_percentage: 29.99, balance_subject_to_apr: 0, interest_charge_amount: 0 },
        { apr_type: 'purchase_apr', apr_percentage: 22.49, balance_subject_to_apr: 1500.25, interest_charge_amount: 28 },
      ],
      is_overdue: false,
      last_payment_amount: 100,
      last_payment_date: '2026-10-10',
      last_statement_issue_date: '2026-10-01',
      last_statement_balance: 1500.25,
      minimum_payment_amount: 35,
      next_payment_due_date: '2026-11-25',
    } as never);
    expect(p).toMatchObject({ aprBps: 2249, minimumPaymentCents: 3500, nextPaymentDueDate: '2026-11-25', lastStatementBalanceCents: 150025 });
    expect(headlineAprBps([{ type: 'special', bps: 0, balanceSubjectCents: null }, { type: 'cash_apr', bps: 2999, balanceSubjectCents: null }])).toBe(2999);
  });

  it('classifies errors', () => {
    const err = (error_type: string, error_code: string) => ({ response: { data: { error_type, error_code, error_message: 'm' } } });
    expect(toPlaidProviderError(err('ITEM_ERROR', 'ITEM_LOGIN_REQUIRED')).kind).toBe('reauth_required');
    expect(toPlaidProviderError(err('INVALID_INPUT', 'INVALID_ACCESS_TOKEN')).kind).toBe('disconnected');
    expect(toPlaidProviderError(err('RATE_LIMIT_EXCEEDED', 'TRANSACTIONS_LIMIT')).kind).toBe('rate_limited');
    expect(toPlaidProviderError(err('INSTITUTION_ERROR', 'INSTITUTION_DOWN')).kind).toBe('transient');
    expect(toPlaidProviderError(new Error('ECONNRESET')).kind).toBe('transient');
  });
});

describe('Teller mappers', () => {
  const account = {
    id: 'acc_1',
    enrollment_id: 'enr_1',
    institution: { id: 'capital_one', name: 'Capital One' },
    name: 'Quicksilver',
    type: 'credit' as const,
    subtype: 'credit_card',
    currency: 'USD',
    last_four: '1234',
    status: 'open' as const,
    links: { self: '', balances: '', transactions: '' },
  };

  it('maps a credit card with ledger as amount owed', () => {
    const a = mapTellerAccount(account, { account_id: 'acc_1', ledger: '1520.11', available: '3479.89' });
    expect(a).toMatchObject({ type: 'credit', mask: '1234', currentBalanceCents: 152011, availableBalanceCents: 347989, supportsTransactions: true });
  });

  // Pins the ASSUMED convention (see TELLER_AMOUNT_SIGN). Update both if dev data disagrees.
  it('normalizes a purchase (Teller negative) to a positive outflow', () => {
    const t = mapTellerTransaction(
      { id: 'txn_1', account_id: 'acc_1', amount: '-25.00', date: '2026-10-02', description: 'GROCERY', status: 'posted', type: 'card_payment', running_balance: null },
      'credit',
    );
    expect(t.amountCents).toBe(2500);
  });

  it('classifies errors', () => {
    expect(toTellerProviderError(404, '{"error":{"code":"enrollment.disconnected.credentials_invalid","message":"x"}}').kind).toBe('reauth_required');
    expect(toTellerProviderError(403, '{"error":{"code":"forbidden","message":"x"}}').kind).toBe('disconnected');
    expect(toTellerProviderError(429, '').kind).toBe('rate_limited');
    expect(toTellerProviderError(502, '<html>').kind).toBe('transient');
    expect(toTellerProviderError(400, '{"error":{"code":"bad_request","message":"missing certificate"}}').kind).toBe('fatal');
  });
});

describe('routing', () => {
  it('routes per product decision', () => {
    expect(providerForInstitution('Charles Schwab')).toBe('plaid');
    expect(providerForInstitution('Capital One')).toBe('teller');
    expect(providerForInstitution('Chase')).toBe('plaid');
  });
});

describe('nextDueDateFromDay', () => {
  const d = (s: string) => new Date(`${s}T12:00:00Z`);
  it('this month if not passed', () => expect(nextDueDateFromDay(25, d('2026-11-05'))).toBe('2026-11-25'));
  it('today counts', () => expect(nextDueDateFromDay(5, d('2026-11-05'))).toBe('2026-11-05'));
  it('next month if passed', () => expect(nextDueDateFromDay(1, d('2026-11-05'))).toBe('2026-12-01'));
  it('clamps short months', () => expect(nextDueDateFromDay(31, d('2027-02-10'))).toBe('2027-02-28'));
  it('rolls the year', () => expect(nextDueDateFromDay(3, d('2026-12-20'))).toBe('2027-01-03'));
});

describe('KeyedSerializer', () => {
  it('never overlaps runs per key and coalesces bursts into one follow-up', async () => {
    const s = new KeyedSerializer();
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    const task = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      runs++;
      await new Promise((r) => setTimeout(r, 10));
      active--;
    };
    await Promise.all([s.run('k', task), s.run('k', task), s.run('k', task), s.run('k', task)]);
    expect(maxActive).toBe(1);
    expect(runs).toBe(2); // first + one coalesced follow-up
    await s.run('k', task);
    expect(runs).toBe(3);
  });

  it('a failed run does not poison the key', async () => {
    const s = new KeyedSerializer();
    await expect(s.run('k', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(s.run('k', async () => undefined)).resolves.toBeUndefined();
  });
});
