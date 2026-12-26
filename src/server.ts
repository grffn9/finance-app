import { accessSettings, loadEnv, plaidEnabled } from './config/env.js';
import { consoleLogger, createServices } from './container.js';
import { buildApp } from './http/app.js';
import { registerHealthRoutes } from './http/routes/health.js';
import { startSyncScheduler } from './jobs/syncScheduler.js';

const env = loadEnv();
const services = createServices(env, consoleLogger);

// ADMIN_USERNAME / ADMIN_PASSWORD (read straight from the environment) name the first admin. Created once.
try {
  if ((await services.auth.ensureBootstrapAdmin()) === 'created') console.log('Created the admin account from ADMIN_USERNAME.');
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const app = await buildApp(env, services);
registerHealthRoutes(app, services.db);

await app.listen({ host: env.HOST, port: env.PORT });
app.log.info(
  { plaid: plaidEnabled(env) ? env.PLAID_ENV : 'off', cloudflareAccess: accessSettings(env) ? 'on' : 'off' },
  `open http://${env.HOST}:${env.PORT}/ for the dashboard (developer console: /console.html)`,
);

// Background sync of every user's connections, alongside webhooks (SYNC_INTERVAL_MINUTES; 0 = off).
const scheduler = startSyncScheduler({
  intervalMinutes: env.SYNC_INTERVAL_MINUTES,
  firstRunMs: await services.sync.firstSyncDelay(env.SYNC_INTERVAL_MINUTES),
  sync: services.sync,
  log: app.log,
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await scheduler.stop();
    await app.close();
    await services.db.$disconnect();
    process.exit(0);
  });
}
