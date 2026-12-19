import react from '@vitejs/plugin-react';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// A brand-new SQLite file per run: no reset step, and no way to point tests at a real DB.
// With test projects this file can be evaluated more than once per run, so the URL is
// generated once and kept on globalThis (never read back from the environment, where an
// inherited value could point at a real database that the tests and teardown would wipe).
const runState = globalThis as { __financeAppTestDbUrl?: string };
const testDbUrl = (runState.__financeAppTestDbUrl ??= `file:${join(tmpdir(), `finance-app-test-${Date.now()}-${process.pid}.db`).replace(/\\/g, '/')}`);
process.env.TEST_DATABASE_URL = testDbUrl;

export default defineConfig({
  test: {
    // Threads keep file isolation without starting a new Node process for each test file.
    pool: 'threads',
    projects: [
      {
        test: {
          name: 'server',
          include: ['test/**/*.test.ts'],
          globalSetup: ['./test/globalSetup.ts'],
          env: { DATABASE_URL: testDbUrl, NODE_ENV: 'test' },
          fileParallelism: false,
          // GitHub's Windows runners can take over 5 seconds (the default) on the database tests.
          testTimeout: 20_000,
        },
      },
      {
        plugins: [react()],
        test: {
          name: 'web',
          include: ['web/src/**/*.test.{ts,tsx}'],
          environment: 'jsdom',
          testTimeout: 20_000,
          // Limit how many jsdom environments compete for resources on shared runners.
          maxWorkers: 2,
          setupFiles: ['./web/src/test/setup.ts'],
        },
      },
    ],
  },
});
