// Usage: npm run user:create -- "Alex"
//          A person with no login (their data can still be viewed from the dashboard).
//        npm run user:create -- "Alex" --username alex --password "a long password" [--admin]
//          A person who can log in. Use --admin for the first admin; admins add everyone else in the web UI.
//          The password can also come from the NEW_USER_PASSWORD environment variable, which keeps it out of shell history.
import 'dotenv/config';
import { createDb } from '../db.js';
import { AuthService, newMemberSchema } from '../services/authService.js';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const flags: Record<string, string | true> = {};
const words: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === '--admin') flags.admin = true;
  else if (a === '--username' || a === '--password') {
    const value = args[++i];
    if (value === undefined) fail(`${a} needs a value`);
    flags[a.slice(2)] = value;
  } else if (a.startsWith('--')) fail(`Unknown option ${a}`);
  else words.push(a);
}

const name = words.join(' ').trim();
const username = typeof flags.username === 'string' ? flags.username : undefined;
const password = typeof flags.password === 'string' ? flags.password : process.env.NEW_USER_PASSWORD;
if (!name && !username) fail('Usage: npm run user:create -- "Display Name" [--username name --password pass [--admin]]');
if (flags.admin && !username) fail('--admin needs --username and --password, so the admin can log in');
if (username && !password) fail('--username needs --password (or the NEW_USER_PASSWORD environment variable)');

const db = createDb();
try {
  if (username) {
    const parsed = newMemberSchema.safeParse({ username, password, displayName: name || undefined, isAdmin: flags.admin === true });
    if (!parsed.success) fail(parsed.error.issues.map((i) => i.message).join('\n'));
    const user = await new AuthService(db).createMember(parsed.data);
    console.log(`Created ${user.isAdmin ? 'admin ' : ''}user "${user.displayName}" (login: ${user.username}) with id ${user.id}`);
  } else {
    const user = await db.user.create({ data: { displayName: name } });
    console.log(`Created user "${user.displayName}" with id ${user.id}`);
  }
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
} finally {
  await db.$disconnect();
}
