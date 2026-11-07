// The normal server, pointed at prisma/demo.db instead of the database in .env.
// dotenv never overrides a variable that is already set, so this wins over DATABASE_URL in .env.
import { existsSync } from 'node:fs';
import { DEMO_DATABASE_URL } from './seed.js';

if (!existsSync(new URL('../../prisma/demo.db', import.meta.url))) {
  console.error('prisma/demo.db does not exist yet. Run `npm run demo:seed` first.');
  process.exit(1);
}
process.env.DATABASE_URL = DEMO_DATABASE_URL;
await import('../server.js');
