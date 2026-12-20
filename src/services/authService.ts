import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import { burnPasswordCheck, hashPassword, verifyPassword } from '../lib/password.js';
import { HttpError } from './connectionService.js';

/** How long a login lasts. */
export const SESSION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** `lastUsedAt` is refreshed at most this often, so reads don't turn into writes. */
const TOUCH_EVERY_MS = 10 * 60 * 1000;

export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2, 'Username must be at least 2 characters')
  .max(64)
  .regex(/^[a-z0-9._-]+$/, 'Username can use letters, numbers, dots, dashes and underscores');
/** How a typed username is looked up. The login limiter counts by the same form. */
export const normalizeUsername = (username: string) => username.trim().toLowerCase();
export const passwordSchema = z.string().min(8, 'Password must be at least 8 characters').max(256);
const displayNameSchema = z.string().trim().min(1).max(80);

export const newMemberSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
  displayName: displayNameSchema.optional(),
  isAdmin: z.boolean().optional(),
});
export type NewMember = z.infer<typeof newMemberSchema>;

/** What the API and the web UI see of a user: never the password hash. */
export interface PublicUser {
  id: string;
  displayName: string;
  username: string | null;
  isAdmin: boolean;
}
export const publicUserSelect = { id: true, displayName: true, username: true, isAdmin: true } as const;

export interface MemberRow extends PublicUser {
  createdAt: Date;
}
const memberSelect = { ...publicUserSelect, createdAt: true } as const;

export interface SessionGrant {
  /** Shown once: only its hash is stored. */
  token: string;
  expiresAt: Date;
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export class AuthService {
  constructor(private readonly db: Db) {}

  /** Adds a person who can log in. 409 when the username is taken. */
  async createMember(input: NewMember): Promise<MemberRow> {
    const passwordHash = await hashPassword(input.password);
    try {
      return await this.db.user.create({
        data: {
          username: input.username,
          passwordHash,
          isAdmin: input.isAdmin ?? false,
          displayName: input.displayName ?? input.username,
        },
        select: memberSelect,
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') throw new HttpError(409, 'That username is already taken');
      throw err;
    }
  }

  listMembers(): Promise<MemberRow[]> {
    return this.db.user.findMany({ orderBy: { createdAt: 'asc' }, select: memberSelect });
  }

  /** The user for a username and password, or null. Takes about as long whether or not the username exists. */
  async authenticate(username: string, password: string): Promise<PublicUser | null> {
    const user = await this.db.user.findUnique({ where: { username: normalizeUsername(username) } });
    if (!user?.passwordHash) {
      await burnPasswordCheck(password);
      return null;
    }
    if (!(await verifyPassword(password, user.passwordHash))) return null;
    return { id: user.id, displayName: user.displayName, username: user.username, isAdmin: user.isAdmin };
  }

  async createSession(userId: string): Promise<SessionGrant> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_DAYS * DAY_MS);
    await this.db.session.create({ data: { userId, tokenHash: hashToken(token), expiresAt } });
    // Housekeeping: logins are rare, so this is a cheap place to drop sessions nobody can use any more.
    await this.db.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    return { token, expiresAt };
  }

  /** The user a session token belongs to, or null when it is unknown or expired. */
  async resolveSession(token: string): Promise<PublicUser | null> {
    const session = await this.db.session.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: { select: publicUserSelect } },
    });
    if (!session) return null;
    const now = Date.now();
    if (session.expiresAt.getTime() <= now) {
      await this.db.session.deleteMany({ where: { id: session.id } });
      return null;
    }
    if (!session.lastUsedAt || now - session.lastUsedAt.getTime() > TOUCH_EVERY_MS) {
      await this.db.session.updateMany({ where: { id: session.id }, data: { lastUsedAt: new Date(now) } });
    }
    return session.user;
  }

  /** Ends one login. Quietly does nothing for a token that is already gone. */
  async destroySession(token: string): Promise<void> {
    await this.db.session.deleteMany({ where: { tokenHash: hashToken(token) } });
  }

  /**
   * Makes sure the admin named by ADMIN_USERNAME / ADMIN_PASSWORD exists. An existing user with that
   * username is left alone (its password is not reset), so restarts never duplicate or overwrite it.
   * Read from the environment directly: the first admin is only needed at startup.
   */
  async ensureBootstrapAdmin(source: NodeJS.ProcessEnv = process.env): Promise<'created' | 'exists' | 'skipped'> {
    const username = source.ADMIN_USERNAME?.trim();
    const password = source.ADMIN_PASSWORD;
    if (!username && !password) return 'skipped';
    if (!username || !password) throw new Error('Set both ADMIN_USERNAME and ADMIN_PASSWORD, or neither');
    const parsed = newMemberSchema.safeParse({
      username,
      password,
      displayName: source.ADMIN_DISPLAY_NAME?.trim() || undefined,
      isAdmin: true,
    });
    if (!parsed.success) {
      throw new Error(`Invalid ADMIN_USERNAME / ADMIN_PASSWORD: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    }
    const existing = await this.db.user.findUnique({ where: { username: parsed.data.username }, select: { id: true } });
    if (existing) return 'exists';
    try {
      await this.createMember(parsed.data);
      return 'created';
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 409) return 'exists'; // another process won the race
      throw err;
    }
  }
}
