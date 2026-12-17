// Sync every active connection once. Point Task Scheduler / cron at `npm run sync`.
import { loadEnv } from '../config/env.js';
import { consoleLogger, createServices } from '../container.js';

const services = createServices(loadEnv(), consoleLogger);
try {
  await services.records.backfillOwnership();
  const results = await services.sync.syncAll();
  const failed = results.filter((r) => !r.ok);
  console.log(`synced ${results.length - failed.length}/${results.length} connections`);
  for (const f of failed) console.log(`  ✗ ${f.connectionId} [${f.status}] ${f.error}`);
  process.exitCode = failed.length ? 1 : 0;
} finally {
  await services.db.$disconnect();
}
