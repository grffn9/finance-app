import type { Prisma } from '@prisma/client';

/**
 * Who is reading or changing records. A signed-in member sees what they own plus what other members
 * shared with the household; APP_API_KEY (CLI, sync scripts, console.html) sees everything.
 */
export type Viewer = { kind: 'apiKey' } | { kind: 'user'; userId: string };

export const API_KEY_VIEWER: Viewer = { kind: 'apiKey' };
export const userViewer = (userId: string): Viewer => ({ kind: 'user', userId });

/** Personal: only the viewer's own records. Household: theirs plus what other members shared. */
export type Scope = 'personal' | 'household';

// Account.userId and Transaction.userId are null only on rows written before ownership columns
// existed (startup backfills them). Until then their owner is the connection's user, so every
// filter below falls back to it.

export const ownedConnection = (userId: string): Prisma.ConnectionWhereInput => ({ userId });

export const ownedAccount = (userId: string): Prisma.AccountWhereInput => ({
  OR: [{ userId }, { userId: null, connection: { userId } }],
});

/** Shared on its own, or through its bank. */
export const sharedAccount: Prisma.AccountWhereInput = { OR: [{ isShared: true }, { connection: { isShared: true } }] };

export const ownedTransaction = (userId: string): Prisma.TransactionWhereInput => ({
  OR: [{ userId }, { userId: null, account: { connection: { userId } } }],
});

/** Shared on its own, or through its account or bank. */
export const sharedTransaction: Prisma.TransactionWhereInput = { OR: [{ isShared: true }, { account: sharedAccount }] };

/** Accounts `viewer` may read. `ownerId` narrows to one member's (for a member, only what that one shared unless it's themselves). */
export function visibleAccounts(viewer: Viewer, scope: Scope = 'household', ownerId?: string): Prisma.AccountWhereInput {
  if (viewer.kind === 'apiKey') return ownerId ? ownedAccount(ownerId) : {};
  if (ownerId) return ownerId === viewer.userId ? ownedAccount(ownerId) : { AND: [ownedAccount(ownerId), sharedAccount] };
  return scope === 'personal' ? ownedAccount(viewer.userId) : { OR: [ownedAccount(viewer.userId), sharedAccount] };
}

/** Transactions `viewer` may read; same rules as `visibleAccounts`. */
export function visibleTransactions(viewer: Viewer, scope: Scope = 'household', ownerId?: string): Prisma.TransactionWhereInput {
  if (viewer.kind === 'apiKey') return ownerId ? ownedTransaction(ownerId) : {};
  if (ownerId) return ownerId === viewer.userId ? ownedTransaction(ownerId) : { AND: [ownedTransaction(ownerId), sharedTransaction] };
  return scope === 'personal' ? ownedTransaction(viewer.userId) : { OR: [ownedTransaction(viewer.userId), sharedTransaction] };
}

/** Connections that appear in `viewer`'s lists: their own, shared ones, and ones holding a shared account. */
export function visibleConnections(viewer: Viewer, scope: Scope = 'household', ownerId?: string): Prisma.ConnectionWhereInput {
  const shared: Prisma.ConnectionWhereInput = { OR: [{ isShared: true }, { accounts: { some: { isShared: true } } }] };
  if (viewer.kind === 'apiKey') return ownerId ? ownedConnection(ownerId) : {};
  if (ownerId) return ownerId === viewer.userId ? ownedConnection(ownerId) : { AND: [ownedConnection(ownerId), shared] };
  return scope === 'personal' ? ownedConnection(viewer.userId) : { OR: [ownedConnection(viewer.userId), shared] };
}

/** Category targets `viewer` may read: their own, plus (household scope) what other members shared. */
export function visibleCategoryTargets(viewer: Viewer, scope: Scope = 'household', ownerId?: string): Prisma.CategoryTargetWhereInput {
  if (viewer.kind === 'apiKey') return ownerId ? { userId: ownerId } : {};
  if (ownerId) return ownerId === viewer.userId ? { userId: ownerId } : { userId: ownerId, isShared: true };
  return scope === 'personal' ? { userId: viewer.userId } : { OR: [{ userId: viewer.userId }, { isShared: true }] };
}

/**
 * The same rule as `visibleCategoryTargets`, for rows already read: true exactly when the row
 * matches that filter. Lets one query read a wider set of targets and still pick out the visible ones.
 */
export function isCategoryTargetVisible(
  viewer: Viewer,
  scope: Scope,
  ownerId: string | undefined,
  row: { userId: string; isShared: boolean },
): boolean {
  if (viewer.kind === 'apiKey') return ownerId ? row.userId === ownerId : true;
  if (ownerId) return row.userId === ownerId && (ownerId === viewer.userId || row.isShared);
  return row.userId === viewer.userId || (scope === 'household' && row.isShared);
}

/** True when `viewer` may change a record owned by `ownerId`. Only owners change their records; APP_API_KEY may change any. */
export const canModify = (viewer: Viewer, ownerId: string) => viewer.kind === 'apiKey' || viewer.userId === ownerId;

/** True when `viewer` may read a record owned by `ownerId` that is (or isn't) shared with the household. */
export const canRead = (viewer: Viewer, ownerId: string, shared: boolean) => canModify(viewer, ownerId) || shared;
