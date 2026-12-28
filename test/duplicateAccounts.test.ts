import { describe, expect, it } from 'vitest';
import { findDuplicateAccounts, type LinkedAccountIdentity, looksLikeSameAccount } from '../src/domain/duplicateAccounts.js';

const card = (over: Partial<LinkedAccountIdentity> = {}): LinkedAccountIdentity => ({
  id: 'a1', connectionId: 'c1', ownerId: 'u1', institutionId: 'ins_1', institutionName: 'Test Bank',
  type: 'credit', subtype: 'credit card', mask: '1234', name: 'Rewards Card', ...over,
});
const copy = (over: Partial<LinkedAccountIdentity> = {}) => card({ id: 'a2', connectionId: 'c2', ...over });
/** Checked both ways round: which bank was linked first makes no difference. */
const same = (a: LinkedAccountIdentity, b: LinkedAccountIdentity) => {
  const answer = looksLikeSameAccount(a, b);
  expect(looksLikeSameAccount(b, a)).toBe(answer);
  return answer;
};
const UNNAMED = { institutionId: null, institutionName: 'Unknown institution' };

describe('looksLikeSameAccount', () => {
  it('matches the same bank, last digits, type and name in two bank links', () => {
    expect(same(card(), copy())).toBe(true);
    expect(same(card(), copy({ ownerId: 'u2' }))).toBe(true);
    expect(same(card(), copy({ name: 'Our shared card', ownerId: 'u2' }))).toBe(true); // a nickname
    expect(same(card(), copy({ subtype: null }))).toBe(true);
  });

  it('leaves different accounts alone', () => {
    expect(same(card(), copy({ connectionId: 'c1' }))).toBe(false); // two cards under one login
    expect(same(card(), copy({ mask: '9999' }))).toBe(false);
    expect(same(card(), copy({ institutionId: 'ins_2', institutionName: 'Other Bank' }))).toBe(false);
    expect(same(card(), copy({ type: 'depository', subtype: 'checking' }))).toBe(false);
    // Some banks give a member's checking and savings the same last digits.
    expect(same(card({ type: 'depository', subtype: 'checking' }), copy({ type: 'depository', subtype: 'savings' }))).toBe(false);
  });

  it('knows a bank by its name when its Plaid id differs or is missing', () => {
    expect(same(card(), copy({ institutionId: 'ins_1b', institutionName: 'TEST  bank' }))).toBe(true);
    expect(same(card({ institutionId: null }), copy())).toBe(true);
  });

  it('needs the same name while a bank could not be looked up', () => {
    expect(same(card(UNNAMED), copy())).toBe(true);
    expect(same(card(UNNAMED), copy({ name: 'Travel Card' }))).toBe(false);
    expect(same(card(UNNAMED), copy({ mask: null }))).toBe(false);
  });

  it('needs the same name and owner without last digits', () => {
    const checking = { type: 'depository', subtype: 'checking', name: 'Checking', mask: null };
    expect(same(card(checking), copy(checking))).toBe(true);
    expect(same(card(checking), copy({ ...checking, name: 'Travel' }))).toBe(false);
    expect(same(card(checking), copy({ ...checking, ownerId: 'u2' }))).toBe(false); // two members who each have a "Checking"
  });
});

describe('findDuplicateAccounts', () => {
  it('points each copy at the other, preferring the one with the same name', () => {
    const accounts = [card(), copy({ id: 'a2', name: 'Nickname' }), copy({ id: 'a3', connectionId: 'c3' }), card({ id: 'other', mask: '5555' })];
    const found = findDuplicateAccounts(accounts);
    expect([...found].map(([id, d]) => [id, d.id])).toEqual([['a1', 'a3'], ['a2', 'a1'], ['a3', 'a1']]);
  });
});
