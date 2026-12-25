import { createHash } from 'node:crypto';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';
import type { PlaidApi } from 'plaid';
import { safeEqual } from '../../lib/crypto.js';

type VerificationKey = JWK & { expired_at?: number | null };

/** How long a fetched key is trusted before Plaid is asked again whether it has been retired. */
const KEY_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Verifies the `Plaid-Verification` JWT on incoming webhooks.
 * https://plaid.com/docs/api/webhooks/webhook-verification/
 *
 * 1. Header alg must be ES256; look up the signing key by `kid` (cached for up to an hour).
 * 2. Verify the JWT signature and that it is < 5 minutes old.
 * 3. The `request_body_sha256` claim must equal SHA-256 of the exact raw body bytes.
 */
export class PlaidWebhookVerifier {
  private readonly keys = new Map<string, { jwk: VerificationKey; fetchedAt: number }>();

  constructor(private readonly client: PlaidApi) {}

  async verify(rawBody: string, jwt: string | undefined): Promise<boolean> {
    if (!jwt) return false;
    try {
      const header = decodeProtectedHeader(jwt);
      if (header.alg !== 'ES256' || !header.kid) return false;

      const jwk = await this.signingKey(header.kid);
      if (jwk.expired_at) return false;

      const key = await importJWK(jwk, 'ES256');
      const { payload } = await jwtVerify(jwt, key, { algorithms: ['ES256'], maxTokenAge: '5 min' });
      const claimed = payload['request_body_sha256'];
      if (typeof claimed !== 'string') return false;
      const actual = createHash('sha256').update(rawBody, 'utf8').digest('hex');
      return safeEqual(actual, claimed);
    } catch {
      return false;
    }
  }

  /** Throws when a key is due to be fetched and Plaid can't be asked, so the webhook is refused, not checked with an old key. */
  private async signingKey(kid: string): Promise<VerificationKey> {
    const cached = this.keys.get(kid);
    if (cached && Date.now() - cached.fetchedAt < KEY_MAX_AGE_MS) return cached.jwk;
    const fetchedAt = Date.now();
    const res = await this.client.webhookVerificationKeyGet({ key_id: kid });
    const jwk = res.data.key as unknown as VerificationKey;
    this.keys.set(kid, { jwk, fetchedAt });
    return jwk;
  }
}
