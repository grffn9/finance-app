import { createHmac, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { safeEqual } from '../../lib/crypto.js';

const WEBHOOK_TOLERANCE_SECONDS = 3 * 60;

/**
 * Verifies `Teller-Signature: t=<unix>,v1=<sig>[,v1=<sig>...]`.
 * Signed message is `${t}.${rawBody}`, HMAC-SHA256 with any non-expired signing secret.
 * Multiple v1 values appear during secret rotation; any match passes.
 */
export function verifyTellerWebhook(
  rawBody: string,
  header: string | undefined,
  secrets: string[],
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!header || secrets.length === 0) return false;
  let timestamp: string | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || !/^\d+$/.test(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return false;

  const message = `${timestamp}.${rawBody}`;
  return secrets.some((secret) => {
    const mac = createHmac('sha256', secret).update(message, 'utf8').digest();
    // Teller's docs don't pin the encoding; hex is what they send in practice. Accepting
    // base64 too costs nothing security-wise (same MAC, different spelling).
    const candidates = [mac.toString('hex'), mac.toString('base64')];
    return signatures.some((sig) => candidates.some((c) => safeEqual(c, sig)));
  });
}

// Ed25519 SubjectPublicKeyInfo DER prefix; a raw 32-byte key is appended to it.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function parseEd25519PublicKey(input: string): KeyObject {
  const trimmed = input.trim();
  if (trimmed.includes('BEGIN PUBLIC KEY')) return createPublicKey(trimmed);
  const raw = /^[0-9a-f]{64}$/i.test(trimmed) ? Buffer.from(trimmed, 'hex') : Buffer.from(trimmed, 'base64');
  const der = raw.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, raw]) : raw;
  return createPublicKey({ key: der, format: 'der', type: 'spki' });
}

export interface TellerEnrollmentProof {
  nonce: string;
  accessToken: string;
  userId: string;
  enrollmentId: string;
  environment: string;
  signatures: string[];
}

/**
 * Proves an enrollment payload POSTed from the browser really came from Teller Connect for
 * the session we started (nonce), not a replayed or forged token.
 * Signed message: `${nonce}.${accessToken}.${userId}.${enrollmentId}.${environment}`, Ed25519.
 */
export function verifyTellerEnrollment(proof: TellerEnrollmentProof, publicKey: KeyObject): boolean {
  const message = Buffer.from(
    [proof.nonce, proof.accessToken, proof.userId, proof.enrollmentId, proof.environment].join('.'),
    'utf8',
  );
  return proof.signatures.some((sig) => {
    const bytes = /^[0-9a-f]{128}$/i.test(sig) ? Buffer.from(sig, 'hex') : Buffer.from(sig, 'base64');
    try {
      return verify(null, message, publicKey, bytes);
    } catch {
      return false;
    }
  });
}
