// Which database DATABASE_URL names. Shared by the app (src/db.ts) and the Prisma CLI (prisma.config.ts), so
// that both always open the same one.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Relative paths start here, not in the current folder: Prisma 6 did that, and existing .env files rely on it. */
const PRISMA_DIR = fileURLToPath(new URL('../../prisma/', import.meta.url));

export const isPostgresUrl = (url: string) => /^postgres(ql)?:\/\//i.test(url);

/** A file: URL with an absolute path and no options, or a Postgres URL as it is. Errors never repeat the URL: it can hold a password. */
export function databaseUrl(url: string | undefined): string {
  if (!url) throw new Error('DATABASE_URL is not set (see .env.example)');
  if (isPostgresUrl(url)) return url;
  if (!url.startsWith('file:')) throw new Error('DATABASE_URL must start with file: (SQLite) or postgresql:// (Postgres)');
  // Not a real URL: Prisma takes the text as a path, so "%20" stays "%20". It ends at the "?".
  const path = url.slice('file:'.length).split('?')[0]!;
  return `file:${resolve(PRISMA_DIR, path).replace(/\\/g, '/')}`;
}
