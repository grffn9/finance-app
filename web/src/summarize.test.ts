import { describe, expect, it } from 'vitest';
import { summarize } from './summarize';
import { account, connection, debt, debtsResponse } from './test/fixtures';

describe('summarize', () => {
  it('counts cash only from open checking and savings accounts', () => {
    const conns = [
      connection({
        accounts: [
          account({ id: 'a', currentBalanceCents: 100000 }),
          account({ id: 'b', currentBalanceCents: 50000, subtype: 'savings' }),
          account({ id: 'c', currentBalanceCents: 99999, isClosed: true }),
          account({ id: 'd', type: 'credit', currentBalanceCents: 70000 }),
          account({ id: 'e', type: 'investment', currentBalanceCents: 1000000 }),
          account({ id: 'f', currentBalanceCents: null }),
          account({ id: 'cd', subtype: 'cd', currentBalanceCents: 500000 }),
          account({ id: 'mm', subtype: 'money market', currentBalanceCents: 300000 }),
          account({ id: 'unknown', subtype: null, currentBalanceCents: 100000 }),
        ],
      }),
      connection({ id: 'other', accounts: [account({ id: 'g', currentBalanceCents: 2500 })] }),
    ];
    expect(summarize(conns, debtsResponse([])).cashCents).toBe(152500);
  });

  it('passes through total owed and sums known minimum payments', () => {
    const s = summarize([], debtsResponse([
      debt({ accountId: 'a', balanceOwedCents: 120000, minimumPaymentCents: 4000 }),
      debt({ accountId: 'b', balanceOwedCents: 50000, minimumPaymentCents: null, missing: ['minimumPayment'] }),
      debt({ accountId: 'c', balanceOwedCents: 30000, minimumPaymentCents: 2500 }),
    ]));
    expect(s.totalOwedCents).toBe(200000);
    expect(s.minimumDueCents).toBe(6500);
    expect(s.minimumMissingCount).toBe(1);
    expect(s.debtCount).toBe(3);
  });

  it('picks the earliest due date as the next payment', () => {
    const s = summarize([], debtsResponse([
      debt({ accountId: 'a', name: 'Venture', nextPaymentDueDate: '2026-11-20', minimumPaymentCents: 4000 }),
      debt({ accountId: 'b', name: 'Quicksilver', institutionName: 'Capital One', nextPaymentDueDate: '2026-11-15', minimumPaymentCents: 2500 }),
      debt({ accountId: 'c', name: 'Loan', nextPaymentDueDate: null }),
    ]));
    expect(s.nextDue).toEqual({ date: '2026-11-15', accountName: 'Quicksilver', institutionName: 'Capital One', minimumPaymentCents: 2500 });
  });

  it('has no next payment when no debt has a due date', () => {
    expect(summarize([], debtsResponse([debt({ nextPaymentDueDate: null })])).nextDue).toBeNull();
    expect(summarize([], debtsResponse([])).nextDue).toBeNull();
  });
});
