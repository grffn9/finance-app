// Done when: on the Android APK (and sideloadable iOS target), a user can log in to their
// server URL, view personal and shared household budget/debt progress, check "Can I buy
// this?" for an amount and category against remaining target and cash buffer, and log a
// manual purchase to a category.
//
// This machine has no Android SDK or Xcode, so the test checks that the Capacitor Android and
// iOS projects exist, then runs the exact web bundle Capacitor ships (its `webDir`), served
// from a different origin than the server the way the native shell loads it, in a phone-sized
// browser. See acceptance/README.md for how the bundle is built.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, relative } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { REPO, addManualDebt, freePort, run, startApp, userIdFor } from './support/app.mjs';
import {
  addTarget,
  amountNear,
  choose,
  click,
  control,
  createMember,
  eventually,
  expectLoginForm,
  fill,
  formWith,
  goTo,
  launchBrowser,
  logPurchase,
  logout,
  newSession,
  pageText,
  signIn,
} from './support/browser.mjs';
import { linkFakeBank, startFakePlaid } from './support/fakePlaid.mjs';

function findCapacitorConfig() {
  const names = ['capacitor.config.ts', 'capacitor.config.json', 'capacitor.config.js', 'capacitor.config.mjs'];
  const dirs = [REPO, ...readdirSync(REPO).filter((d) => !d.startsWith('.') && d !== 'node_modules' && statSync(join(REPO, d)).isDirectory()).map((d) => join(REPO, d))];
  for (const dir of dirs) for (const n of names) if (existsSync(join(dir, n))) return join(dir, n);
  return null;
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

async function serveStatic(root) {
  const port = await freePort();
  const server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]);
    let file = join(root, path);
    if (relative(root, file).startsWith('..')) return void res.writeHead(403).end();
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, 'index.html'); // single-page app
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

describe('Mobile app workflows', { timeout: 15 * 60_000 }, () => {
  let config;
  let webDir;
  let shell;
  let app;
  let bank;
  let browser;

  before(async () => {
    config = findCapacitorConfig();
    assert.ok(config, 'no capacitor.config.(ts|json|js) at the repo root or one folder down');
    const source = readFileSync(config, 'utf8');
    const m = source.match(/["']?webDir["']?\s*[:=]\s*["'`]([^"'`]+)["'`]/);
    assert.ok(m, `no webDir in ${config}`);
    webDir = join(dirname(config), m[1]);

    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
    run('npm', ['run', 'web:build']);
    if (pkg.scripts?.['mobile:build']) run('npm', ['run', 'mobile:build']);
    assert.ok(existsSync(join(webDir, 'index.html')), `the Capacitor webDir ${webDir} has no index.html after building`);
    shell = await serveStatic(webDir);

    bank = await startFakePlaid();
    bank.addAccount({ id: 'acc-checking', name: 'Rowan Checking', type: 'depository', subtype: 'checking', balanceCents: 200000 });
    app = await startApp({ fakePlaidUrl: bank.url });
    browser = await launchBrowser();

    // Rowan's data, set up on the desktop web app.
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'rowan', password: 'Rowan-pass-123!', name: 'Rowan' });
    const desk = await newSession(browser);
    await signIn(desk.page, app.url, { username: 'rowan', password: 'Rowan-pass-123!' });
    const userId = await userIdFor(app, 'rowan');
    await linkFakeBank(app, userId);
    await addManualDebt(app, userId, { name: 'Rowan Visa', type: 'credit', subtype: 'credit card', balanceCents: 80000, minimumPaymentCents: 3000, aprBps: 2200 });
    await addTarget(desk.page, { category: 'Groceries', amount: '100', period: 'weekly' });
    await addTarget(desk.page, { category: 'Home Projects', amount: '5000', period: 'monthly' });
    await logPurchase(desk.page, { description: 'Weekly shop', amount: '70.00', category: /Groceries/ });
  });

  after(async () => {
    await browser?.close();
    await app?.stop();
    await bank?.close();
    await shell?.close();
  });

  it('has Capacitor Android and iOS projects to build the APK and the sideloadable iOS app', () => {
    const base = dirname(config);
    assert.ok(existsSync(join(base, 'android', 'app')), 'no Capacitor android/app project next to the config');
    assert.ok(existsSync(join(base, 'android', 'gradlew')) || existsSync(join(base, 'android', 'gradlew.bat')), 'no Gradle wrapper to build the APK locally');
    const ios = join(base, 'ios', 'App');
    assert.ok(existsSync(ios) && readdirSync(ios).some((f) => f.endsWith('.xcodeproj') || f.endsWith('.xcworkspace')), 'no Capacitor iOS Xcode project');
  });

  it('logs in to a server URL, stays signed in, and shows personal and household budget and debt progress', async () => {
    const { page } = await newSession(browser, { mobile: true });
    await page.goto(shell.url);
    await fill(page, /server|url|address/i, app.url);
    const go = control(page, /^(connect|continue|next|save)\b/i);
    if (await go.isVisible().catch(() => false)) await go.click();
    await fill(page, /user ?name/i, 'rowan');
    await fill(page, /^password$/i, 'Rowan-pass-123!');
    await click(page, /^(log ?in|sign ?in)$/i);

    await eventually(async () => {
      const text = await pageText(page);
      assert.match(text, /Groceries/);
      assert.match(text, /Rowan Visa/);
    }, 20_000);
    assert.equal(await amountNear(page, { label: /remaining|left/i, within: 'Groceries' }), 3000);

    await page.reload();
    await page.getByText('Groceries').first().waitFor({ state: 'visible' });

    await click(page, /household|shared/i);
    await page.waitForLoadState('networkidle');
    assert.match(await pageText(page), /Rowan Visa|debt/i);
    await click(page, /personal|mine|just me/i);

    await logout(page);
    await expectLoginForm(page);
  });

  it('answers "Can I buy this?" from the remaining target and the cash buffer, and logs a purchase', async () => {
    const { page } = await newSession(browser, { mobile: true });
    await page.goto(shell.url);
    await fill(page, /server|url|address/i, app.url);
    const go = control(page, /^(connect|continue|next|save)\b/i);
    if (await go.isVisible().catch(() => false)) await go.click();
    await fill(page, /user ?name/i, 'rowan');
    await fill(page, /^password$/i, 'Rowan-pass-123!');
    await click(page, /^(log ?in|sign ?in)$/i);
    await page.getByText('Groceries').first().waitFor({ state: 'visible' });

    async function ask(amount, category) {
      await goTo(page, /can i buy/i);
      await fill(page, /amount|how much|price/i, amount);
      await choose(page, /category/i, category);
      await click(formWith(page, /amount|how much|price/i), /^(check|can i buy|ask)\b/i);
      await page.waitForLoadState('networkidle');
      return pageText(page);
    }

    assert.match(await ask('20', /Groceries/), /\byes\b|you can|fits|within/i, '$20 fits the $30 left in Groceries');
    assert.match(await ask('50', /Groceries/), /\bno\b|not|over|exceed/i, '$50 is more than the $30 left in Groceries');
    assert.match(await ask('3000', /Home Projects/), /\bno\b|not|buffer|cash|exceed/i, '$3,000 fits the target but not the $2,000 of cash');

    await goTo(page, /^(log|add)\b.*(purchase|spending|expense)|^spending$|^budget$/i).catch(() => {});
    await logPurchase(page, { description: 'Corner store snack', amount: '10.00', category: /Groceries/ });
    await eventually(async () => {
      await goTo(page, /^spending$|^budget$|^home$/i).catch(() => {});
      assert.equal(await amountNear(page, { label: /remaining|left/i, within: 'Groceries' }), 2000);
    });

    // The purchase is on the server, so the desktop app shows it too.
    const desk = await newSession(browser);
    await signIn(desk.page, app.url, { username: 'rowan', password: 'Rowan-pass-123!' });
    await goTo(desk.page, /^spending$/i);
    await desk.page.getByText('Corner store snack').first().waitFor({ state: 'visible' });
  });
});
