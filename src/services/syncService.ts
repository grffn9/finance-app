import type { Connection, Prisma } from '@prisma/client';
import type { Db } from '../db.js';
import type { ConnectionStatus, NormalizedAccount, NormalizedDebtProfile, ProviderName, TransactionSyncResult } from '../domain/types.js';
import { connectionAad, type TokenCipher } from '../lib/crypto.js';
import { KeyedSerializer } from '../lib/keyedSerializer.js';
import type { Providers } from '../providers/registry.js';
import { ProviderError } from '../providers/types.js';

type Tx = Prisma.TransactionClient;

export interface SyncOutcome {
  connectionId: string;
  ok: boolean;
  status: ConnectionStatus;
  accounts?: number;
  upserted?: number;
  removed?: number;
  error?: string;
}

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

const DELETE_CHUNK = 500;

export class SyncService {
  private readonly serializer = new KeyedSerializer();
  private readonly lastOutcome = new Map<string, SyncOutcome>();

  constructor(
    private readonly db: Db,
    private readonly providers: Providers,
    private readonly cipher: TokenCipher,
    private readonly log: Logger,
  ) {}

  /** Safe to call concurrently / repeatedly: calls for the same connection are serialized and coalesced. */
  async syncConnection(connectionId: string): Promise<SyncOutcome> {
    // Coalesced callers share one run, so read the result from the map rather than a closure.
    await this.serializer.run(connectionId, async () => {
      this.lastOutcome.set(connectionId, await this.syncOnce(connectionId));
    });
    return this.lastOutcome.get(connectionId)!;
  }

  async syncAll(): Promise<SyncOutcome[]> {
    const connections = await this.db.connection.findMany({
      where: { status: { in: ['active', 'error'] } },
      select: { id: true },
    });
    const results: SyncOutcome[] = [];
    // Sequential on purpose: a household's worth of connections doesn't need parallelism,
    // and it keeps us far from provider rate limits.
    for (const c of connections) results.push(await this.syncConnection(c.id));
    return results;
  }

  async syncByExternalId(provider: ProviderName, externalId: string): Promise<SyncOutcome | null> {
    const conn = await this.db.connection.findUnique({ where: { provider_externalId: { provider, externalId } } });
    return conn ? this.syncConnection(conn.id) : null;
  }

  async markStatus(provider: ProviderName, externalId: string, status: ConnectionStatus, reason: string | null) {
    await this.db.connection.updateMany({ where: { provider, externalId }, data: { status, statusReason: reason } });
  }

  // ─── internals ──────────────────────────────────────────────────────────────

  private async syncOnce(connectionId: string): Promise<SyncOutcome> {
    const conn = await this.db.connection.findUnique({ where: { id: connectionId } });
    if (!conn) return { connectionId, ok: false, status: 'error', error: 'connection not found' };
    if (conn.status === 'disconnected' || conn.status === 'reauth_required') {
      return { connectionId, ok: false, status: conn.status as ConnectionStatus, error: conn.statusReason ?? conn.status };
    }

    const provider = this.providers.get(conn.provider as ProviderName);
    const creds = {
      accessToken: this.cipher.decrypt(conn.accessTokenCiphertext, connectionAad(conn.provider, conn.externalId)),
      externalId: conn.externalId,
    };

    try {
      // Network first, then one DB transaction. The cursor only advances if every row it
      // covers was written — a crash mid-sync just replays the same delta next time.
      const accounts = await provider.fetchAccounts(creds);
      const txns = await provider.syncTransactions(creds, conn.transactionsCursor, accounts);
      const debts = await provider.fetchDebtProfiles(creds);

      const stats = await this.db.$transaction((tx) => this.persist(tx, conn, accounts, txns, debts), {
        timeout: 120_000,
        maxWait: 10_000,
      });

      this.log.info({ connectionId, provider: conn.provider, ...stats }, 'sync ok');
      return { connectionId, ok: true, status: 'active', accounts: accounts.length, ...stats };
    } catch (err) {
      return this.handleFailure(conn, err);
    }
  }

  private async persist(
    tx: Tx,
    conn: Connection,
    accounts: NormalizedAccount[],
    txns: TransactionSyncResult,
    debts: NormalizedDebtProfile[],
  ): Promise<{ upserted: number; removed: number }> {
    const now = new Date();
    const accountIds = new Map<string, string>(); // externalId -> our id

    for (const a of accounts) {
      const data = {
        name: a.name,
        officialName: a.officialName,
        mask: a.mask,
        type: a.type,
        subtype: a.subtype,
        currency: a.currency,
        isClosed: a.isClosed,
        currentBalanceCents: a.currentBalanceCents,
        availableBalanceCents: a.availableBalanceCents,
        creditLimitCents: a.creditLimitCents,
        balanceAsOf: now,
      };
      const row = await tx.account.upsert({
        where: { connectionId_externalId: { connectionId: conn.id, externalId: a.externalId } },
        create: { connectionId: conn.id, externalId: a.externalId, ...data },
        update: data,
      });
      accountIds.set(a.externalId, row.id);
      await tx.balanceSnapshot.create({
        data: {
          accountId: row.id,
          currentCents: a.currentBalanceCents,
          availableCents: a.availableBalanceCents,
          limitCents: a.creditLimitCents,
          capturedAt: now,
        },
      });
    }

    // Accounts the provider no longer reports (closed, or deselected in update mode).
    await tx.account.updateMany({
      where: { connectionId: conn.id, externalId: { notIn: [...accountIds.keys()] } },
      data: { isClosed: true },
    });

    let upserted = 0;
    for (const t of txns.upserted) {
      const accountId = accountIds.get(t.accountExternalId);
      if (!accountId) continue; // transaction for an account the user didn't share
      const data = {
        amountCents: t.amountCents,
        currency: t.currency,
        date: t.date,
        description: t.description,
        merchantName: t.merchantName,
        category: t.category,
        pending: t.pending,
      };
      await tx.transaction.upsert({
        where: { accountId_externalId: { accountId, externalId: t.externalId } },
        create: { accountId, externalId: t.externalId, ...data },
        update: data,
      });
      upserted++;
    }

    let removed = 0;
    const scopeAccountIds = [...accountIds.values()];
    if (txns.kind === 'delta') {
      removed += await deleteInChunks(tx, txns.removedExternalIds, (ids) => ({
        accountId: { in: scopeAccountIds },
        externalId: { in: ids },
      }));
    } else {
      // Window reconciliation: the provider's response is the whole truth for the window.
      const windowAccounts = txns.accountExternalIds.map((e) => accountIds.get(e)).filter((x): x is string => !!x);
      const seen = new Set(txns.upserted.map((t) => `${t.accountExternalId}|${t.externalId}`));
      const extByAccountId = new Map([...accountIds].map(([ext, id]) => [id, ext]));
      const existing = await tx.transaction.findMany({
        where: { accountId: { in: windowAccounts }, date: { gte: txns.windowStart } },
        select: { id: true, accountId: true, externalId: true },
      });
      const stale = existing.filter((e) => !seen.has(`${extByAccountId.get(e.accountId)}|${e.externalId}`)).map((e) => e.id);
      removed += await deleteInChunks(tx, stale, (ids) => ({ id: { in: ids } }));
    }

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

    return { upserted, removed };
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

    await this.db.connection.update({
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

async function deleteInChunks(
  tx: Tx,
  ids: string[],
  where: (chunk: string[]) => Prisma.TransactionWhereInput,
): Promise<number> {
  let count = 0;
  for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
    const res = await tx.transaction.deleteMany({ where: where(ids.slice(i, i + DELETE_CHUNK)) });
    count += res.count;
  }
  return count;
}
