import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { safeEqual } from '../../lib/crypto.js';
import type { AppServices } from '../../container.js';
import type { LoginLimiter } from '../loginLimiter.js';
import { newMemberSchema, normalizeUsername, type PublicUser } from '../../services/authService.js';
import { HttpError } from '../../services/connectionService.js';

/** Who is calling: a person signed in with a session, or a script holding APP_API_KEY. */
export type Principal = { kind: 'user'; user: PublicUser } | { kind: 'apiKey' };

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

export const SESSION_COOKIE = 'finance_session';

/** `/api/*` routes that work without signing in. Logout is here so a stale cookie can still be cleared. */
const PUBLIC_API_ROUTES = new Set(['/api/auth/login', '/api/auth/logout']);
export const isPublicApiRoute = (route: string) => PUBLIC_API_ROUTES.has(route);

function bearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() || null : null;
}

function cookieToken(req: FastifyRequest): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === SESSION_COOKIE) {
      const value = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(value) || null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Works out who is calling. The API key is checked first (CLI, sync scripts, console.html), then a
 * session token from the Authorization header (mobile) or the HTTP-only cookie (web). Null when neither is valid.
 * With SIGN_IN_WITH_ACCESS the email Cloudflare Access verified is the person, and sessions aren't used.
 */
export async function authenticateRequest(req: FastifyRequest, env: Env, s: AppServices): Promise<Principal | null> {
  const bearer = bearerToken(req);
  if (bearer && safeEqual(bearer, env.APP_API_KEY)) return { kind: 'apiKey' };
  if (env.SIGN_IN_WITH_ACCESS) {
    return bearer || !req.accessEmail ? null : { kind: 'user', user: await s.auth.personForEmail(req.accessEmail) };
  }
  for (const token of [bearer, cookieToken(req)]) {
    if (!token) continue;
    const user = await s.auth.resolveSession(token);
    if (user) return { kind: 'user', user };
  }
  return null;
}

/**
 * Cloudflare's cookie can come along on a request another website makes the browser send, which the app's own
 * SameSite cookie never does. So when Access is the sign-in, a change needs a header other sites can't add.
 */
export function mayBeForged(req: FastifyRequest, env: Env, principal: Principal): boolean {
  return env.SIGN_IN_WITH_ACCESS && principal.kind === 'user' && !['GET', 'HEAD'].includes(req.method)
    && req.headers['x-requested-with'] !== 'XMLHttpRequest';
}

export function requireAdmin(req: FastifyRequest): void {
  const p = req.principal;
  if (!p || (p.kind === 'user' && !p.user.isAdmin)) throw new HttpError(403, 'Only an admin can do that');
}

function sessionCookie(env: Env, value: string, maxAgeSeconds: number): string {
  const secure = env.PUBLIC_BASE_URL?.startsWith('https://') ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

const noStore = (reply: FastifyReply) => reply.header('Cache-Control', 'no-store');

export function registerAuthRoutes(app: FastifyInstance, env: Env, s: AppServices, limiter: LoginLimiter) {
  app.post('/api/auth/login', async (req, reply) => {
    if (env.SIGN_IN_WITH_ACCESS) throw new HttpError(403, 'This site signs you in through Cloudflare. Reload the page.');
    const body = z.object({ username: z.string().min(1).max(200), password: z.string().min(1).max(256) }).parse(req.body);
    noStore(reply);
    const caller = req.accessEmail ?? '';
    const username = normalizeUsername(body.username);
    const waitSeconds = limiter.tryLogin(caller, username);
    if (waitSeconds > 0) {
      const minutes = Math.ceil(waitSeconds / 60);
      return reply.status(429).header('Retry-After', waitSeconds)
        .send({ error: `Too many tries to sign in. Wait ${minutes === 1 ? '1 minute' : `${minutes} minutes`} and try again.` });
    }
    const user = await s.auth.authenticate(username, body.password);
    if (!user) return reply.status(401).send({ error: 'Incorrect username or password' });
    limiter.succeeded(caller, username);
    const grant = await s.auth.createSession(user.id);
    reply.header('Set-Cookie', sessionCookie(env, grant.token, Math.max(1, Math.floor((grant.expiresAt.getTime() - Date.now()) / 1000))));
    // The token is also in the body for clients that can't use cookies (the mobile app sends it as a bearer token).
    return { user, token: grant.token, expiresAt: grant.expiresAt.toISOString() };
  });

  app.get('/api/auth/me', async (req, reply) => {
    noStore(reply);
    const p = req.principal!;
    return p.kind === 'user' ? { user: p.user } : { user: null, apiKey: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    for (const token of [bearerToken(req), cookieToken(req)]) {
      if (token && !safeEqual(token, env.APP_API_KEY)) await s.auth.destroySession(token);
    }
    return reply.header('Set-Cookie', sessionCookie(env, '', 0)).status(204).send();
  });

  // ─── Household members (admin only) ────────────────────────────────────────────

  app.get('/api/members', async (req) => {
    requireAdmin(req);
    return s.auth.listMembers();
  });

  app.post('/api/members', async (req, reply) => {
    requireAdmin(req);
    if (env.SIGN_IN_WITH_ACCESS) throw new HttpError(403, 'Nobody is added here. Everyone Cloudflare Access lets in gets their own profile.');
    const body = newMemberSchema.parse(req.body);
    return reply.status(201).send(await s.auth.createMember(body));
  });
}
