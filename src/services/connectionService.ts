import { randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { Env } from '../config/env.js';
import type { Db } from '../db.js';
import type { ProviderName } from '../domain/types.js';
import { connectionAad, type TokenCipher } from '../lib/crypto.js';
import type { Providers } from '../providers/registry.js';
import { parseEd25519PublicKey, verifyTellerEnrollment } from '../providers/teller/signatures.js';
import type { SyncService } from './syncService.js';

const NONCE_TTL_MS = 15 * 60 * 1000;

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface TellerEnrollmentInput {
  userId: string;
  nonce: string;
  accessToken: string;
  tellerUserId: string;
  enrollmentId: string;
  institutionName: string;
  signatures?: string[];
}

/** Owns the lifecycle of a Connection: link → (re-auth)* → remove. */
export class ConnectionService {
  private readonly tellerNonces = new Map<string, { userId: string; expiresAt: number }>();
  private readonly tellerSigningKey: KeyObject | undefined;

  constructor(
    private readonly db: Db,
    private readonly env: Env,
    private readonly providers: Providers,
    private readonly cipher: TokenCipher,
    private readonly sync: SyncService,
  ) {
    this.tellerSigningKey = env.TELLER_TOKEN_SIGNING_KEY ? parseEd25519PublicKey(env.TELLER_TOKEN_SIGNING_KEY) : undefined;
  }

  // ─── Plaid ──────────────────────────────────────────────────────────────────

  async plaidLinkToken(userId: string, connectionId?: string): Promise<string> {
    await this.requireUser(userId);
    const plaid = this.requirePlaid();
    if (!connectionId) return plaid.createLinkToken({ userId });
    const conn = await this.requireConnection(connectionId, userId, 'plaid');
    return plaid.createLinkToken({ userId, accessToken: this.decrypt(conn) });
  }

  async plaidExchange(userId: string, publicToken: string) {
    await this.requireUser(userId);
    const r = await this.requirePlaid().exchangePublicToken(publicToken);
    const conn = await this.saveConnection(userId, 'plaid', r.itemId, r.institutionId, r.institutionName, r.accessToken);
    const sync = await this.sync.syncConnection(conn.id);
    return { connectionId: conn.id, institutionName: r.institutionName, sync };
  }

  // ─── Teller ─────────────────────────────────────────────────────────────────

  async tellerSession(userId: string, connectionId?: string) {
    await this.requireUser(userId);
    if (!this.providers.teller || !this.env.TELLER_APPLICATION_ID) throw new HttpError(400, 'Teller is not configured');
    this.pruneNonces();
    const nonce = randomBytes(24).toString('base64url');
    this.tellerNonces.set(nonce, { userId, expiresAt: Date.now() + NONCE_TTL_MS });

    let enrollmentId: string | undefined;
    if (connectionId) enrollmentId = (await this.requireConnection(connectionId, userId, 'teller')).externalId;

    return {
      applicationId: this.env.TELLER_APPLICATION_ID,
      environment: this.env.TELLER_ENV,
      nonce,
      enrollmentId,
      capitalOneInstitutionId: this.env.TELLER_CAPITAL_ONE_INSTITUTION_ID ?? null,
    };
  }

  async tellerEnroll(input: TellerEnrollmentInput) {
    await this.requireUser(input.userId);
    const session = this.tellerNonces.get(input.nonce);
    this.tellerNonces.delete(input.nonce); // single use, pass or fail
    if (!session || session.userId !== input.userId || session.expiresAt < Date.now()) {
      throw new HttpError(400, 'Unknown or expired Teller session; start Connect again');
    }
    if (this.tellerSigningKey) {
      const ok = verifyTellerEnrollment(
        {
          nonce: input.nonce,
          accessToken: input.accessToken,
          userId: input.tellerUserId,
          enrollmentId: input.enrollmentId,
          environment: this.env.TELLER_ENV,
          signatures: input.signatures ?? [],
        },
        this.tellerSigningKey,
      );
      if (!ok) throw new HttpError(400, 'Teller enrollment signature did not verify');
    }

    const conn = await this.saveConnection(input.userId, 'teller', input.enrollmentId, null, input.institutionName, input.accessToken);
    const sync = await this.sync.syncConnection(conn.id);
    return { connectionId: conn.id, institutionName: input.institutionName, sync };
  }

  // ─── Shared ─────────────────────────────────────────────────────────────────

  /** Call after the user finishes Plaid update mode / Teller Connect in update mode. */
  async reauthComplete(userId: string, connectionId: string) {
    await this.requireConnection(connectionId, userId);
    await this.db.connection.update({ where: { id: connectionId }, data: { status: 'active', statusReason: null } });
    return this.sync.syncConnection(connectionId);
  }

  async remove(userId: string, connectionId: string) {
    const conn = await this.requireConnection(connectionId, userId);
    const accounts = await this.db.account.findMany({ where: { connectionId }, select: { externalId: true } });
    // Revoke upstream first so we stop being billed; only then forget the token.
    await this.providers.get(conn.provider as ProviderName).revoke(
      { accessToken: this.decrypt(conn), externalId: conn.externalId },
      accounts.map((a) => a.externalId),
    );
    await this.db.connection.delete({ where: { id: connectionId } });
  }

  private async saveConnection(
    userId: string,
    provider: ProviderName,
    externalId: string,
    institutionId: string | null,
    institutionName: string,
    accessToken: string,
  ) {
    const accessTokenCiphertext = this.cipher.encrypt(accessToken, connectionAad(provider, externalId));
    return this.db.connection.upsert({
      where: { provider_externalId: { provider, externalId } },
      create: { userId, provider, externalId, institutionId, institutionName, accessTokenCiphertext },
      // Re-linking the same login: keep history, refresh the token, clear error state.
      update: { userId, institutionId, institutionName, accessTokenCiphertext, status: 'active', statusReason: null, lastSyncError: null },
    });
  }

  private decrypt(conn: { accessTokenCiphertext: string; provider: string; externalId: string }) {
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

  private async requireConnection(connectionId: string, userId: string, provider?: ProviderName) {
    const conn = await this.db.connection.findUnique({ where: { id: connectionId } });
    if (!conn || conn.userId !== userId || (provider && conn.provider !== provider)) {
      throw new HttpError(404, 'Connection not found');
    }
    return conn;
  }

  private pruneNonces() {
    const now = Date.now();
    for (const [k, v] of this.tellerNonces) if (v.expiresAt < now) this.tellerNonces.delete(k);
  }
}
