import { createHash } from 'node:crypto';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';
import type { PlaidApi } from 'plaid';
import { safeEqual } from '../../lib/crypto.js';

/**
 * Verifies the `Plaid-Verification` JWT on incoming webhooks.
 * https://plaid.com/docs/api/webhooks/webhook-verification/
 *
 * 1. Header alg must be ES256; look up the signing key by `kid` (cached).
 * 2. Verify the JWT signature and that it is < 5 minutes old.
 * 3. The `request_body_sha256` claim must equal SHA-256 of the exact raw body bytes.
 */
export class PlaidWebhookVerifier {
  private readonly keys = new Map<string, JWK & { expired_at?: number | null }>();

  constructor(private readonly client: PlaidApi) {}

  async verify(rawBody: string, jwt: string | undefined): Promise<boolean> {
    if (!jwt) return false;
    try {
      const header = decodeProtectedHeader(jwt);
      if (header.alg !== 'ES256' || !header.kid) return false;

      let jwk = this.keys.get(header.kid);
      if (!jwk) {
        const res = await this.client.webhookVerificationKeyGet({ key_id: header.kid });
        jwk = res.data.key as unknown as JWK & { expired_at?: number | null };
        this.keys.set(header.kid, jwk);
      }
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
}
