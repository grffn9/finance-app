import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Only a file vitest.config.ts generates for this run is acceptable: the tests delete every
 * user and teardown deletes the file, so anything else could destroy real data.
 */
export function assertDisposableTestDb(url: string | undefined): string {
  if (!url) throw new Error('TEST_DATABASE_URL not set (see vitest.config.ts)');
  const file = resolve(fileURLToPath(url.replace(/^file:/, 'file:///')));
  if (resolve(dirname(file)) !== resolve(tmpdir()) || !/^finance-app-test-\d+-\d+\.db$/.test(basename(file))) {
    throw new Error(`Refusing to run tests against ${url}: expected a finance-app-test-*.db file in ${tmpdir()}`);
  }
  return file;
}

export default function setup() {
  const url = process.env.TEST_DATABASE_URL;
  const file = assertDisposableTestDb(url);
  // Creates the schema in the fresh, empty file.
  execSync('npx prisma db push --skip-generate', { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  return () => rmSync(file, { force: true });
}
