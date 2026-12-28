import { UNKNOWN_INSTITUTION_NAME } from './types.js';

/** What a linked account is recognized by when its bank is linked a second time: Plaid gives the new link new ids. */
export interface LinkedAccountIdentity {
  id: string;
  connectionId: string;
  ownerId: string;
  institutionId: string | null;
  institutionName: string;
  type: string;
  subtype: string | null;
  mask: string | null;
  name: string;
}

const key = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();
const sameName = (a: LinkedAccountIdentity, b: LinkedAccountIdentity) => key(a.name) === key(b.name);

/** Null when it can't be told, because a bank could not be looked up yet. */
function sameBank(a: LinkedAccountIdentity, b: LinkedAccountIdentity): boolean | null {
  if (a.institutionId !== null && a.institutionId === b.institutionId) return true;
  if ([a, b].some((x) => x.institutionName === UNKNOWN_INSTITUTION_NAME)) return a.institutionId !== null && b.institutionId !== null ? false : null;
  // A bank can have more than one id at Plaid (an old and a new way to sign in), so the name counts too.
  return key(a.institutionName) === key(b.institutionName);
}

/**
 * True when two accounts from different bank links are probably one account linked twice: the same bank,
 * kind and last digits. Names may differ, since each owner of a joint account can give it a nickname.
 * With less to go on it takes more: a bank with no name yet needs the same account name, and accounts
 * without last digits need the same name and owner (two members can each have a "Checking").
 * Only ever used to warn, never to merge or hide.
 */
export function looksLikeSameAccount(a: LinkedAccountIdentity, b: LinkedAccountIdentity): boolean {
  if (a.connectionId === b.connectionId || a.type !== b.type) return false;
  // Some banks give a member's checking and savings the same last digits.
  if (a.subtype && b.subtype && key(a.subtype) !== key(b.subtype)) return false;
  const bank = sameBank(a, b);
  if (bank === false) return false;
  if (a.mask && b.mask) return a.mask === b.mask && (bank === true || sameName(a, b));
  return bank === true && a.ownerId === b.ownerId && sameName(a, b);
}

/** For each account that looks linked twice, its other copy (the one with the same name first). */
export function findDuplicateAccounts<T extends LinkedAccountIdentity>(accounts: readonly T[]): Map<string, T> {
  const found = new Map<string, T>();
  for (const a of accounts) {
    const copies = accounts.filter((b) => looksLikeSameAccount(a, b));
    const copy = copies.find((b) => sameName(a, b)) ?? copies[0];
    if (copy) found.set(a.id, copy);
  }
  return found;
}
