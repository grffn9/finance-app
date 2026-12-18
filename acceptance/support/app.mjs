// Starts the real app for one acceptance test file: a fresh SQLite file in its own temp
// directory, a free port, generated secrets and a bootstrap admin. Nothing is shared with
// the developer's .env database or with other copies of the repo running at the same time.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const isWindows = process.platform === 'win32';

/** Asks the OS for a port nobody is using. */
export function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

/** Runs a command in the repo and throws with its output if it fails. */
export function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: REPO, encoding: 'utf8', shell: isWindows, timeout: 600_000, ...opts });
  if (res.status !== 0) {
    throw new Error(`\`${cmd} ${args.join(' ')}\` failed (exit ${res.status}):\n${res.stdout ?? ''}\n${res.stderr ?? ''}${res.error ?? ''}`);
  }
  return res.stdout;
}

let webBuilt = false;
/** Builds the dashboard the server serves at `/` (once per test file). */
export function buildWeb() {
  if (webBuilt) return;
  run('npm', ['run', 'web:build']);
  webBuilt = true;
}

export function secrets() {
  return {
    APP_API_KEY: randomBytes(32).toString('hex'),
    TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  };
}

export const ADMIN = { username: 'admin', password: 'Admin-pass-123!' };

/**
 * Starts `src/server.ts` against a brand-new database.
 * @param {{ env?: Record<string,string>, fakePlaidUrl?: string }} [options]
 */
export async function startApp(options = {}) {
  buildWeb();
  const dir = mkdtempSync(join(tmpdir(), 'finance-acceptance-'));
  const databaseUrl = `file:${join(dir, 'app.db').replace(/\\/g, '/')}`;
  const port = await freePort();
  const keys = secrets();
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(port),
    DATABASE_URL: databaseUrl,
    ...keys,
    ADMIN_USERNAME: ADMIN.username,
    ADMIN_PASSWORD: ADMIN.password,
    PUBLIC_BASE_URL: '',
    SYNC_INTERVAL_MINUTES: '0',
    PLAID_CLIENT_ID: '',
    PLAID_SECRET: '',
    PLAID_ENV: 'sandbox',
    PLAID_REDIRECT_URI: '',
    ...(options.fakePlaidUrl
      ? { PLAID_CLIENT_ID: 'acceptance-client', PLAID_SECRET: 'acceptance-secret', ACCEPTANCE_FAKE_PLAID_URL: options.fakePlaidUrl }
      : {}),
    ...options.env,
  };

  run('npx', ['prisma', 'db', 'push', '--skip-generate', '--accept-data-loss'], { env });

  const nodeArgs = ['--import', 'tsx'];
  if (options.fakePlaidUrl) nodeArgs.push('--import', pathToFileURL(join(REPO, 'acceptance/support/plaidRedirect.mjs')).href);
  const child = spawn(process.execPath, [...nodeArgs, 'src/server.ts'], {
    cwd: REPO,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !isWindows,
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));

  const url = `http://127.0.0.1:${port}`;
  const app = {
    url,
    port,
    apiKey: keys.APP_API_KEY,
    admin: ADMIN,
    dir,
    get output() {
      return output;
    },
    /** Calls the API with the CLI/console key (`Authorization: Bearer $APP_API_KEY`). */
    async api(path, init = {}) {
      const res = await fetch(url + path, {
        ...init,
        headers: {
          authorization: `Bearer ${keys.APP_API_KEY}`,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
      });
      const text = await res.text();
      let body = text;
      try {
        body = JSON.parse(text);
      } catch {}
      return { status: res.status, body };
    },
    async stop() {
      await killTree(child);
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {}
    },
  };

  try {
    await waitFor(async () => (await fetch(`${url}/health`)).ok, 90_000, () => `server never became healthy:\n${output}`);
  } catch (err) {
    await app.stop();
    throw err;
  }
  return app;
}

/** Finds the API user record whose fields mention `name` (username or display name). */
export async function userIdFor(app, name) {
  const { status, body } = await app.api('/api/users');
  if (status !== 200 || !Array.isArray(body)) throw new Error(`GET /api/users with APP_API_KEY failed: ${status} ${JSON.stringify(body)}`);
  const needle = name.toLowerCase();
  const user = body.find((u) => Object.values(u).some((v) => typeof v === 'string' && v.toLowerCase() === needle));
  if (!user) throw new Error(`No user named ${name} in ${JSON.stringify(body)}`);
  return user.id;
}

/** Adds a debt through the existing CLI/console API (`POST /api/users/:id/manual-debts`). */
export async function addManualDebt(app, userId, debt) {
  const res = await app.api(`/api/users/${userId}/manual-debts`, { method: 'POST', body: JSON.stringify(debt) });
  if (res.status !== 201) throw new Error(`adding manual debt failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function waitFor(check, timeoutMs, message = () => 'timed out') {
  const end = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < end) {
    try {
      if (await check()) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${message()}${lastErr ? `\nlast error: ${lastErr}` : ''}`);
}

export async function killTree(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((r) => child.once('exit', r));
  if (isWindows) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  }
  await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
}

/** Today and nearby days as YYYY-MM-DD in local time. */
export function isoDay(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
