import { isUsd } from '../../src/domain/currency';
import { classifyRetirement, inferAssetBucket, type RetirementBucket } from '../../src/simulation/derive';
import { type Account, type Connection, type DuplicateAccount, MANUAL_PROVIDER, type ManualAssetAccount } from './types';

/** What an account is for, the same way for linked accounts and ones added by hand. Loans carry their kind ("loan:auto"). */
export type AccountCategory = 'checking' | 'savings' | RetirementBucket | 'credit' | `loan:${string}`;

const DEPOSITORY: Record<string, AccountCategory> = {
  checking: 'checking',
  'cash management': 'checking',
  savings: 'savings',
  'money market': 'savings',
  cd: 'savings',
  hsa: 'hsa',
};

/** Null for an account that is none of these (a prepaid card, say). */
export function linkedCategory({ type, subtype }: Pick<Account, 'type' | 'subtype'>): AccountCategory | null {
  if (type === 'depository') return DEPOSITORY[(subtype ?? '').toLowerCase()] ?? null;
  // An investment subtype the simulation doesn't sort is still invested money.
  if (type === 'investment') return classifyRetirement(type, subtype) ?? 'taxable';
  if (type === 'credit') return 'credit';
  if (type === 'loan') return `loan:${(subtype ?? 'other').toLowerCase()}`;
  return null;
}

export function assetCategory(asset: Pick<ManualAssetAccount, 'name' | 'kind' | 'subtype'>): AccountCategory {
  const bucket = inferAssetBucket(asset);
  if (bucket !== 'cash') return bucket;
  return asset.kind === 'checking' ? 'checking' : 'savings';
}

export const isRetirement = (c: AccountCategory | null) => c === 'traditional' || c === 'roth' || c === 'hsa';

export interface LinkedAccount extends Account {
  institutionName: string;
}

/** Open accounts a bank reports, without the debts added by hand. */
export const linkedAccounts = (connections: Connection[]): LinkedAccount[] =>
  connections
    .filter((c) => c.provider !== MANUAL_PROVIDER)
    .flatMap((c) => c.accounts.filter((a) => !a.isClosed).map((a) => ({ ...a, institutionName: c.institutionName })));

/** Words that say what kind of account it is, not which one. */
const GENERIC = new Set(
  (
    'my our the of and at for account accounts acct bank checking savings saving cash money market cd hsa ira roth traditional retirement ' +
    'pension 401k 403b 457b plan investment investments investing brokerage stock stocks individual taxable joint high yield online ' +
    'credit card loan debt auto car mortgage student home equity personal business'
  ).split(' '),
);

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/(\d{3})\s*\(?([kb])\)?/g, '$1$2') // 401(k) → 401k
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);

/**
 * The linked account that one added by hand probably repeats, or null. It must be the same kind of account, and:
 *   - the name says nothing more than the kind ("Roth IRA"), or
 *   - the name shares a telling word with the linked account, its bank or its last digits ("Schwab Roth"), or
 *   - the balances are within a dollar of each other.
 * One in another currency is in no total, so nothing is counted twice. So "Fidelity Roth IRA" next to a Roth linked at Schwab is fine. Only ever used to warn, never to block or hide.
 */
export function findLikelyDuplicate(
  entry: { name: string; category: AccountCategory; balanceCents: number | null },
  linked: LinkedAccount[],
): LinkedAccount | null {
  const sameKind = linked.filter((a) => isUsd(a) && linkedCategory(a) === entry.category);
  const all = words(entry.name);
  const telling = all.filter((w) => !GENERIC.has(w));
  const sameName = (a: LinkedAccount) => {
    const theirs = new Set(words(`${a.name} ${a.institutionName} ${a.mask ?? ''}`));
    return telling.some((w) => theirs.has(w));
  };
  const sameBalance = (a: LinkedAccount) =>
    Boolean(entry.balanceCents && a.currentBalanceCents) && Math.abs(entry.balanceCents! - a.currentBalanceCents!) <= 100;
  return sameKind.find(sameName) ?? sameKind.find(sameBalance) ?? (all.length > 0 && telling.length === 0 ? (sameKind[0] ?? null) : null);
}

export const describeLinked = (a: LinkedAccount) => `${a.name}${a.mask ? ` ••${a.mask}` : ''} at ${a.institutionName}`;

/**
 * What to say about a bank's accounts that look linked twice: one message for each other bank link that holds
 * the copies. The server finds them, among the accounts `meId` may see.
 */
export function duplicateWarnings(bank: Connection, meId: string): string[] {
  const byLink = new Map<string, { copy: DuplicateAccount; accounts: Account[] }>();
  for (const a of bank.accounts) {
    if (!a.possibleDuplicate) continue;
    const group = byLink.get(a.possibleDuplicate.connectionId) ?? { copy: a.possibleDuplicate, accounts: [] };
    group.accounts.push(a);
    byLink.set(a.possibleDuplicate.connectionId, group);
  }
  return [...byLink.values()].map(({ copy, accounts }) => {
    const names = accounts.map((a) => `${a.name}${a.mask ? ` ••${a.mask}` : ''}`).join(', ');
    const [look, they] = accounts.length === 1 ? ['looks', 'it'] : ['look', 'they'];
    const sameOwner = copy.userId === bank.userId;
    const where = copy.userId === meId ? 'by you' : `by ${copy.ownerDisplayName}`;
    const twice = `${names} ${look} linked twice: also ${where}, at ${copy.institutionName}. If so, ${they} may be counted twice${sameOwner ? '' : ' in household totals'}.`;
    return `${twice} ${duplicateFix(bank, copy, meId, accounts.length === 1 ? 'it' : 'them')}`;
  });
}

function duplicateFix(bank: Connection, copy: DuplicateAccount, meId: string, them: string): string {
  if (copy.userId !== bank.userId) {
    if (bank.userId !== meId && copy.userId !== meId) return `${bank.ownerDisplayName} or ${copy.ownerDisplayName} can stop sharing one copy.`;
    const other = bank.userId === meId ? copy.ownerDisplayName : bank.ownerDisplayName;
    return `To count ${them} once, ask ${other} to stop sharing theirs, or remove yours.`;
  }
  if (bank.userId !== meId) return `${bank.ownerDisplayName} can remove the copy they don’t need.`;
  const thisGone = bank.status === 'disconnected';
  const which = thisGone === (copy.connectionStatus === 'disconnected') ? 'the bank you don’t need' : thisGone ? 'this disconnected bank' : 'the disconnected bank';
  return `To count ${them} once, remove ${which} under Accounts by bank. That also deletes the history and details kept under it.`;
}
