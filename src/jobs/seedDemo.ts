// Usage: npm run demo:seed            (bank data + a filled-in simulation form)
//        npm run demo:seed -- --blank-form   (bank data only; fill the form in yourself)
//
// Always writes to prisma/demo.db, never to the database in .env. Run the app on it with `npm run dev:demo`.
import { execSync } from 'node:child_process';
import { createDb } from '../db.js';
import { DEMO_DATABASE_URL, DEMO_PASSWORD, seedDemo } from '../demo/seed.js';

const blankForm = process.argv.includes('--blank-form');

// Creates prisma/demo.db, or brings its tables up to the current schema.
execSync('npx prisma db push', { env: { ...process.env, DATABASE_URL: DEMO_DATABASE_URL }, stdio: 'inherit' });

const db = createDb(DEMO_DATABASE_URL);
try {
  const s = await seedDemo(db, { blankForm });
  console.log(
    `Seeded the demo household into prisma/demo.db: ${s.users} people, ${s.connections} bank logins, ${s.accounts} accounts, ` +
      `${s.transactions} transactions. Simulation form: ${s.formSaved ? 'filled in' : 'blank'}.`,
  );
  console.log('Run it with: npm run dev:demo');
  console.log(`Log in as alex (admin) or sam with the password ${DEMO_PASSWORD}.`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
