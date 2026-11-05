import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export default function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL not set (see vitest.config.ts)');
  // Creates the schema in the fresh, empty file.
  execSync('npx prisma db push --skip-generate', { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  return () => rmSync(fileURLToPath(url.replace(/^file:/, 'file:///')), { force: true });
}
