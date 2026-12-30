import type { Connection, Prisma } from '@prisma/client';
import type { Db } from '../db.js';
import {
  type ConnectionStatus,
  DEBT_ACCOUNT_TYPES,
  isSpendableDeposit,
  MANUAL_PROVIDER,
  type NormalizedAccount,
  type NormalizedDebtProfile,
  type ProviderName,
  type TransactionSyncResult,
  UNKNOWN_INSTITUTION_NAME,
} from '../domain/types.js';
import { connectionAad, type TokenCipher } from '../lib/crypto.js';
import { KeyedSerializer } from '../lib/keyedSerializer.js';
import type { Providers } from '../providers/registry.js';
import { type DataProvider, ProviderError, type ProviderCredentials } from '../providers/types.js';
import { changeSplitAmount, loadAutoCategorizer } from './categorizationService.js';
import { isUsd } from '../domain/currency.js';
import { paidOffChange } from '../domain/debtPayments.js';
import { changeLinkedAmount, clearOwnChargeLinks, linkPayment, loadAutoLinker, unlinkPayment } from './debtPaymentService.js';
import { loadRecurringMatcher, refreshSeries } from './recurringService.js';

type Tx = Prisma.TransactionClient;

export interface SyncOutcome {
  connectionId: string;
  ok: boolean;
  status: ConnectionStatus;
  accounts?: number;
  upserted?: number;
  removed?: number;
  /** Transactions a saved categorization rule filed during this sync. */
  categorized?: number;
  /** Payments a saved payment rule linked to a debt during this sync. */
  linked?: number;
  /** Payments that paid a tracked recurring bill during this sync (each moves that bill's next due date). */
  billsPaid?: number;
  error?: string;
}

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

const DELETE_CHUNK = 500;
/** How old a balance is taken to be when the provider can't say. Plaid reads a bank one to four times a day. */
const UNKNOWN_BALANCE_AGE_MS = 24 * 60 * 60_000;
/** What an account is called while only its transactions have arrived. The first sync that lists it brings its real name. */
const UNLISTED_ACCOUNT_NAME = 'Account not listed by the bank';

/**
 * The balance the bank sent. A bank may send only what is available: for checking and savings that is money held, for other
 * accounts it isn't the balance (credit left on a card, cash in a brokerage account, what a CD or HSA lets go of today).
 */
const heldOrOwedCents = (a: NormalizedAccount): number | null =>
  a.currentBalanceCents ?? (isSpendableDeposit(a) && a.subtype?.toLowerCase() !== 'cd' ? a.availableBalanceCents : null);

export class SyncService {
  private readonly serializer = new KeyedSerializer();
  private readonly lastOutcome = new Map<string, SyncOutcome>();

  constructor(
    private readonly db: Db,
    private readonly providers: Providers,
    private readonly cipher: TokenCipher,
    private readonly log: Logger,
    /** Who may sign in, in lower case, when Cloudflare Access is the only sign-in. Null when everyone with a profile may. */
    private readonly allowedEmails: ReadonlySet<string> | null = null,
  ) {}

  /** Safe to call concurrently / repeatedly: calls for the same connection are serialized and coalesced. */
  async syncConnection(connectionId: string): Promise<SyncOutcome> {
    // Coalesced callers share one run, so read the result from the map rather than a closure.
    await this.serializer.run(connectionId, async () => {
      this.lastOutcome.set(connectionId, await this.syncOnce(connectionId));
    });
    return this.lastOutcome.get(connectionId)!;
  }

  /**
   * Syncs every bank, except those of people who can't sign in any more: they could neither see that it goes on nor stop it.
   * Once they are allowed in again, the next sync picks up where the last one ended.
   */
  async syncAll(): Promise<SyncOutcome[]> {
    const banks: Prisma.ConnectionWhereInput = { status: { in: ['active', 'error'] }, provider: { not: MANUAL_PROVIDER } };
    const allowed = this.ownerAllowed();
    const connections = await this.db.connection.findMany({ where: { ...banks, ...allowed }, select: { id: true } });
    if (allowed) {
      const skipped = (await this.db.connection.count({ where: banks })) - connections.length;
      if (skipped > 0) this.log.info({ skipped }, 'banks not synced: their owners are not in ALLOWED_EMAILS');
    }
    const results: SyncOutcome[] = [];
    // Sequential on purpose: a household's worth of connections doesn't need parallelism,
    // and it keeps us far from provider rate limits.
    // One connection failing in a way syncOnce doesn't catch (e.g. a DB error) must not stop the rest.
    for (const c of connections) {
      try {
        results.push(await this.syncConnection(c.id));
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.log.error({ connectionId: c.id, err: error }, 'sync failed');
        results.push({ connectionId: c.id, ok: false, status: 'error', error });
      }
    }
    return results;
  }

  /**
   * How long after a start the first automatic sync is due, in ms: an interval after the bank that was synced longest ago,
   * so that restarts don't put it off. At least a minute, so that a server that keeps crashing doesn't keep calling the banks,
   * and at most the interval. A bank that fails for good (`error`) doesn't count, or every restart would sync.
   */
  async firstSyncDelay(intervalMinutes: number, now = Date.now()): Promise<number> {
    const interval = intervalMinutes * 60_000;
    const banks = await this.db.connection.findMany({
      where: { status: 'active', provider: { not: MANUAL_PROVIDER }, ...this.ownerAllowed() },
      select: { lastSyncedAt: true },
    });
    const due = banks.map((b) => (b.lastSyncedAt?.getTime() ?? 0) + interval - now);
    return Math.max(60_000, Math.min(interval, ...due));
  }

  async syncByExternalId(provider: ProviderName, externalId: string): Promise<SyncOutcome | null> {
    const conn = await this.db.connection.findUnique({ where: { provider_externalId: { provider, externalId } } });
    return conn ? this.syncConnection(conn.id) : null;
  }

  async markStatus(provider: ProviderName, externalId: string, status: ConnectionStatus, reason: string | null) {
    await this.db.connection.updateMany({ where: { provider, externalId }, data: { status, statusReason: reason } });
  }

  /** The owner took back access to one account. A later sync reopens it if the provider reports it again. */
  async markAccountClosed(provider: ProviderName, connectionExternalId: string, accountExternalId: string) {
    await this.db.account.updateMany({
      where: { externalId: accountExternalId, connection: { provider, externalId: connectionExternalId } },
      data: { isClosed: true },
    });
  }

  // ─── internals ──────────────────────────────────────────────────────────────

  /** Limits a query to the banks of people who may sign in, or null when everyone may. */
  private ownerAllowed(): Prisma.ConnectionWhereInput | null {
    return this.allowedEmails && { user: { accessEmails: { some: { email: { in: [...this.allowedEmails] } } } } };
  }

  private async syncOnce(connectionId: string): Promise<SyncOutcome> {
    const conn = await this.db.connection.findUnique({ where: { id: connectionId } });
    if (!conn) return { connectionId, ok: false, status: 'error', error: 'connection not found' };
    if (conn.status === 'disconnected' || conn.status === 'reauth_required') {
      return { connectionId, ok: false, status: conn.status as ConnectionStatus, error: conn.statusReason ?? conn.status };
    }
    // Debts added by hand have no bank to ask: nothing to do.
    if (conn.provider === MANUAL_PROVIDER) {
      return { connectionId, ok: true, status: 'active', accounts: await this.db.account.count({ where: { connectionId } }) };
    }
    if (!conn.accessTokenCiphertext) return this.handleFailure(conn, new Error('No access token is stored for this connection.'));

    try {
      const provider = this.providers.get(conn.provider as ProviderName);
      const creds = {
        accessToken: this.cipher.decrypt(conn.accessTokenCiphertext, connectionAad(conn.provider, conn.externalId)),
        externalId: conn.externalId,
      };
      // Network first, then one DB transaction. The cursor only advances if every row it
      // covers was written, so a crash mid-sync just replays the same delta next time.
      const readAt = await this.balancesReadAt(connectionId, provider, creds); // before the balances, so they can't be older
      // Accounts after transactions, so one opened between the two calls is listed.
      const txns = await provider.syncTransactions(creds, conn.transactionsCursor);
      const accounts = await provider.fetchAccounts(creds);
      const debts = await provider.fetchDebtProfiles(creds);

      const { unlisted, ...stats } = await this.db.$transaction((tx) => this.persist(tx, conn, accounts, readAt, txns, debts), {
        timeout: 120_000,
        maxWait: 10_000,
      });

      this.log.info({ connectionId, provider: conn.provider, ...stats }, 'sync ok');
      if (unlisted > 0) this.log.warn({ connectionId, transactions: unlisted }, 'saved transactions on accounts the bank did not list');
      if (conn.institutionName === UNKNOWN_INSTITUTION_NAME) await this.fillInstitution(connectionId, provider, creds);
      return { connectionId, ok: true, status: 'active', accounts: accounts.length, ...stats };
    } catch (err) {
      return this.handleFailure(conn, err);
    }
  }

  /** Asked only for a bank with a deposit account: the household plan is the only one to use it, for checking. */
  private async balancesReadAt(connectionId: string, provider: DataProvider, creds: ProviderCredentials): Promise<Date | null> {
    const deposits = await this.db.account.count({ where: { connectionId, type: 'depository' } });
    return deposits > 0 ? ((await provider.balancesReadAt?.(creds)) ?? null) : null;
  }

  /** Runs once the sync's data is stored, and never throws: a missing name must not turn a good sync into a failed one. */
  private async fillInstitution(connectionId: string, provider: DataProvider, creds: ProviderCredentials): Promise<void> {
    try {
      const found = await provider.lookUpInstitution?.(creds);
      if (!found?.institutionName) return;
      // updateMany: the connection may have been removed, or named by a re-link, meanwhile.
      await this.db.connection.updateMany({
        where: { id: connectionId, institutionName: UNKNOWN_INSTITUTION_NAME },
        data: { institutionId: found.institutionId ?? undefined, institutionName: found.institutionName },
      });
    } catch (err) {
      this.log.warn({ connectionId, err: err instanceof Error ? err.message : String(err) }, 'could not fill in the bank name');
    }
  }

  private async persist(
    tx: Tx,
    conn: Connection,
    accounts: NormalizedAccount[],
    readAt: Date | null,
    txns: TransactionSyncResult,
    debts: NormalizedDebtProfile[],
  ): Promise<{ upserted: number; removed: number; categorized: number; linked: number; billsPaid: number; unlisted: number }> {
    const now = new Date();
    const accountIds = new Map<string, string>(); // externalId -> our id

    for (const a of accounts) {
      const where = { connectionId_externalId: { connectionId: conn.id, externalId: a.externalId } };
      const currentBalanceCents = heldOrOwedCents(a);
      const before = await tx.account.findUnique({ where, select: { currentBalanceCents: true, paidOffAt: true, balanceReadAt: true } });
      // No balance this time: keep the last known one, with its own date, rather than count the account as $0.
      const keepLast = currentBalanceCents === null && (before?.currentBalanceCents ?? null) !== null;
      // Not known this time: assume an old one, but never older than an earlier sync already knew.
      const balanceReadAt = readAt ?? new Date(Math.max(now.getTime() - UNKNOWN_BALANCE_AGE_MS, before?.balanceReadAt?.getTime() ?? 0));
      const balance =
        currentBalanceCents === null
          ? { currentBalanceCents, availableBalanceCents: a.availableBalanceCents, balanceAsOf: null, balanceReadAt: null }
          : { currentBalanceCents, availableBalanceCents: a.availableBalanceCents, balanceAsOf: now, balanceReadAt };
      const data = {
        name: a.name,
        officialName: a.officialName,
        mask: a.mask,
        type: a.type,
        subtype: a.subtype,
        currency: a.currency,
        isClosed: a.isClosed,
        creditLimitCents: a.creditLimitCents,
        apyBps: a.apyBps,
        ...(keepLast ? {} : balance),
        // The bank's owner owns its accounts; setting it on update too repairs rows from before ownership existed.
        userId: conn.userId,
      };
      // A debt whose balance reaches 0 is marked paid off (and unmarked when it owes again).
      const paidOffAt = before && DEBT_ACCOUNT_TYPES.has(a.type) ? paidOffChange(before.currentBalanceCents, currentBalanceCents, before.paidOffAt, now) : undefined;
      const row = await tx.account.upsert({
        where,
        create: { connectionId: conn.id, externalId: a.externalId, ...data },
        update: { ...data, paidOffAt },
      });
      accountIds.set(a.externalId, row.id);
      await tx.balanceSnapshot.create({
        data: {
          accountId: row.id,
          // As the bank sent it: a kept balance isn't a new reading.
          currentCents: a.currentBalanceCents,
          availableCents: a.availableBalanceCents,
          limitCents: a.creditLimitCents,
          capturedAt: now,
        },
      });
    }

    // Accounts the provider no longer reports (closed, or deselected in update mode).
    const notReturned = { connectionId: conn.id, externalId: { notIn: [...accountIds.keys()] } };
    await tx.account.updateMany({ where: notReturned, data: { isClosed: true } });
    const notReturnedIds = new Map((await tx.account.findMany({ where: notReturned, select: { id: true, externalId: true } })).map((a) => [a.externalId, a.id]));
    const unlistedTxns = txns.upserted.filter((t) => !accountIds.has(t.accountExternalId));
    // The cursor moves past these, so the bank won't send them again: an account never seen before gets a closed row to hold
    // them. The sync that lists it fills in and opens that row; one that never comes back holds up nothing.
    for (const t of unlistedTxns) {
      if (notReturnedIds.has(t.accountExternalId)) continue;
      const { id } = await tx.account.create({
        data: {
          connectionId: conn.id, externalId: t.accountExternalId, userId: conn.userId,
          name: UNLISTED_ACCOUNT_NAME, type: 'other', currency: t.currency, isClosed: true,
        },
      });
      notReturnedIds.set(t.accountExternalId, id);
    }
    const allAccountIds = new Map([...accountIds, ...notReturnedIds]);

    // Links older versions made from a charge to the card it is on. Before the rows below, so one sent again is filed as a purchase.
    await clearOwnChargeLinks(tx, allAccountIds.values());

    // The owner's saved merchant/description rules file new purchases (plain text matching, no AI).
    // Inside this DB transaction, so a sync that fails leaves no half-categorized rows behind.
    const autoCategory = await loadAutoCategorizer(tx, conn.userId);
    // Their saved payment rules link new payments to their debts, here too so the cursor only
    // advances with the links (and the manual balances they lower) written.
    const autoLink = await loadAutoLinker(tx, conn.userId);
    // Their tracked bills: a new payment that matches one marks it paid and moves its next due date.
    const recurringMatch = await loadRecurringMatcher(tx, conn.userId);
    /** Bills whose payments changed, refreshed (last paid, next due) once every row is written. */
    const touchedSeries = new Set<string>();
    // Before the rows below: an account that came back under a new id sends its payments again, and a manual balance must get
    // the old ones back before the new ones come off (it never goes below 0). Not a pending row that posts on such an account:
    // it takes its new id below.
    const posting = new Set(unlistedTxns.map((t) => t.pendingExternalId));
    let removed = await removeTransactions(tx, [...notReturnedIds.values()], txns.removedExternalIds.filter((id) => !posting.has(id)), touchedSeries, now);
    let billsPaid = 0;
    let upserted = 0;
    let categorized = 0;
    let linked = 0;
    for (const t of txns.upserted) {
      const accountId = allAccountIds.get(t.accountExternalId)!;
      if (t.pendingExternalId) await adoptPending(tx, accountId, t.pendingExternalId, t.externalId);
      await followAmount(tx, accountId, t, now);
      const data = {
        amountCents: t.amountCents,
        currency: t.currency,
        date: t.date,
        description: t.description,
        merchantName: t.merchantName,
        category: t.category,
        categoryDetailed: t.categoryDetailed,
        pending: t.pending,
        userId: conn.userId,
      };
      const row = await tx.transaction.upsert({
        where: { accountId_externalId: { accountId, externalId: t.externalId } },
        create: { accountId, externalId: t.externalId, ...data },
        update: data,
        select: { id: true, categorySource: true, categoryTargetId: true, linkedDebtAccountId: true, debtLinkSource: true, recurringSeriesId: true },
      });
      upserted++;
      if (row.recurringSeriesId !== null) touchedSeries.add(row.recurringSeriesId); // its date or amount may have changed
      else if (!t.pending) {
        // Posted payments only: a pending one may come back under a new id.
        const seriesId = isUsd(t) ? recurringMatch(t) : null;
        if (seriesId && (await tx.transaction.updateMany({ where: { id: row.id, recurringSeriesId: null }, data: { recurringSeriesId: seriesId } })).count > 0) {
          touchedSeries.add(seriesId);
          billsPaid++;
        }
      }
      // Only posted payments never linked or unlinked before: a pending one may come back under a new id.
      let isLinked = row.linkedDebtAccountId !== null;
      if (!isLinked && row.debtLinkSource === null && !t.pending) {
        const payment = { id: row.id, amountCents: t.amountCents, currency: t.currency, accountId, date: t.date };
        const hit = autoLink({ ...payment, description: t.description, merchantName: t.merchantName });
        if (hit && (await linkPayment(tx, payment, hit.debt, 'rule', hit.ruleId, now))) {
          isLinked = true;
          linked++;
        }
      }
      // Only purchases never categorized: a category set by hand, or by a rule before, stays. Debt payments never are.
      const filed = !isLinked && row.categorySource === null && row.categoryTargetId === null ? autoCategory(t) : null;
      if (filed) {
        categorized += (
          await tx.transaction.updateMany({
            where: { id: row.id, categorySource: null, categoryTargetId: null, splits: { none: {} } },
            data: { categoryTargetId: filed.categoryTargetId, categorySource: 'rule', categoryRuleId: filed.ruleId },
          })
        ).count;
      }
    }

    // Last, so that a pending row can first take the id it posted under.
    removed += await removeTransactions(tx, [...allAccountIds.values()], txns.removedExternalIds, touchedSeries, now);
    await refreshSeries(tx, touchedSeries);

    for (const d of debts) {
      const accountId = accountIds.get(d.accountExternalId);
      if (!accountId) continue;
      const data = {
        aprBps: d.aprBps,
        aprsJson: JSON.stringify(d.aprs),
        minimumPaymentCents: d.minimumPaymentCents,
        nextPaymentDueDate: d.nextPaymentDueDate,
        lastStatementBalanceCents: d.lastStatementBalanceCents,
        lastStatementDate: d.lastStatementDate,
        lastPaymentCents: d.lastPaymentCents,
        lastPaymentDate: d.lastPaymentDate,
        isOverdue: d.isOverdue,
        loanDetailsJson: d.loanDetails ? JSON.stringify(d.loanDetails) : null,
      };
      await tx.debtProfile.upsert({ where: { accountId }, create: { accountId, ...data }, update: data });
    }

    await tx.connection.update({
      where: { id: conn.id },
      data: {
        transactionsCursor: txns.nextCursor,
        lastSyncedAt: now,
        lastSyncError: null,
        status: 'active',
        statusReason: null,
      },
    });

    return { upserted, removed, categorized, linked, billsPaid, unlisted: unlistedTxns.length };
  }

  private async handleFailure(conn: Connection, err: unknown): Promise<SyncOutcome> {
    const message = err instanceof Error ? err.message : String(err);
    let status: ConnectionStatus = conn.status as ConnectionStatus;

    if (err instanceof ProviderError) {
      if (err.kind === 'reauth_required') status = 'reauth_required';
      else if (err.kind === 'disconnected') status = 'disconnected';
      else if (err.kind === 'fatal') status = 'error';
      // transient / rate_limited: leave status alone; the next scheduled run retries.
    } else {
      status = 'error';
    }

    // updateMany: the connection may have been removed while it synced.
    await this.db.connection.updateMany({
      where: { id: conn.id },
      data: {
        status,
        statusReason: err instanceof ProviderError ? err.code : null,
        lastSyncError: message.slice(0, 1000),
      },
    });
    const level = status === conn.status ? 'warn' : 'error';
    this.log[level]({ connectionId: conn.id, provider: conn.provider, status, err: message }, 'sync failed');
    return { connectionId: conn.id, ok: false, status, error: message };
  }
}

/**
 * A pending payment can post under a new id. Gives the stored pending row that id, so its category,
 * sharing, splits and debt link stay (`followAmount` then moves them to the posted amount). Does
 * nothing on a replay: the posted row is already stored, and the pending one is removed by itself.
 */
async function adoptPending(
  tx: Tx,
  accountId: string,
  pendingExternalId: string,
  postedExternalId: string,
): Promise<void> {
  const pending = await tx.transaction.findUnique({
    where: { accountId_externalId: { accountId, externalId: pendingExternalId } },
    select: { id: true },
  });
  if (!pending) return;
  const alreadyPosted = await tx.transaction.count({ where: { accountId, externalId: postedExternalId } });
  if (alreadyPosted > 0) return;
  await tx.transaction.update({ where: { id: pending.id }, data: { externalId: postedExternalId } });
}

/**
 * When the bank sends a new amount for a stored transaction, moves what depends on it: a linked
 * debt's balance and the split lines. Call before the new amount is written.
 */
async function followAmount(tx: Tx, accountId: string, t: { externalId: string; amountCents: number; date: string; pending: boolean }, now: Date): Promise<void> {
  const stored = await tx.transaction.findUnique({
    where: { accountId_externalId: { accountId, externalId: t.externalId } },
    select: { id: true, amountCents: true },
  });
  if (!stored || stored.amountCents === t.amountCents) return;
  // Whether a balance typed in reflects the payment depends on the date it posted with, not the hold's.
  await tx.transaction.update({ where: { id: stored.id }, data: { date: t.date, pending: t.pending } });
  await changeLinkedAmount(tx, stored.id, t.amountCents, now);
  await changeSplitAmount(tx, stored.id, t.amountCents);
}

/**
 * Deletes the transactions the provider removed from these accounts, and returns how many there were. Adds the bills they
 * paid to `touchedSeries`: the caller refreshes those once every row is written.
 */
async function removeTransactions(tx: Tx, accountIds: string[], externalIds: string[], touchedSeries: Set<string>, now: Date): Promise<number> {
  let count = 0;
  for (let i = 0; i < externalIds.length; i += DELETE_CHUNK) {
    const where = { accountId: { in: accountIds }, externalId: { in: externalIds.slice(i, i + DELETE_CHUNK) } };
    // A removed payment no longer pays its debt: put back what it took off a manual balance (unless that was typed in since).
    const gone = await tx.transaction.findMany({ where: { ...where, linkedDebtAccountId: { not: null } }, select: { id: true } });
    for (const g of gone) await unlinkPayment(tx, g.id, now, null);
    // A removed payment no longer pays its bill either.
    const paidBills = await tx.transaction.findMany({ where: { ...where, recurringSeriesId: { not: null } }, select: { recurringSeriesId: true } });
    for (const b of paidBills) touchedSeries.add(b.recurringSeriesId!);
    count += (await tx.transaction.deleteMany({ where })).count;
  }
  return count;
}
