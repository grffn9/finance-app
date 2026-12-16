// Done when: an admin can create member accounts; each member can log in, stay signed in
// across reloads, and log out on web (mobile: see 11-mobile) while APP_API_KEY CLI/console
// routes still work.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startApp } from './support/app.mjs';
import {
  click,
  control,
  createMember,
  expectLoginForm,
  expectSignedIn,
  fill,
  launchBrowser,
  login,
  logout,
  newSession,
  signIn,
} from './support/browser.mjs';

describe('Multi-user accounts', { timeout: 10 * 60_000 }, () => {
  let app;
  let browser;
  before(async () => {
    app = await startApp();
    browser = await launchBrowser();
  });
  after(async () => {
    await browser?.close();
    await app?.stop();
  });

  it('asks for a username and password instead of the API key, and rejects a wrong password', async () => {
    const { page } = await newSession(browser);
    await page.goto(app.url);
    await expectLoginForm(page);
    await fill(page, /user ?name/i, app.admin.username);
    await fill(page, /^password$/i, 'definitely-wrong');
    await click(page, /^(log ?in|sign ?in)$/i);
    await page.getByText(/incorrect|invalid|wrong|didn.t match|not recogni[sz]ed/i).first().waitFor({ state: 'visible' });
    assert.equal(await control(page, /spending/i).isVisible(), false);
  });

  it('lets the admin create member accounts that can sign in, stay signed in across reloads, and sign out', async () => {
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'jamie', password: 'Jamie-pass-123!', name: 'Jamie' });
    await createMember(admin.page, { username: 'riley', password: 'Riley-pass-123!', name: 'Riley' });

    const jamie = await newSession(browser);
    await signIn(jamie.page, app.url, { username: 'jamie', password: 'Jamie-pass-123!' });
    await jamie.page.reload();
    await expectSignedIn(jamie.page);

    // A second person on another device is independent.
    const riley = await newSession(browser);
    await signIn(riley.page, app.url, { username: 'riley', password: 'Riley-pass-123!' });
    await expectSignedIn(jamie.page);

    await logout(jamie.page);
    await expectLoginForm(jamie.page);
    await jamie.page.reload();
    await expectLoginForm(jamie.page);
    assert.equal(await control(jamie.page, /spending/i).isVisible(), false, 'signed out should stay signed out after a reload');

    // Signing back in works; the one-time setup is not shown again.
    await login(jamie.page, app.url, { username: 'jamie', password: 'Jamie-pass-123!' });
    await expectSignedIn(jamie.page);
  });

  it('does not let a member who is not an admin create accounts', async () => {
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'casey', password: 'Casey-pass-123!', name: 'Casey' });
    const casey = await newSession(browser);
    await signIn(casey.page, app.url, { username: 'casey', password: 'Casey-pass-123!' });
    const membersLink = control(casey.page, /members|users|people/i);
    if (await membersLink.isVisible().catch(() => false)) {
      await membersLink.click();
      await casey.page.waitForTimeout(500);
      const addUser = casey.page.getByLabel(/^password$/i).or(casey.page.getByLabel(/temporary password|new password/i));
      assert.equal(await addUser.first().isVisible().catch(() => false), false, 'a member must not see a form for creating accounts');
    }
  });

  it('keeps APP_API_KEY CLI/console routes and the developer console working', async () => {
    const ok = await app.api('/api/users');
    assert.equal(ok.status, 200);
    assert.ok(Array.isArray(ok.body));

    const noKey = await fetch(`${app.url}/api/users`);
    assert.equal(noKey.status, 401, 'the API must not be open without a key or a session');

    const wrongKey = await fetch(`${app.url}/api/users`, { headers: { authorization: 'Bearer nope' } });
    assert.equal(wrongKey.status, 401);

    const consolePage = await fetch(`${app.url}/console.html`);
    assert.equal(consolePage.status, 200);
  });
});
