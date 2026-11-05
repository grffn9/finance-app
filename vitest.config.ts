import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// A brand-new SQLite file per run: no reset step, and no way to point tests at a real DB.
const testDbUrl = `file:${join(tmpdir(), `finance-app-test-${Date.now()}-${process.pid}.db`).replace(/\\/g, '/')}`;
process.env.TEST_DATABASE_URL = testDbUrl;

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['./test/globalSetup.ts'],
    env: { DATABASE_URL: testDbUrl, NODE_ENV: 'test' },
    fileParallelism: false,
  },
});
