import type { Db } from '../db.js';
import { MANUAL_PROVIDER, UNKNOWN_INSTITUTION_NAME } from '../domain/types.js';
import { connectionAad, type TokenCipher } from '../lib/crypto.js';
import type { Providers } from '../providers/registry.js';
import { rememberRemovedPayments } from './debtPaymentService.js';
import type { SyncService } from './syncService.js';

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** Owns the lifecycle of a Connection (Plaid Item): link → (re-auth)* → remove. */
export class ConnectionService {
  constructor(
    private readonly db: Db,
    private readonly providers: Providers,
    private readonly cipher: TokenCipher,
    private readonly sync: SyncService,
  ) {}

  async plaidLinkToken(userId: string, connectionId?: string): Promise<string> {
    await this.requireUser(userId);
    const plaid = this.requirePlaid();
    if (!connectionId) return plaid.createLinkToken({ userId });
    const conn = await this.requireConnection(connectionId, userId);
    return plaid.createLinkToken({ userId, accessToken: this.decrypt(conn) });
  }

  async plaidExchange(userId: string, publicToken: string) {
    await this.requireUser(userId);
    const r = await this.requirePlaid().exchangePublicToken(publicToken);
    const accessTokenCiphertext = this.cipher.encrypt(r.accessToken, connectionAad('plaid', r.itemId));
    const conn = await this.db.connection.upsert({
      where: { provider_externalId: { provider: 'plaid', externalId: r.itemId } },
      create: {
        userId,
        provider: 'plaid',
        externalId: r.itemId,
        institutionId: r.institutionId,
        institutionName: r.institutionName ?? UNKNOWN_INSTITUTION_NAME,
        accessTokenCiphertext,
      },
      // Re-linking the same Item: keep history, refresh the token, clear error state.
      // Prisma leaves undefined fields alone, so a failed lookup doesn't erase a name we have.
      update: {
        userId,
        institutionId: r.institutionId ?? undefined,
        institutionName: r.institutionName ?? undefined,
        accessTokenCiphertext,
        status: 'active',
        statusReason: null,
        lastSyncError: null,
      },
    });
    // A bank re-linked by a different member moves to them, with everything under it.
    const notTheirs = { OR: [{ userId: null }, { userId: { not: userId } }] };
    await this.db.account.updateMany({ where: { connectionId: conn.id, ...notTheirs }, data: { userId } });
    await this.db.transaction.updateMany({ where: { account: { connectionId: conn.id }, ...notTheirs }, data: { userId } });
    const sync = await this.sync.syncConnection(conn.id);
    // The sync may have found a name the exchange couldn't.
    const synced = await this.db.connection.findUnique({ where: { id: conn.id }, select: { institutionName: true } });
    return { connectionId: conn.id, institutionName: synced?.institutionName ?? conn.institutionName, sync };
  }

  /** Call after the user finishes Plaid Link update mode. */
  async reauthComplete(userId: string, connectionId: string) {
    await this.requireConnection(connectionId, userId);
    await this.db.connection.update({ where: { id: connectionId }, data: { status: 'active', statusReason: null } });
    return this.sync.syncConnection(connectionId);
  }

  async remove(userId: string, connectionId: string) {
    const conn = await this.requireConnection(connectionId, userId);
    // Debts added by hand: no bank to tell.
    if (conn.provider === MANUAL_PROVIDER) {
      await this.db.connection.delete({ where: { id: connectionId } });
      return;
    }
    // Revoke upstream first (stops Plaid access and billing for this Item); only then forget the token.
    // On Plaid's Trial plan this does NOT free an Item slot: every Production access token ever
    // created counts toward the cap. To fix a broken login, use update mode (plaidLinkToken with
    // connectionId) instead of remove + re-add.
    await this.requirePlaid().revoke({ accessToken: this.decrypt(conn), externalId: conn.externalId });
    await this.db.$transaction(async (tx) => {
      await rememberRemovedPayments(tx, connectionId);
      await tx.connection.delete({ where: { id: connectionId } });
    });
  }

  private decrypt(conn: { accessTokenCiphertext: string | null; provider: string; externalId: string }) {
    if (!conn.accessTokenCiphertext) throw new HttpError(400, 'This connection has no bank login.');
    return this.cipher.decrypt(conn.accessTokenCiphertext, connectionAad(conn.provider, conn.externalId));
  }

  private requirePlaid() {
    if (!this.providers.plaid) throw new HttpError(400, 'Plaid is not configured');
    return this.providers.plaid;
  }

  private async requireUser(userId: string) {
    const user = await this.db.user.findUnique({ where: { id: userId } });
    if (!user) throw new HttpError(404, 'User not found');
    return user;
  }

  private async requireConnection(connectionId: string, userId: string) {
    const conn = await this.db.connection.findUnique({ where: { id: connectionId } });
    if (!conn || conn.userId !== userId) throw new HttpError(404, 'Connection not found');
    return conn;
  }
}
