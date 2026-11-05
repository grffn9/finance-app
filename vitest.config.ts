import react from '@vitejs/plugin-react';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// A brand-new SQLite file per run: no reset step, and no way to point tests at a real DB.
// With test projects this file can be evaluated more than once per run, so reuse the first URL;
// otherwise globalSetup would create the schema in a different file than the tests open.
const testDbUrl = (process.env.TEST_DATABASE_URL ??= `file:${join(tmpdir(), `finance-app-test-${Date.now()}-${process.pid}.db`).replace(/\\/g, '/')}`);

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'server',
          include: ['test/**/*.test.ts'],
          globalSetup: ['./test/globalSetup.ts'],
          env: { DATABASE_URL: testDbUrl, NODE_ENV: 'test' },
          fileParallelism: false,
        },
      },
      {
        plugins: [react()],
        test: {
          name: 'web',
          include: ['web/src/**/*.test.{ts,tsx}'],
          environment: 'jsdom',
          setupFiles: ['./web/src/test/setup.ts'],
        },
      },
    ],
  },
});
