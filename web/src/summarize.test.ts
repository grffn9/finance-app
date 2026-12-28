import { describe, expect, it } from 'vitest';
import { summarize } from './summarize';
import { account, connection, debt, debtsResponse } from './test/fixtures';
import type { ManualAssetAccount } from './types';

describe('summarize', () => {
  it('counts the balances each total is missing, and those from before the last sync', () => {
    const old = { balanceAsOf: '2026-11-04T12:00:00.000Z' };
    const conns = [
      connection({
        accounts: [
          account({ id: 'a' }),
          account({ id: 'b', currentBalanceCents: null }),
          account({ id: 'c', subtype: 'savings', ...old }),
          account({ id: 'd', type: 'investment', subtype: 'roth', currentBalanceCents: null }),
          account({ id: 'gone', currentBalanceCents: null, isClosed: true }),
          account({ id: 'card', type: 'credit', subtype: 'credit card', ...old }),
        ],
      }),
      connection({ id: 'never', lastSyncedAt: null, accounts: [account({ id: 'e', ...old })] }),
    ];
    const debts = debtsResponse([
      debt({ accountId: 'card' }),
      debt({ accountId: 'loan', balanceOwedCents: null }),
      debt({ accountId: 'cosigned', balanceOwedCents: null, responsibility: { paidBy: 'Sam' } }),
    ]);
    expect(summarize(conns, debts).gaps).toEqual({ owed: { missing: 1, old: 1 }, cash: { missing: 1, old: 1 }, held: { missing: 1, old: 1 } });
  });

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

  it('counts a cash management account as cash, not as savings or investments', () => {
    const cma = (over: Parameters<typeof account>[0]) => connection({ accounts: [account({ subtype: 'cash management', currentBalanceCents: 800000, ...over })] });
    expect(summarize([cma({})], debtsResponse([]))).toMatchObject({ cashCents: 800000, savingsCents: 0, investmentsCents: 0, retirementCents: 0 });
    expect(summarize([cma({ isClosed: true })], debtsResponse([])).cashCents).toBe(0);
  });

  it('totals savings, investments and retirement, with the accounts added by hand', () => {
    const conns = [
      connection({
        accounts: [
          account({ id: 'chk', currentBalanceCents: 100000 }),
          account({ id: 'sav', subtype: 'savings', currentBalanceCents: 50000 }),
          account({ id: 'cd', subtype: 'cd', currentBalanceCents: 20000 }),
          account({ id: 'brk', type: 'investment', subtype: 'brokerage', currentBalanceCents: 300000 }),
          account({ id: 'roth', type: 'investment', subtype: 'roth', currentBalanceCents: 400000 }),
          account({ id: 'gone', type: 'investment', subtype: 'roth', currentBalanceCents: 999999, isClosed: true }),
          account({ id: 'card', type: 'credit', subtype: 'credit card', currentBalanceCents: 70000 }),
        ],
      }),
    ];
    const byHand = (id: string, kind: ManualAssetAccount['kind'], balanceCents: number): ManualAssetAccount => ({
      id, kind, balanceCents, userId: 'u_alex', name: id, subtype: null, createdAt: '', updatedAt: '',
    });
    const s = summarize(conns, debtsResponse([]), [byHand('cu', 'checking', 1000), byHand('jar', 'savings', 2000), byHand('work', 'retirement', 3000)]);
    expect(s).toMatchObject({ cashCents: 153000, savingsCents: 72000, investmentsCents: 300000, retirementCents: 403000 });
  });

  it('leaves accounts in another currency out of every total', () => {
    const inEach = (currency: string | null | undefined, id: string) => [
      account({ id: `${id}-chk`, currency, currentBalanceCents: 100000 }),
      account({ id: `${id}-sav`, currency, subtype: 'savings', currentBalanceCents: 100000 }),
      account({ id: `${id}-brk`, currency, type: 'investment', subtype: 'brokerage', currentBalanceCents: 100000 }),
      account({ id: `${id}-roth`, currency, type: 'investment', subtype: 'roth', currentBalanceCents: 100000 }),
    ];
    // No currency (an older server) is US dollars.
    const conns = [connection({ accounts: [...inEach('USD', 'a'), ...inEach('CAD', 'b'), ...inEach(null, 'c'), ...inEach(undefined, 'd')] })];
    expect(summarize(conns, debtsResponse([]))).toMatchObject({ cashCents: 600000, savingsCents: 300000, investmentsCents: 300000, retirementCents: 300000 });
  });

  it('leaves debts in another currency out of the minimums and count, but not the next payment', () => {
    const s = summarize([], debtsResponse([
      debt({ accountId: 'a', currency: 'USD', balanceOwedCents: 120000, minimumPaymentCents: 4000, nextPaymentDueDate: '2026-11-20' }),
      debt({ accountId: 'b', currency: 'CAD', name: 'Maple Card', balanceOwedCents: 90000, minimumPaymentCents: 3000, nextPaymentDueDate: '2026-11-10' }),
      debt({ accountId: 'c', currency: 'CAD', balanceOwedCents: 90000, minimumPaymentCents: null, nextPaymentDueDate: null }),
    ]));
    expect(s).toMatchObject({ totalOwedCents: 120000, debtCount: 1, minimumDueCents: 4000, minimumMissingCount: 0 });
    expect(s.nextDue).toMatchObject({ date: '2026-11-10', accountName: 'Maple Card', minimumPaymentCents: 3000, currency: 'CAD' });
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

  it('leaves cosigned debts somebody else pays out of the totals, minimums and next payment', () => {
    const s = summarize([], debtsResponse([
      debt({ accountId: 'a', balanceOwedCents: 120000, minimumPaymentCents: 4000, nextPaymentDueDate: '2026-11-20' }),
      debt({ accountId: 'b', balanceOwedCents: 900000, minimumPaymentCents: 30000, nextPaymentDueDate: '2026-11-10', responsibility: { paidBy: 'Sam' } }),
      debt({ accountId: 'c', balanceOwedCents: 100000, minimumPaymentCents: null, nextPaymentDueDate: null, responsibility: { paidBy: 'Sam' } }),
    ]));
    expect(s).toMatchObject({ totalOwedCents: 120000, cosignedCents: 1000000, debtCount: 1, minimumDueCents: 4000, minimumMissingCount: 0 });
    expect(s.nextDue?.date).toBe('2026-11-20');
  });

  it('leaves debts that owe nothing out of the minimums and next payment', () => {
    const s = summarize([], debtsResponse([
      debt({ accountId: 'a', name: 'Card A', balanceOwedCents: 0, minimumPaymentCents: 4000, nextPaymentDueDate: '2026-11-05' }),
      debt({ accountId: 'b', name: 'Card B', balanceOwedCents: 100000, minimumPaymentCents: 3000, nextPaymentDueDate: '2026-11-20' }),
      debt({ accountId: 'c', name: 'Overpaid', balanceOwedCents: -500, minimumPaymentCents: null, nextPaymentDueDate: '2026-11-01' }),
    ]));
    expect(s).toMatchObject({ debtCount: 3, minimumDueCents: 3000, minimumMissingCount: 0 });
    expect(s.nextDue).toMatchObject({ date: '2026-11-20', accountName: 'Card B' });
  });

  it('still counts a debt whose balance is unknown', () => {
    const s = summarize([], debtsResponse([
      debt({ accountId: 'a', name: 'Card A', balanceOwedCents: null, minimumPaymentCents: 4000, nextPaymentDueDate: '2026-11-05' }),
      debt({ accountId: 'b', name: 'Card B', balanceOwedCents: 100000, minimumPaymentCents: 3000, nextPaymentDueDate: '2026-11-20' }),
    ]));
    expect(s.minimumDueCents).toBe(7000);
    expect(s.nextDue).toMatchObject({ date: '2026-11-05', accountName: 'Card A' });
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
