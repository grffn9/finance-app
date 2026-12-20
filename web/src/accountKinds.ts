import { classifyRetirement, inferAssetBucket, type RetirementBucket } from '../../src/simulation/derive';
import { type Account, type Connection, MANUAL_PROVIDER, type ManualAssetAccount } from './types';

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
 * So "Fidelity Roth IRA" next to a Roth linked at Schwab is fine. Only ever used to warn, never to block or hide.
 */
export function findLikelyDuplicate(
  entry: { name: string; category: AccountCategory; balanceCents: number | null },
  linked: LinkedAccount[],
): LinkedAccount | null {
  const sameKind = linked.filter((a) => linkedCategory(a) === entry.category);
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
