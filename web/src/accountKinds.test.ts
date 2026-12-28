import { describe, expect, it } from 'vitest';
import { type AccountCategory, assetCategory, duplicateWarnings, findLikelyDuplicate, linkedAccounts, linkedCategory } from './accountKinds';
import { account, connection } from './test/fixtures';
import type { DuplicateAccount } from './types';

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

describe('duplicateWarnings', () => {
  const copy = (over: Partial<DuplicateAccount> = {}): DuplicateAccount => ({
    accountId: 'a2', connectionId: 'c2', userId: 'u_alex', ownerDisplayName: 'Alex', institutionName: 'Charles Schwab', connectionStatus: 'active', name: 'Checking', mask: '1111', ...over,
  });
  const twice = (possibleDuplicate: DuplicateAccount | null, bank = {}) => connection({ ...bank, accounts: [account({ possibleDuplicate })] });
  const sam = { userId: 'u_sam', ownerDisplayName: 'Sam' };

  it('says nothing without a copy, or from a server that does not look for them', () => {
    expect(duplicateWarnings(connection(), 'u_alex')).toEqual([]);
    expect(duplicateWarnings(twice(null), 'u_alex')).toEqual([]);
  });

  it('gives one message for each other bank link', () => {
    const bank = connection({
      accounts: [
        account({ possibleDuplicate: copy() }),
        account({ id: 'sav', name: 'Savings', mask: null, possibleDuplicate: copy({ accountId: 's2' }) }),
        account({ id: 'x', name: 'Joint', mask: '3333', possibleDuplicate: copy({ connectionId: 'c3', ...sam }) }),
      ],
    });
    expect(duplicateWarnings(bank, 'u_alex')).toEqual([
      'Checking ••1111, Savings look linked twice: also by you, at Charles Schwab. If so, they may be counted twice. To count them once, remove the bank you don’t need under Accounts by bank. That also deletes the history and details kept under it.',
      'Joint ••3333 looks linked twice: also by Sam, at Charles Schwab. If so, it may be counted twice in household totals. To count it once, ask Sam to stop sharing theirs, or remove yours.',
    ]);
  });

  it('points at the disconnected bank, whichever side it is on', () => {
    expect(duplicateWarnings(twice(copy(), { status: 'disconnected' }), 'u_alex')[0]).toContain('remove this disconnected bank');
    expect(duplicateWarnings(twice(copy({ connectionStatus: 'disconnected' })), 'u_alex')[0]).toContain('remove the disconnected bank');
    expect(duplicateWarnings(twice(copy({ connectionStatus: 'disconnected' }), { status: 'disconnected' }), 'u_alex')[0]).toContain('remove the bank you don’t need');
  });

  it("never tells a member to remove a bank that isn't theirs", () => {
    expect(duplicateWarnings(twice(copy(), sam), 'u_alex')[0]).toContain('also by you, at Charles Schwab. If so, it may be counted twice in household totals. To count it once, ask Sam to stop sharing theirs, or remove yours.');
    expect(duplicateWarnings(twice(copy(sam), sam), 'u_alex')[0]).toContain('Sam can remove the copy they don’t need.');
    expect(duplicateWarnings(twice(copy(sam)), 'u_kim')[0]).toContain('Alex or Sam can stop sharing one copy.');
  });
});
