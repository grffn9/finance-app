// Done when: Docker Compose starts the server, web UI, and persistent DB locally, passes a
// health check, and keeps data across restarts.
//
// Contract (see acceptance/README.md): a Compose file at the repo root that reads APP_PORT
// (host port), APP_API_KEY, TOKEN_ENCRYPTION_KEY, ADMIN_USERNAME and ADMIN_PASSWORD from the
// environment, and declares a healthcheck. Each run uses its own Compose project name, so its
// containers, network and volumes are never shared, and removes them afterwards.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ADMIN, REPO, freePort, secrets, waitFor } from './support/app.mjs';
import { expectSignedIn, launchBrowser, newSession, signIn } from './support/browser.mjs';

const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

describe('Dockerized deployment', { timeout: 30 * 60_000 }, () => {
  const project = `finance-acceptance-${process.pid}-${randomBytes(3).toString('hex')}`;
  let env;
  let url;

  const compose = (...args) => {
    const res = spawnSync('docker', ['compose', '-p', project, ...args], { cwd: REPO, env, encoding: 'utf8', timeout: 20 * 60_000 });
    if (res.status !== 0) throw new Error(`docker compose ${args.join(' ')} failed:\n${res.stdout}\n${res.stderr}${res.error ?? ''}`);
    return res.stdout;
  };

  before(async () => {
    assert.ok(COMPOSE_FILES.some((f) => existsSync(join(REPO, f))), `no Compose file at the repo root (${COMPOSE_FILES.join(', ')})`);
    const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8' });
    assert.equal(info.status, 0, `Docker is not available or not running:\n${info.stderr}${info.error ?? ''}`);
    const port = await freePort();
    env = { ...process.env, ...secrets(), APP_PORT: String(port), ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password };
    url = `http://127.0.0.1:${port}`;
  });

  after(() => {
    if (!env) return;
    spawnSync('docker', ['compose', '-p', project, 'down', '-v', '--remove-orphans', '--rmi', 'local'], { cwd: REPO, env, stdio: 'ignore', timeout: 10 * 60_000 });
  });

  it('starts with one command, passes its health check, serves the web UI and keeps data across restarts', async () => {
    compose('up', '-d', '--build', '--wait', '--wait-timeout', '600');

    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 200, 'the /health check should pass once Compose reports healthy');

    const home = await (await fetch(url)).text();
    assert.match(home, /<div id="root"|<script[^>]+type="module"/i, 'the built web UI should be served at /');
    assert.doesNotMatch(home, /hasn't been built/i);

    // Store something through the CLI/console API (APP_API_KEY), restart, and read it back.
    const auth = { authorization: `Bearer ${env.APP_API_KEY}`, 'content-type': 'application/json' };
    const users = await (await fetch(`${url}/api/users`, { headers: auth })).json();
    assert.ok(Array.isArray(users) && users.length > 0, 'the bootstrap admin should exist as a user');
    const userId = users[0].id;
    const created = await fetch(`${url}/api/users/${userId}/manual-debts`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'Survives Restart Loan', type: 'loan', balanceCents: 123456 }),
    });
    assert.equal(created.status, 201);

    compose('down'); // no -v: volumes stay
    compose('up', '-d', '--wait', '--wait-timeout', '600');
    await waitFor(async () => (await fetch(`${url}/health`)).ok, 120_000, () => 'not healthy after restart');

    const debts = await (await fetch(`${url}/api/users/${userId}/debts`, { headers: auth })).text();
    assert.match(debts, /Survives Restart Loan/, 'data written before the restart should still be there');

    // And a person can still sign in to the containerized web UI.
    const browser = await launchBrowser();
    try {
      const { page } = await newSession(browser);
      await signIn(page, url, ADMIN);
      await expectSignedIn(page);
    } finally {
      await browser.close();
    }
  });
});
