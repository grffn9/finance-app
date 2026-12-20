import { PrismaClient } from '@prisma/client';
import { spawnSync } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { withHiddenPrompt } from '../src/lib/hiddenPrompt.js';
import { AuthService } from '../src/services/authService.js';

const db = new PrismaClient();
const auth = new AuthService(db);

beforeEach(async () => {
  await db.user.deleteMany();
});
afterAll(async () => {
  await db.user.deleteMany();
  await db.$disconnect();
});

const person = (displayName: string) => db.user.create({ data: { displayName } });

describe('finding the person', () => {
  it('takes the only person when none is named, and asks which one when there are more', async () => {
    await expect(auth.findPerson()).rejects.toThrow('nobody in this database');
    const alex = await person('Alex');
    expect((await auth.findPerson()).id).toBe(alex.id);
    const sam = await person('Sam');
    await expect(auth.findPerson()).rejects.toThrow(new RegExp(`2 people[^]*${alex.id}[^]*${sam.id}`));
  });

  it('finds people by id or by name in any letter case', async () => {
    const alex = await person('Alex Example');
    await person('Sam');
    expect((await auth.findPerson(alex.id)).id).toBe(alex.id);
    expect((await auth.findPerson(' alex example ')).id).toBe(alex.id);
    await expect(auth.findPerson('Alex')).rejects.toThrow(/Nobody here has the name or id "Alex"[^]*Alex Example/);
  });

  it('wants an id when two people share a name', async () => {
    const [a, b] = [await person('Alex'), await person('alex')];
    await expect(auth.findPerson('Alex')).rejects.toThrow(new RegExp(`2 people are called "Alex"[^]*${a.id}[^]*${b.id}`));
    expect((await auth.findPerson(b.id)).id).toBe(b.id);
  });
});

describe('setting a login', () => {
  it('gives an existing person a login and ends only their sessions', async () => {
    const alex = await person('Alex');
    const sam = await auth.createMember({ username: 'sam', password: 'sam-password' });
    await auth.createSession(alex.id);
    const samSession = await auth.createSession(sam.id);

    const { user, sessionsEnded } = await auth.setLogin(alex.id, { username: 'alex', password: 'first-password', isAdmin: true });
    expect(user).toEqual({ id: alex.id, displayName: 'Alex', username: 'alex', isAdmin: true });
    expect(sessionsEnded).toBe(1);
    expect(await auth.resolveSession(samSession.token)).not.toBeNull();

    // Only the password: the username and admin rights stay.
    await auth.setLogin(alex.id, { password: 'second-password' });
    expect(await auth.authenticate('alex', 'first-password')).toBeNull();
    expect(await auth.authenticate('alex', 'second-password')).toMatchObject({ id: alex.id, isAdmin: true });
  });

  it('refuses a username someone else has, and changes nothing', async () => {
    const alex = await person('Alex');
    const sam = await auth.createMember({ username: 'sam', password: 'sam-password' });
    await auth.createSession(alex.id);
    await expect(auth.assertUsernameFree('sam', alex.id)).rejects.toThrow(`already taken by "sam" (id ${sam.id})`);
    await expect(auth.assertUsernameFree('sam', sam.id)).resolves.toBeUndefined();
    await expect(auth.setLogin(alex.id, { username: 'sam', password: 'long-enough' })).rejects.toThrow('already taken');
    expect(await db.user.findUniqueOrThrow({ where: { id: alex.id } })).toMatchObject({ username: null, passwordHash: null });
    expect(await db.session.count({ where: { userId: alex.id } })).toBe(1);
  });
});

describe('the command', () => {
  const run = (args: string[], password: string) => {
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'src/jobs/userLogin.ts', ...args], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, NEW_USER_PASSWORD: password },
      encoding: 'utf8',
    });
    return { status: res.status, output: `${res.stdout}${res.stderr}` };
  };

  it.each([
    ['a password as an argument', ['--username', 'alex', '--password=long-enough'], '', 'never takes a password as an argument'],
    ['no terminal and no NEW_USER_PASSWORD', ['--username', 'alex'], '', 'set NEW_USER_PASSWORD'],
    ['a short password', ['--username', 'alex'], 'short', 'Password must be at least 8 characters'],
    ['no username for someone without one', [], 'long-enough', '"Alex" has no username yet. Add --username.'],
  ])('refuses %s', async (_case, args, password, message) => {
    const alex = await person('Alex');
    const res = run(args, password);
    expect(res.output).toContain(message);
    expect(res.status).toBe(1);
    expect(await db.user.findUniqueOrThrow({ where: { id: alex.id } })).toEqual(alex);
  });
});

describe('the password prompt', () => {
  /** A stand-in for a terminal that records what would be on the screen. */
  function terminal() {
    const raw: boolean[] = [];
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (on: boolean) => void raw.push(on) });
    let screen = '';
    const output = new Writable({ write: (chunk, _encoding, done) => ((screen += chunk), done()) });
    return { input, output, raw, screen: () => screen };
  }

  it('returns what was typed, with edits, and shows none of it', async () => {
    const t = terminal();
    const typed = withHiddenPrompt(async (ask) => [await ask('One: '), await ask('Two: ')], t.input, t.output);
    t.input.write(' secrey\u007ft 1 \rsecond\r'); // both lines at once, like a paste
    expect(await typed).toEqual([' secret 1 ', 'second']);
    expect(t.screen()).toBe('One: \nTwo: \n');
    expect(t.raw).toEqual([true, false]); // echo off, then the terminal as it was
  });

  it('gives null when the person presses Ctrl+C', async () => {
    const t = terminal();
    const typed = withHiddenPrompt((ask) => ask('One: '), t.input, t.output);
    t.input.write('half\u0003');
    expect(await typed).toBeNull();
    expect(t.raw).toEqual([true, false]);
  });
});
