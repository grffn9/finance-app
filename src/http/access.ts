import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { AccessSettings } from '../config/env.js';

/** Cloudflare Access adds this signed token to every request it lets through. */
export const ACCESS_HEADER = 'cf-access-jwt-assertion';
const CLOCK_TOLERANCE_SECONDS = 60;

/** The verified, lower-case email of whoever sent the request, or why it was refused (safe to log: no token contents). */
export type AccessResult = { email: string } | { refused: string };
export type AccessCheck = (token: string | string[] | undefined) => Promise<AccessResult>;

/**
 * Checks Access tokens. Headers that only claim an email are never read.
 * `keys` defaults to the team's published keys, fetched when needed and cached.
 */
export function createAccessCheck(
  settings: AccessSettings,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', settings.issuer)),
): AccessCheck {
  return async (token) => {
    if (typeof token !== 'string' || !token) return { refused: 'no Access token' };
    try {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ['RS256'],
        issuer: settings.issuer,
        audience: settings.audience,
        requiredClaims: ['exp'],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      });
      const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
      return settings.allowedEmails.has(email) ? { email } : { refused: "the token's email is not in ALLOWED_EMAILS" };
    } catch (err) {
      return { refused: refusalReason(err) };
    }
  };
}

/** jose's error code and the name of the claim that failed, never its message or the claim's value. */
function refusalReason(err: unknown): string {
  if (!(err instanceof errors.JOSEError)) return "could not load Cloudflare's signing keys";
  const claim = err instanceof errors.JWTClaimValidationFailed || err instanceof errors.JWTExpired ? ` (${err.claim})` : '';
  return `${err.code}${claim}`;
}
