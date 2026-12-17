import type { Account, Connection, Debt, DebtsResponse } from '../types';

export const account = (over: Partial<Account> = {}): Account => ({
  id: 'acc_checking',
  userId: 'u_alex',
  isShared: false,
  name: 'Checking',
  mask: '1111',
  type: 'depository',
  subtype: 'checking',
  isClosed: false,
  currentBalanceCents: 250000,
  availableBalanceCents: 240000,
  creditLimitCents: null,
  balanceAsOf: '2026-11-05T12:00:00.000Z',
  ...over,
});

export const connection = (over: Partial<Connection> = {}): Connection => ({
  id: 'conn_schwab',
  userId: 'u_alex',
  ownerDisplayName: 'Alex',
  isShared: false,
  provider: 'plaid',
  institutionName: 'Charles Schwab',
  status: 'active',
  statusReason: null,
  lastSyncedAt: '2026-11-05T12:00:00.000Z',
  lastSyncError: null,
  accounts: [account()],
  ...over,
});

export const debt = (over: Partial<Debt> = {}): Debt => ({
  accountId: 'acc_venture',
  userId: 'u_alex',
  ownerDisplayName: 'Alex',
  isShared: false,
  connectionShared: false,
  connectionId: 'conn_capone',
  institutionName: 'Capital One',
  connectionStatus: 'active',
  name: 'Venture',
  mask: '9999',
  type: 'credit',
  balanceOwedCents: 120000,
  creditLimitCents: 500000,
  balanceAsOf: '2026-11-05T12:00:00.000Z',
  aprBps: 2499,
  aprSource: 'provider',
  minimumPaymentCents: 4000,
  minimumPaymentSource: 'provider',
  nextPaymentDueDate: '2026-11-20',
  dueDateSource: 'provider',
  manualPaymentDueDay: null,
  lastStatementBalanceCents: 110000,
  isOverdue: false,
  isManual: false,
  paymentMatch: null,
  missing: [],
  ...over,
});

export const debtsResponse = (debts: Debt[]): DebtsResponse => ({
  totalOwedCents: debts.reduce((s, d) => s + Math.max(0, d.balanceOwedCents ?? 0), 0),
  debts,
});
