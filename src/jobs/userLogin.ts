// Gives a person who is already in the database a login, or resets a forgotten password.
// Usage: npm run user:login -- --person "Alex" --username alex [--admin]
//   --person    Display name or id. Can be left out when the database has one person.
//   --username  Can be left out when the person has one already, to change only the password.
//   --admin     Also makes them an admin. Leaving it out never takes admin rights away.
// It asks for the password twice without showing it. A script can set NEW_USER_PASSWORD instead.
// In a container: docker compose exec app npm run user:login -- --person "Alex" --username alex
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { createDb } from '../db.js';
import { withHiddenPrompt } from '../lib/hiddenPrompt.js';
import { AuthService, passwordSchema, usernameSchema } from '../services/authService.js';

const USAGE = 'Usage: npm run user:login -- --person "Display Name or id" --username name [--admin]';

function readArgs(args: string[]) {
  if (args.some((a) => a === '--password' || a.startsWith('--password='))) {
    throw new Error('This command never takes a password as an argument. Leave it out and type it when asked, or set NEW_USER_PASSWORD.');
  }
  try {
    return parseArgs({
      args,
      options: { person: { type: 'string' }, username: { type: 'string' }, admin: { type: 'boolean' } },
    }).values;
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : err}\n${USAGE}`);
  }
}

/** The parsed value, or an error made of the same messages the web UI shows. */
function check<T>(result: { success: true; data: T } | { success: false; error: { issues: { message: string }[] } }): T {
  if (!result.success) throw new Error(result.error.issues.map((i) => i.message).join('\n'));
  return result.data;
}

async function readPassword(): Promise<string> {
  const fromEnv = process.env.NEW_USER_PASSWORD;
  if (fromEnv) {
    console.log('Using the password from NEW_USER_PASSWORD.');
    return check(passwordSchema.safeParse(fromEnv));
  }
  if (!process.stdin.isTTY) {
    throw new Error('There is no terminal to ask for the password in. Run this in a terminal, or set NEW_USER_PASSWORD.');
  }
  return withHiddenPrompt(async (ask) => {
    const cancelled = 'Cancelled. Nothing was changed.';
    const first = await ask('New password (not shown): ');
    if (first === null) throw new Error(cancelled);
    const password = check(passwordSchema.safeParse(first));
    const second = await ask('Same password again: ');
    if (second === null) throw new Error(cancelled);
    if (second !== password) throw new Error('The two passwords are different. Nothing was changed.');
    return password;
  });
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function explain(err: unknown): string {
  // Prisma: a table or a column is missing.
  if (['P2021', 'P2022'].includes((err as { code?: string }).code ?? '')) {
    return 'This database does not have the current tables yet. Start the app once, or run `npm run db:push`, then try again.';
  }
  return err instanceof Error ? err.message : String(err);
}

const db = createDb();
try {
  const args = readArgs(process.argv.slice(2));
  const auth = new AuthService(db);
  const person = await auth.findPerson(args.person);
  const username = args.username === undefined ? undefined : check(usernameSchema.safeParse(args.username));
  if (!username && !person.username) throw new Error(`"${person.displayName}" has no username yet. Add --username.\n${USAGE}`);
  if (username) await auth.assertUsernameFree(username, person.id);

  const [connections, accounts, transactions] = await Promise.all([
    db.connection.count({ where: { userId: person.id } }),
    db.account.count({ where: { connection: { userId: person.id } } }),
    db.transaction.count({ where: { account: { connection: { userId: person.id } } } }),
  ]);
  console.log(
    `"${person.displayName}" (id ${person.id}) has ${count(connections, 'connection')}, ${count(accounts, 'account')} and ${count(transactions, 'transaction')}.`,
  );

  const password = await readPassword();
  const { user, sessionsEnded } = await auth.setLogin(person.id, { username, password, isAdmin: args.admin });
  console.log(`Password set. "${user.displayName}" can now sign in as ${user.username}${user.isAdmin ? ' and is an admin' : ''}.`);
  if (person.username && person.username !== user.username) console.log(`The old username, ${person.username}, no longer works.`);
  if (sessionsEnded > 0) console.log(`Signed them out everywhere: ended ${count(sessionsEnded, 'session')}.`);
} catch (err) {
  console.error(explain(err));
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
