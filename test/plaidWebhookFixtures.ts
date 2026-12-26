import { createHash } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { PlaidClient } from 'plaid';
import { vi } from 'vitest';

/** The claim Plaid makes about the body: the SHA-256 of its exact bytes. */
export const bodyHash = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex');

/** A webhook signing key made for the test, with its public half in the shape Plaid returns. */
export async function webhookKey(kid: string) {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), alg: 'ES256', use: 'sig', kid, created_at: 1_700_000_000, expired_at: null as number | null };
  return {
    kid,
    privateKey,
    /** What Plaid answers for this key. Set `expired_at` to retire it. */
    jwk,
    /** The `Plaid-Verification` header for a body, signed now. `issuedAt` is in Unix seconds. */
    sign: (body: string, issuedAt = Math.floor(Date.now() / 1000)) =>
      new SignJWT({ request_body_sha256: bodyHash(body) }).setProtectedHeader({ alg: 'ES256', kid, typ: 'JWT' }).setIssuedAt(issuedAt).sign(privateKey),
  };
}

/**
 * A Plaid client that only serves verification keys and never leaves the process. Each call answers with a copy
 * of the key as it is then, like a real response. `fetchKey` counts the calls and can be made to fail.
 */
export function fakeKeyClient(...keys: Awaited<ReturnType<typeof webhookKey>>[]) {
  const fetchKey = vi.fn(async ({ key_id }: { key_id: string }) => {
    const key = keys.find((k) => k.kid === key_id);
    if (!key) throw new Error('INVALID_WEBHOOK_VERIFICATION_KEY_ID');
    return { key: { ...key.jwk } };
  });
  return { client: { webhook: { getVerificationKey: fetchKey } } as unknown as PlaidClient, fetchKey };
}
