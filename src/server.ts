import { loadEnv, plaidEnabled } from './config/env.js';
import { consoleLogger, createServices } from './container.js';
import { buildApp } from './http/app.js';

const env = loadEnv();
const services = createServices(env, consoleLogger);
const app = await buildApp(env, services);

await app.listen({ host: env.HOST, port: env.PORT });
app.log.info(
  { plaid: plaidEnabled(env) ? env.PLAID_ENV : 'off' },
  `open http://${env.HOST}:${env.PORT}/ for the dashboard (developer console: /console.html)`,
);

let timer: NodeJS.Timeout | undefined;
if (env.SYNC_INTERVAL_MINUTES > 0) {
  timer = setInterval(() => {
    services.sync.syncAll().catch((err) => app.log.error({ err }, 'scheduled sync failed'));
  }, env.SYNC_INTERVAL_MINUTES * 60_000);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    clearInterval(timer);
    await app.close();
    await services.db.$disconnect();
    process.exit(0);
  });
}
