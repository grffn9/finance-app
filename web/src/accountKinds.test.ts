import { describe, expect, it } from 'vitest';
import { type AccountCategory, assetCategory, findLikelyDuplicate, linkedAccounts, linkedCategory } from './accountKinds';
import { account, connection } from './test/fixtures';

const linked = linkedAccounts([
  connection({
    institutionName: 'Charles Schwab',
    accounts: [
      account({ id: 'chk', name: 'Investor Checking', mask: '1111', currentBalanceCents: 250_000 }),
      account({ id: 'roth', name: 'Roth Contributory IRA', mask: '2222', type: 'investment', subtype: 'roth', currentBalanceCents: 1_525_037 }),
      account({ id: 'old', name: 'Old Savings', subtype: 'savings', isClosed: true }),
    ],
  }),
  connection({ id: 'c2', institutionName: 'Capital One', accounts: [account({ id: 'sav', name: '360 Performance Savings', mask: '3333', subtype: 'savings', currentBalanceCents: 900_000 })] }),
  connection({ id: 'm', provider: 'manual', institutionName: 'Added by hand', accounts: [account({ id: 'iou', name: 'Family loan', type: 'loan', subtype: 'personal' })] }),
]);
const twin = (name: string, category: AccountCategory, balanceCents: number | null = null) => findLikelyDuplicate({ name, category, balanceCents }, linked)?.id ?? null;

describe('account categories', () => {
  it('sorts linked accounts and ones added by hand the same way', () => {
    expect(linkedCategory({ type: 'depository', subtype: 'money market' })).toBe('savings');
    expect(linkedCategory({ type: 'investment', subtype: 'roth 401k' })).toBe('roth');
    expect(linkedCategory({ type: 'investment', subtype: 'annuity' })).toBe('taxable');
    expect(linkedCategory({ type: 'loan', subtype: 'auto' })).toBe('loan:auto');
    expect(linkedCategory({ type: 'depository', subtype: 'prepaid' })).toBeNull();
    expect(assetCategory({ name: 'Everyday', kind: 'checking', subtype: null })).toBe('checking');
    expect(assetCategory({ name: 'Rainy day', kind: 'savings', subtype: null })).toBe('savings');
    expect(assetCategory({ name: 'My Roth', kind: 'retirement', subtype: null })).toBe('roth');
  });
});

describe('findLikelyDuplicate', () => {
  it('leaves out closed accounts and debts added by hand', () => {
    expect(linked.map((a) => a.id)).toEqual(['chk', 'roth', 'sav']);
  });

  it('matches a name that only says what kind of account it is', () => {
    expect(twin('Roth IRA', 'roth')).toBe('roth');
    expect(twin('My savings account', 'savings')).toBe('sav');
  });

  it('matches on the bank, the account name or the last digits', () => {
    expect(twin('Schwab Roth', 'roth')).toBe('roth');
    expect(twin('Capital One savings', 'savings')).toBe('sav');
    expect(twin('Savings 3333', 'savings')).toBe('sav');
  });

  it('matches a balance within a dollar, whatever the name', () => {
    expect(twin('Nest egg', 'roth', 1_525_000)).toBe('roth');
    expect(twin('Nest egg', 'roth', 1_500_000)).toBeNull();
  });

  it('does not flag another bank, another kind of account, or a blank form', () => {
    expect(twin('Fidelity Roth IRA', 'roth')).toBeNull();
    expect(twin('Schwab 401(k)', 'traditional')).toBeNull();
    expect(twin('Emergency fund', 'savings')).toBeNull();
    expect(twin('', 'checking')).toBeNull();
  });
});
