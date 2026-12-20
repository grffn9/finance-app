// Ties a person who is already in the database to the email they use at Cloudflare Access, so that signing in
// with SIGN_IN_WITH_ACCESS=true opens their existing profile instead of a new one.
// Usage: npm run user:email -- --person "Alex" --email alex@example.com
//   --person    Display name or id. Can be left out when the database has one person.
// In a container: docker compose exec app npm run user:email -- --person "Alex" --email alex@example.com
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { createDb } from '../db.js';
import { AuthService, emailSchema } from '../services/authService.js';

const db = createDb();
try {
  const { values } = parseArgs({ options: { person: { type: 'string' }, email: { type: 'string' } } });
  const email = emailSchema.safeParse(values.email ?? '');
  if (!email.success) throw new Error('Usage: npm run user:email -- --person "Display Name or id" --email alex@example.com');
  const auth = new AuthService(db);
  const person = await auth.addEmail((await auth.findPerson(values.person)).id, email.data);
  console.log(`Done. That email now opens the profile of "${person.displayName}" (id ${person.id}).`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
