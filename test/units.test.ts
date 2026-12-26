import { execFileSync } from 'node:child_process';
import { Plaid } from 'plaid';
import { describe, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import { assertDisposableTestDb } from './globalSetup.js';
import { loadEnv } from '../src/config/env.js';
import { TokenCipher } from '../src/lib/crypto.js';
import { KeyedSerializer } from '../src/lib/keyedSerializer.js';
import { percentToBps, toCents } from '../src/lib/money.js';
import {
  headlineAprBps,
  mapPlaidAccount,
  mapPlaidCreditLiability,
  mapPlaidMortgage,
  mapPlaidStudentLoan,
  mapPlaidTransaction,
  toPlaidProviderError,
} from '../src/providers/plaid/mappers.js';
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

describe('Plaid mappers', () => {
  it('maps a Schwab brokerage account (legacy type) to investment, without transactions', () => {
    const a = mapPlaidAccount({
      account_id: 'a1',
      name: 'Individual Brokerage',
      official_name: null,
      mask: '0001',
      type: 'brokerage',
      subtype: 'brokerage',
      balances: { current: 10500.5, available: 2000, limit: null, iso_currency_code: 'USD', unofficial_currency_code: null },
    } as never);
    expect(a).toMatchObject({ type: 'investment', currentBalanceCents: 1050050, availableBalanceCents: 200000, supportsTransactions: false });
  });

  it('maps a credit card with balance owed and limit', () => {
    const a = mapPlaidAccount({
      account_id: 'a2',
      name: 'Quicksilver',
      official_name: 'Capital One Quicksilver',
      mask: '1234',
      type: 'credit',
      subtype: 'credit card',
      balances: { current: 1520.11, available: 3479.89, limit: 5000, iso_currency_code: 'USD', unofficial_currency_code: null },
    } as never);
    expect(a).toMatchObject({ type: 'credit', currentBalanceCents: 152011, creditLimitCents: 500000, supportsTransactions: true });
  });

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

  it('reads the savings APY Plaid sends on deposit balances', () => {
    const a = mapPlaidAccount({
      account_id: 'a3',
      name: 'High Yield Savings',
      official_name: null,
      mask: '7777',
      type: 'depository',
      subtype: 'savings',
      balances: { current: 5000, available: 5000, limit: null, iso_currency_code: 'USD', unofficial_currency_code: null },
      apy: 4.25,
    } as never);
    expect(a.apyBps).toBe(425);
    const noApy = mapPlaidAccount({
      account_id: 'a4', name: 'Checking', official_name: null, mask: null, type: 'depository', subtype: 'checking',
      balances: { current: 1, available: 1, limit: null, iso_currency_code: 'USD', unofficial_currency_code: null },
    } as never);
    expect(noApy.apyBps).toBeNull();
  });

  it('names the pending transaction a posted one replaces', () => {
    const posted = { transaction_id: 't2', account_id: 'a1', amount: 10, iso_currency_code: 'USD', date: '2026-10-15', name: 'CAFE', pending: false };
    expect(mapPlaidTransaction({ ...posted, pending_transaction_id: 't1' } as never)).toMatchObject({ externalId: 't2', pendingExternalId: 't1' });
    expect(mapPlaidTransaction({ ...posted, pending_transaction_id: null } as never).pendingExternalId).toBeNull();
  });

  it('keeps the detailed spending category alongside the primary one', () => {
    const t = mapPlaidTransaction({
      transaction_id: 't2', account_id: 'a1', amount: -2100, iso_currency_code: 'USD', date: '2026-10-15', name: 'ACME PAYROLL',
      merchant_name: null, pending: false, personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_WAGES' },
    } as never);
    expect(t).toMatchObject({ category: 'INCOME', categoryDetailed: 'INCOME_WAGES' });
  });

  it('keeps mortgage details the simulation needs (PMI, escrow, term, rate type)', () => {
    const p = mapPlaidMortgage({
      account_id: 'm1',
      interest_rate: { percentage: 6.125, type: 'fixed' },
      loan_term: '30 year',
      loan_type_description: 'conventional',
      origination_date: '2021-06-01',
      origination_principal_amount: 400000,
      maturity_date: '2051-06-01',
      has_pmi: true,
      has_prepayment_penalty: false,
      escrow_balance: 3200.5,
      current_late_fee: 0,
      past_due_amount: 0,
      next_monthly_payment: 2900,
      next_payment_due_date: '2026-12-01',
      last_payment_amount: 2900,
      last_payment_date: '2026-11-01',
      ytd_interest_paid: 19000,
      ytd_principal_paid: 4000,
    } as never);
    expect(p.isOverdue).toBe(false);
    expect(p.loanDetails).toEqual({
      kind: 'mortgage',
      rateType: 'fixed',
      loanTerm: '30 year',
      loanTypeDescription: 'conventional',
      originationDate: '2021-06-01',
      originationPrincipalCents: 40000000,
      maturityDate: '2051-06-01',
      hasPmi: true,
      hasPrepaymentPenalty: false,
      escrowBalanceCents: 320050,
      currentLateFeeCents: 0,
      ytdInterestPaidCents: 1900000,
    });
  });

  it('keeps student loan details the simulation needs (plan, status, PSLF)', () => {
    const p = mapPlaidStudentLoan({
      account_id: 's1',
      loan_name: 'Direct Consolidated Unsubsidized',
      guarantor: 'DEPT OF ED',
      interest_rate_percentage: 5.25,
      origination_date: '2015-08-01',
      origination_principal_amount: 30000,
      expected_payoff_date: '2035-08-01',
      outstanding_interest_amount: 120.4,
      ytd_interest_paid: 900,
      loan_status: { type: 'repayment', end_date: '2035-08-01' },
      repayment_plan: { type: 'income-driven repayment', description: 'SAVE' },
      pslf_status: { estimated_eligibility_date: '2029-01-01', payments_made: 60, payments_remaining: 60 },
      minimum_payment_amount: 210,
      next_payment_due_date: '2026-11-28',
      is_overdue: false,
    } as never);
    expect(p?.loanDetails).toEqual({
      kind: 'student',
      loanName: 'Direct Consolidated Unsubsidized',
      guarantor: 'DEPT OF ED',
      originationDate: '2015-08-01',
      originationPrincipalCents: 3000000,
      expectedPayoffDate: '2035-08-01',
      outstandingInterestCents: 12040,
      ytdInterestPaidCents: 90000,
      loanStatusType: 'repayment',
      loanStatusEndDate: '2035-08-01',
      repaymentPlanType: 'income-driven repayment',
      repaymentPlanDescription: 'SAVE',
      pslfPaymentsMade: 60,
      pslfPaymentsRemaining: 60,
      pslfEligibilityDate: '2029-01-01',
    });
  });

  it('credit cards carry no loan details', () => {
    const p = mapPlaidCreditLiability({ account_id: 'c1', aprs: [], minimum_payment_amount: 25 } as never);
    expect(p?.loanDetails).toBeNull();
  });

  it('classifies errors', () => {
    const err = (error_type: string, error_code: string) => new Plaid.BadRequestError({ error_type, error_code, error_message: 'm' } as Plaid.PlaidError);
    expect(toPlaidProviderError(err('ITEM_ERROR', 'ITEM_LOGIN_REQUIRED')).kind).toBe('reauth_required');
    expect(toPlaidProviderError(err('INVALID_INPUT', 'INVALID_ACCESS_TOKEN')).kind).toBe('disconnected');
    expect(toPlaidProviderError(err('RATE_LIMIT_EXCEEDED', 'TRANSACTIONS_LIMIT')).kind).toBe('rate_limited');
    expect(toPlaidProviderError(err('INSTITUTION_ERROR', 'INSTITUTION_DOWN')).kind).toBe('transient');
    expect(toPlaidProviderError(new Error('ECONNRESET')).kind).toBe('transient');
  });
});

describe('TZ', () => {
  const load = (TZ?: string) =>
    loadEnv({ DATABASE_URL: 'file:./x.db', APP_API_KEY: 'k'.repeat(32), TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), TZ });

  it('accepts a time zone name, or none', () => {
    expect(load('America/New_York').TZ).toBe('America/New_York');
    expect(load('UTC').TZ).toBe('UTC');
    expect(load('').TZ).toBeUndefined();
    expect(load().TZ).toBeUndefined();
  });

  // Node would quietly run in UTC.
  it('refuses a name Node does not know', () => expect(() => load('America/New_Yrok')).toThrow(/TZ: must be a time zone name/));
});

describe('PUBLIC_BASE_URL', () => {
  const load = (PUBLIC_BASE_URL?: string) =>
    loadEnv({ DATABASE_URL: 'file:./x.db', APP_API_KEY: 'k'.repeat(32), TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), PUBLIC_BASE_URL })
      .PUBLIC_BASE_URL;

  it.each([
    ['https://money.example', 'https://money.example'],
    ['https://money.example/', 'https://money.example'],
    ['https://money.example//', 'https://money.example'],
    ['https://money.example/app/', 'https://money.example/app'],
    ['http://localhost:3000/', 'http://localhost:3000'],
    ['HTTPS://Money.example', 'https://money.example'],
  ])('reads %s as %s', (value, expected) => expect(load(value)).toBe(expected));

  it('counts blank as unset', () => {
    expect(load()).toBeUndefined();
    expect(load('')).toBeUndefined();
    expect(load('  ')).toBeUndefined();
  });

  // Paths are added to the end, so a query or fragment would swallow them.
  it.each(['money.example', 'localhost:3000', 'ftp://money.example', 'https://', 'https://money.example/?a=1', 'https://money.example/#top'])(
    'refuses %s',
    (value) => expect(() => load(value)).toThrow(/PUBLIC_BASE_URL: must be an http:\/\/ or https:\/\/ address/),
  );
});

describe('nextDueDateFromDay', () => {
  const d = (s: string) => new Date(`${s}T12:00:00Z`);
  it('this month if not passed', () => expect(nextDueDateFromDay(25, d('2026-11-05'))).toBe('2026-11-25'));
  it('today counts', () => expect(nextDueDateFromDay(5, d('2026-11-05'))).toBe('2026-11-05'));
  it('next month if passed', () => expect(nextDueDateFromDay(1, d('2026-11-05'))).toBe('2026-12-01'));
  it('clamps short months', () => expect(nextDueDateFromDay(31, d('2027-02-10'))).toBe('2027-02-28'));
  it('rolls the year', () => expect(nextDueDateFromDay(3, d('2026-12-20'))).toBe('2027-01-03'));

  // Tests run in worker threads, where setting process.env.TZ does nothing, so this needs its own process.
  it('uses the local day, like the payment cycle, when UTC is a day ahead or behind', () => {
    const script = `
      const { nextDueDateFromDay } = await import(${JSON.stringify(new URL('../src/services/debtService.ts', import.meta.url).href)});
      const { paymentCycle } = await import(${JSON.stringify(new URL('../src/domain/debtPayments.ts', import.meta.url).href)});
      const { localIsoDay } = await import(${JSON.stringify(new URL('../src/domain/spending.ts', import.meta.url).href)});
      const now = new Date(process.env.TEST_NOW);
      const due = nextDueDateFromDay(23, now);
      console.log(JSON.stringify({ today: localIsoDay(now), due, cycleEnd: paymentCycle(due, localIsoDay(now)).end }));
    `;
    const at = (TZ: string, now: string) =>
      JSON.parse(
        execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
          env: { ...process.env, TZ, TEST_NOW: now },
          encoding: 'utf8',
        }),
      );
    // 8 pm on the 23rd in New York, already the 24th in UTC: still due today.
    expect(at('America/New_York', '2026-12-24T01:00:00Z')).toEqual({ today: '2026-12-23', due: '2026-12-23', cycleEnd: '2026-12-23' });
    // 5 am on the 24th in Tokyo, still the 23rd in UTC: due next month.
    expect(at('Asia/Tokyo', '2026-12-23T20:00:00Z')).toEqual({ today: '2026-12-24', due: '2027-01-23', cycleEnd: '2027-01-23' });
  });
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

describe('assertDisposableTestDb', () => {
  const tmp = tmpdir().replaceAll('\\', '/');
  it('accepts the per-run temp file', () => {
    expect(() => assertDisposableTestDb(`file:${tmp}/finance-app-test-1793914388500-6568.db`)).not.toThrow();
  });
  it.each([
    [undefined],
    ['file:./dev.db'],
    [`file:${tmp}/real.db`],
    [`file:${tmp}/nested/finance-app-test-1-2.db`],
  ])('refuses %s', (url) => {
    expect(() => assertDisposableTestDb(url)).toThrow();
  });
});
