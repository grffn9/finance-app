import type { Db } from '../db.js';
import { type CategorySource, paidDebtId, type SpendingExclusion, spendingExclusion } from '../domain/categorization.js';
import type { DebtLinkSource } from '../domain/debtPayments.js';
import { findDuplicateAccounts } from '../domain/duplicateAccounts.js';
import type { RecurringCadence } from '../domain/recurring.js';
import { MANUAL_PROVIDER } from '../domain/types.js';
import { canModify, canRead, type Scope, type Viewer, visibleAccounts, visibleConnections, visibleTransactions } from '../domain/ownership.js';
import { debtPaymentMatches } from './categorizationService.js';
import { HttpError } from './connectionService.js';

export type RecordKind = 'connection' | 'account' | 'transaction';

const LABEL: Record<RecordKind, string> = { connection: 'Connection', account: 'Account', transaction: 'Transaction' };

/** Who owns a record, and whether other members can see it. */
interface Ownership {
  ownerId: string;
  /** Visible to the household: shared itself or through what it belongs to. */
  shared: boolean;
}

/** The other copy of an account that looks linked twice. */
export interface DuplicateAccountView {
  accountId: string;
  connectionId: string;
  userId: string;
  ownerDisplayName: string;
  institutionName: string;
  connectionStatus: string;
  name: string;
  mask: string | null;
}

export interface AccountView {
  id: string;
  userId: string;
  name: string;
  mask: string | null;
  type: string;
  subtype: string | null;
  /** ISO code. An account in anything but USD is left out of every dollar total. */
  currency: string;
  isClosed: boolean;
  /** Shared on its own. */
  isShared: boolean;
  currentBalanceCents: number | null;
  availableBalanceCents: number | null;
  creditLimitCents: number | null;
  balanceAsOf: Date | null;
  /**
   * Another linked account that is probably this same one, so it may be counted twice; null when there is
   * none. Only ever one the viewer may read: a copy another member keeps private is never hinted at.
   */
  possibleDuplicate: DuplicateAccountView | null;
}

export interface ConnectionView {
  id: string;
  userId: string;
  ownerDisplayName: string;
  provider: string;
  institutionName: string;
  status: string;
  /** Null for other members unless the whole bank is shared. */
  statusReason: string | null;
  lastSyncedAt: Date | null;
  lastSyncError: string | null;
  /** The whole bank is shared: every account under it. */
  isShared: boolean;
  /** For other members, only the accounts they may see. */
  accounts: AccountView[];
}

/** One line of a purchase split across categories. */
export interface TransactionSplitView {
  /** Null (with the name) when the viewer may not read that target, like `categoryTargetId` below. */
  categoryTargetId: string | null;
  categoryTargetName: string | null;
  /** Same sign as the transaction's amount; the lines add up to it. */
  amountCents: number;
}

export interface TransactionView {
  id: string;
  userId: string;
  /** Null when the viewer may see this transaction but not its account, or for manual purchases. */
  accountId: string | null;
  accountName: string | null;
  amountCents: number;
  currency: string;
  date: string;
  description: string;
  merchantName: string | null;
  category: string | null;
  /**
   * The category target this purchase is logged against, with its current name. Both are null when
   * the viewer may not read that target (another member's purchase shared while its target stays
   * private), so sharing a purchase never reveals a private target.
   */
  categoryTargetId: string | null;
  categoryTargetName: string | null;
  /** Two or more lines when the purchase is split across categories (then `categoryTargetId` is null); else empty. */
  splits: TransactionSplitView[];
  /** "user" (set by hand), "rule" (a saved rule filed it during sync) or null (never categorized). */
  categorySource: CategorySource | null;
  /** Transfers and debt payments (including payments linked to a debt) never count toward a category. */
  spendingExclusion: SpendingExclusion;
  /**
   * The debt this payment is linked to, with its current name. Both are null when it isn't linked, or
   * when the viewer may not read that debt (another member's private debt), so sharing a payment never
   * reveals a private debt.
   */
  linkedDebtAccountId: string | null;
  linkedDebtName: string | null;
  /** "user" (linked or unlinked by hand), "rule" (a saved payment rule linked it during sync) or null. */
  debtLinkSource: DebtLinkSource | null;
  /**
   * The recurring bill this payment paid, and how often it repeats. Both are null when it isn't one, or
   * when the viewer may not read that bill (another member's private bill).
   */
  recurringSeriesId: string | null;
  recurringCadence: RecurringCadence | null;
  pending: boolean;
  /** Shared on its own. */
  isShared: boolean;
  /** Visible to the household through its account or bank. */
  accountShared: boolean;
  isManual: boolean;
}

export interface TransactionQuery {
  from?: string;
  to?: string;
  limit?: number;
  scope?: Scope;
  /** Only this member's (for a member viewing someone else: only what that one shared). */
  ownerId?: string;
  accountId?: string;
  transactionId?: string;
}

const accountSelect = {
  id: true,
  userId: true,
  name: true,
  mask: true,
  type: true,
  subtype: true,
  currency: true,
  isClosed: true,
  isShared: true,
  currentBalanceCents: true,
  availableBalanceCents: true,
  creditLimitCents: true,
  balanceAsOf: true,
} as const;

/**
 * Ownership and household sharing for bank connections, accounts and transactions: who may read or
 * change each one, the sharing switches, and the lists a member is allowed to see.
 */
export class RecordsService {
  constructor(private readonly db: Db) {}

  /**
   * Fills Account.userId and Transaction.userId on rows written before those columns existed, from
   * the connection's owner, and turns a shared "Added by hand" connection into its debts each shared
   * on their own (see `setSharing`). Idempotent and cheap when there is nothing to do; runs at startup.
   */
  async backfillOwnership(): Promise<{ accounts: number; transactions: number }> {
    await this.shareManualDebtsOneByOne();
    let accounts = 0;
    let transactions = 0;
    const legacy = await this.db.account.findMany({
      where: { OR: [{ userId: null }, { transactions: { some: { userId: null } } }] },
      select: { id: true, userId: true, connection: { select: { userId: true } } },
    });
    for (const a of legacy) {
      const owner = a.connection.userId;
      if (a.userId === null) accounts += (await this.db.account.updateMany({ where: { id: a.id, userId: null }, data: { userId: owner } })).count;
      transactions += (await this.db.transaction.updateMany({ where: { accountId: a.id, userId: null }, data: { userId: owner } })).count;
    }
    return { accounts, transactions };
  }

  /**
   * A shared "Added by hand" connection would share every debt under it, including ones added later,
   * with no switch to make one private. Keep what is visible now visible, but as per-debt sharing.
   */
  private async shareManualDebtsOneByOne(): Promise<void> {
    const shared = await this.db.connection.findMany({ where: { provider: MANUAL_PROVIDER, isShared: true }, select: { id: true } });
    for (const c of shared) {
      await this.db.$transaction([
        this.db.account.updateMany({ where: { connectionId: c.id }, data: { isShared: true } }),
        this.db.connection.update({ where: { id: c.id }, data: { isShared: false } }),
      ]);
    }
  }

  /** Owner and household visibility of one record, or null when it doesn't exist. */
  async ownership(kind: RecordKind, id: string): Promise<Ownership | null> {
    if (kind === 'connection') {
      const c = await this.db.connection.findUnique({
        where: { id },
        select: { userId: true, isShared: true, accounts: { where: { isShared: true }, select: { id: true }, take: 1 } },
      });
      return c ? { ownerId: c.userId, shared: c.isShared || c.accounts.length > 0 } : null;
    }
    if (kind === 'account') {
      const a = await this.db.account.findUnique({
        where: { id },
        select: { userId: true, isShared: true, connection: { select: { userId: true, isShared: true } } },
      });
      return a ? { ownerId: a.userId ?? a.connection.userId, shared: a.isShared || a.connection.isShared } : null;
    }
    const t = await this.db.transaction.findUnique({
      where: { id },
      select: { userId: true, isShared: true, account: { select: { userId: true, isShared: true, connection: { select: { userId: true, isShared: true } } } } },
    });
    if (!t) return null;
    const ownerId = t.userId ?? t.account?.userId ?? t.account?.connection.userId;
    if (!ownerId) return null;
    return {
      ownerId,
      shared: t.isShared || Boolean(t.account?.isShared) || Boolean(t.account?.connection.isShared),
    };
  }

  /**
   * Checks `viewer` may read (or change) a record and returns its owner's id. A record the viewer
   * can't see is a 404, so its existence doesn't leak; one they can see but don't own is a 403 on
   * change. `claimedUserId` (APP_API_KEY callers name the user they act for) must be the owner.
   * Members always act as themselves: naming anyone else in a change is refused.
   */
  async authorize(viewer: Viewer, kind: RecordKind, id: string, action: 'read' | 'modify', claimedUserId?: string): Promise<string> {
    const found = await this.ownership(kind, id);
    const notFound = new HttpError(404, `${LABEL[kind]} not found`);
    if (!found) throw notFound;
    if (viewer.kind === 'apiKey') {
      if (claimedUserId !== undefined && claimedUserId !== found.ownerId) throw notFound;
      return found.ownerId;
    }
    if (!canRead(viewer, found.ownerId, found.shared)) throw notFound;
    if (action === 'read') return found.ownerId;
    if (claimedUserId !== undefined && claimedUserId !== viewer.userId) throw new HttpError(403, 'You can only change your own records');
    if (!canModify(viewer, found.ownerId)) throw new HttpError(403, `Only its owner can change this ${LABEL[kind].toLowerCase()}`);
    return found.ownerId;
  }

  // ─── Sharing switches (owners only) ─────────────────────────────────────────

  /**
   * Shares a record with the household, or makes it private again. The "Added by hand" connection
   * can't be shared as a whole: each debt under it is shared on its own, so a debt added later
   * starts private and every one keeps its own switch.
   */
  async setSharing(viewer: Viewer, kind: RecordKind, id: string, isShared: boolean, claimedUserId?: string) {
    const ownerId = await this.authorize(viewer, kind, id, 'modify', claimedUserId);
    if (kind === 'connection' && isShared) {
      const conn = await this.db.connection.findUniqueOrThrow({ where: { id }, select: { provider: true } });
      if (conn.provider === MANUAL_PROVIDER) throw new HttpError(400, 'Debts added by hand are shared one at a time: use Share on each debt.');
    }
    const data = { isShared };
    if (kind === 'connection') await this.db.connection.update({ where: { id }, data });
    else if (kind === 'account') await this.db.account.update({ where: { id }, data: { ...data, userId: ownerId } });
    else await this.db.transaction.update({ where: { id }, data: { ...data, userId: ownerId } });
    return { id, kind, userId: ownerId, isShared };
  }

  // ─── Lists ──────────────────────────────────────────────────────────────────

  /**
   * Banks and their accounts that `viewer` may see. Their own come whole; another member's show only
   * the accounts that member shared (all of them when the bank itself is shared), without sync errors.
   */
  async listConnections(viewer: Viewer, scope: Scope, ownerId?: string): Promise<ConnectionView[]> {
    const rows = await this.db.connection.findMany({
      where: visibleConnections(viewer, scope, ownerId),
      orderBy: { createdAt: 'asc' },
      // Explicit select: the token ciphertext never leaves the server, even encrypted.
      select: {
        id: true,
        userId: true,
        provider: true,
        institutionName: true,
        status: true,
        statusReason: true,
        lastSyncedAt: true,
        lastSyncError: true,
        isShared: true,
        user: { select: { displayName: true } },
        accounts: { select: accountSelect, orderBy: { createdAt: 'asc' } },
      },
    });
    const duplicates = await this.possibleDuplicates(viewer);
    return rows.map((c) => {
      const own = canModify(viewer, c.userId);
      const whole = own || c.isShared;
      return {
        id: c.id,
        userId: c.userId,
        ownerDisplayName: c.user.displayName,
        provider: c.provider,
        institutionName: c.institutionName,
        status: c.status,
        statusReason: whole ? c.statusReason : null,
        lastSyncedAt: c.lastSyncedAt,
        lastSyncError: whole ? c.lastSyncError : null,
        isShared: c.isShared,
        accounts: c.accounts.filter((a) => whole || a.isShared).map((a) => ({ ...a, userId: a.userId ?? c.userId, possibleDuplicate: duplicates.get(a.id) ?? null })),
      };
    });
  }

  /**
   * Accounts that look linked twice, by account id, among the open ones `viewer` may read. Looks at the whole
   * household whatever is listed, since that is where another member's shared copy counts too. A disconnected
   * bank's accounts stay open, and so still count, until it is removed.
   */
  private async possibleDuplicates(viewer: Viewer): Promise<Map<string, DuplicateAccountView>> {
    const rows = await this.db.account.findMany({
      where: { AND: [visibleAccounts(viewer), { isClosed: false, connection: { provider: { not: MANUAL_PROVIDER } } }] },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        mask: true,
        type: true,
        subtype: true,
        connectionId: true,
        connection: { select: { userId: true, institutionId: true, institutionName: true, status: true, user: { select: { displayName: true } } } },
      },
    });
    const found = findDuplicateAccounts(
      rows.map(({ connection: c, ...a }) => ({
        ...a, ownerId: c.userId, ownerDisplayName: c.user.displayName, institutionId: c.institutionId, institutionName: c.institutionName, status: c.status,
      })),
    );
    return new Map(
      [...found].map(([id, d]) => [
        id,
        {
          accountId: d.id, connectionId: d.connectionId, userId: d.ownerId, ownerDisplayName: d.ownerDisplayName,
          institutionName: d.institutionName, connectionStatus: d.status, name: d.name, mask: d.mask,
        },
      ]),
    );
  }

  /** Transactions `viewer` may see, newest first. */
  async listTransactions(viewer: Viewer, q: TransactionQuery = {}): Promise<TransactionView[]> {
    const rows = await this.db.transaction.findMany({
      where: {
        AND: [
          visibleTransactions(viewer, q.scope ?? 'household', q.ownerId),
          q.accountId ? { accountId: q.accountId } : {},
          q.transactionId ? { id: q.transactionId } : {},
        ],
        date: { gte: q.from, lte: q.to },
      },
      orderBy: [{ date: 'desc' }, { id: 'desc' }],
      take: q.limit ?? 200,
      select: {
        id: true,
        userId: true,
        accountId: true,
        amountCents: true,
        currency: true,
        date: true,
        description: true,
        merchantName: true,
        category: true,
        categoryTargetId: true,
        categoryTarget: { select: { name: true, userId: true, isShared: true } },
        categorySource: true,
        splits: {
          select: { categoryTargetId: true, amountCents: true, categoryTarget: { select: { name: true, userId: true, isShared: true } } },
          orderBy: { position: 'asc' },
        },
        linkedDebtAccountId: true,
        linkedDebt: { select: { name: true, userId: true, isShared: true, connection: { select: { userId: true, isShared: true } } } },
        debtLinkSource: true,
        recurringSeriesId: true,
        recurringSeries: { select: { userId: true, isShared: true, status: true, cadence: true } },
        pending: true,
        isShared: true,
        account: { select: { name: true, userId: true, isShared: true, connection: { select: { userId: true, isShared: true } } } },
      },
    });
    const ownerOf = (t: (typeof rows)[number]) => (t.userId ?? t.account?.userId ?? t.account?.connection.userId)!;
    // Debt payments are recognized by each owner's own rules, private debts included (only the verdict is shown).
    const matches = await debtPaymentMatches(this.db, [...new Set(rows.map(ownerOf))]);
    const canSee = (target: { userId: string; isShared: boolean } | null) => (target ? canRead(viewer, target.userId, target.isShared) : false);
    return rows.map((row) => {
      const { account, categoryTarget, splits, linkedDebt, recurringSeries, ...t } = row;
      const ownerId = ownerOf(row);
      const accountShared = account ? account.isShared || account.connection.isShared : false;
      const showAccount = account ? canRead(viewer, ownerId, accountShared) : false;
      const showTarget = canSee(categoryTarget);
      // A charge linked to the card it is on isn't a payment: it reads as not linked.
      const paidDebt = paidDebtId(t) === null ? null : linkedDebt;
      const showDebt = paidDebt
        ? canRead(viewer, paidDebt.userId ?? paidDebt.connection.userId, paidDebt.isShared || paidDebt.connection.isShared)
        : false;
      const showBill = recurringSeries ? canRead(viewer, recurringSeries.userId, recurringSeries.isShared && recurringSeries.status === 'active') : false;
      return {
        ...t,
        userId: ownerId,
        accountId: showAccount ? t.accountId : null,
        accountName: showAccount && account ? account.name : null,
        categoryTargetId: showTarget ? t.categoryTargetId : null,
        categoryTargetName: showTarget && categoryTarget ? categoryTarget.name : null,
        splits: splits.map((sp) => {
          const show = canSee(sp.categoryTarget);
          return { categoryTargetId: show ? sp.categoryTargetId : null, categoryTargetName: show ? sp.categoryTarget.name : null, amountCents: sp.amountCents };
        }),
        categorySource: t.categorySource as CategorySource | null,
        spendingExclusion: spendingExclusion(t, matches.get(ownerId)),
        linkedDebtAccountId: showDebt ? t.linkedDebtAccountId : null,
        linkedDebtName: showDebt && paidDebt ? paidDebt.name : null,
        debtLinkSource: linkedDebt && !paidDebt ? null : (t.debtLinkSource as DebtLinkSource | null),
        recurringSeriesId: showBill ? t.recurringSeriesId : null,
        recurringCadence: showBill && recurringSeries ? (recurringSeries.cadence as RecurringCadence) : null,
        accountShared,
        isManual: t.accountId === null,
      };
    });
  }

  /** Balance history of an account `viewer` may see (callers check with `authorize` first). */
  balanceHistory(accountId: string) {
    return this.db.balanceSnapshot.findMany({
      where: { accountId },
      orderBy: { capturedAt: 'asc' },
      select: { currentCents: true, availableCents: true, limitCents: true, capturedAt: true },
    });
  }
}
