// Done when: first login runs a one-time setup (resumable wizard) saving income, pay
// frequency, bonuses, non-Plaid savings/investment/retirement accounts, tax location
// (built-in static rates + override), and bank links to the profile; users can edit these in
// Profile anytime, and budget capacity and simulation inputs auto-fill from them.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startApp } from './support/app.mjs';
import {
  choose,
  click,
  control,
  createMember,
  expectSignedIn,
  field,
  fill,
  goTo,
  launchBrowser,
  login,
  logout,
  moneyPattern,
  newSession,
  pageText,
  setupShowing,
  setupStep,
  signIn,
} from './support/browser.mjs';

const NEXT = /^(next|continue|save and continue)$/i;

describe('One-time financial profile', { timeout: 10 * 60_000 }, () => {
  let app;
  let browser;
  before(async () => {
    app = await startApp();
    browser = await launchBrowser();
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'morgan', password: 'Morgan-pass-123!', name: 'Morgan' });
  });
  after(async () => {
    await browser?.close();
    await app?.stop();
  });

  it('runs a resumable setup on first login, then never again; Profile edits stick and feed budgets and the simulation', async () => {
    const { page } = await newSession(browser);
    await login(page, app.url, { username: 'morgan', password: 'Morgan-pass-123!' });
    await page.waitForLoadState('networkidle');
    assert.ok(await setupShowing(page), 'the first login should open the one-time financial profile setup');

    // Step through it: income and pay frequency come first.
    await fill(page, /income|salary|take.?home|pay amount/i, '6400');
    await choose(page, /pay frequency|how often|paid/i, /monthly/i);
    await click(page, NEXT);
    await page.waitForLoadState('networkidle');

    // Leave part-way and come back: the answers are kept and setup resumes.
    await page.reload();
    await page.waitForLoadState('networkidle');
    assert.ok(await setupShowing(page), 'setup resumes after a reload until it is finished');
    const text = await pageText(page);
    const incomeField = field(page, /income|salary|take.?home|pay amount/i);
    const incomeKept = (await incomeField.isVisible().catch(() => false)) ? /6,?400/.test(await incomeField.inputValue()) : /6,?400/.test(text);
    if (!incomeKept) {
      // Resumed on a later step: going back shows the saved income.
      await click(page, /^(back|previous)$/i);
      assert.match(await field(page, /income|salary|take.?home|pay amount/i).inputValue(), /6,?400/);
    }

    // Each topic the charter lists is asked about somewhere in setup.
    const seen = new Set();
    for (let i = 0; i < 25 && (await setupShowing(page)); i++) {
      const t = (await pageText(page)).toLowerCase();
      for (const topic of ['bonus', 'savings', 'investment', 'retirement', 'tax', 'bank']) if (t.includes(topic)) seen.add(topic);
      const state = page.getByLabel(/state|tax location|where do you live/i).first();
      if (await state.isVisible().catch(() => false)) {
        await choose(page, /state|tax location|where do you live/i, /oregon|OR\b/i);
        await page.getByText(/\d+(\.\d+)?\s?%/).first().waitFor({ state: 'visible' }); // a built-in rate is shown
        const override = page.getByLabel(/override|custom rate|your rate/i).first();
        assert.ok(await override.isVisible().catch(() => false), 'the tax rate can be overridden');
      }
      await setupStep(page);
    }
    for (const topic of ['bonus', 'savings', 'investment', 'retirement', 'tax', 'bank']) assert.ok(seen.has(topic), `setup never asked about ${topic}`);
    await expectSignedIn(page);

    // Setup is one-time.
    await logout(page);
    await login(page, app.url, { username: 'morgan', password: 'Morgan-pass-123!' });
    await expectSignedIn(page);
    assert.equal(await setupShowing(page), false, 'setup must not run again after it is finished');

    // Profile shows and edits the same answers.
    await goTo(page, /profile/i);
    assert.match(await field(page, /income|salary|take.?home|pay amount/i).inputValue(), /6,?400/);
    await fill(page, /income|salary|take.?home|pay amount/i, '7100');
    await click(page, /^save/i);
    await page.waitForLoadState('networkidle');
    await page.reload();
    await goTo(page, /profile/i);
    assert.match(await field(page, /income|salary|take.?home|pay amount/i).inputValue(), /7,?100/);

    // Budget capacity follows the profile.
    await goTo(page, /^spending$/i);
    await page.waitForLoadState('networkidle');
    assert.match(await pageText(page), /capacity|available|left to budget|income/i);

    // The simulation's inputs are filled from the profile.
    await goTo(page, /simulation/i);
    await page.waitForLoadState('networkidle');
    const simText = await pageText(page);
    const inputs = await page.locator('input').evaluateAll((els) => els.map((e) => e.value).join(' '));
    assert.ok(moneyPattern(710000).test(simText) || /\b7,?100(\.00)?\b/.test(inputs), 'the simulation should be pre-filled with the profile income');
  });

  it('lets a member skip bank linking during setup and add savings, investment and retirement accounts later in Profile', async () => {
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'quinn', password: 'Quinn-pass-123!', name: 'Quinn' });
    const { page } = await newSession(browser);
    await signIn(page, app.url, { username: 'quinn', password: 'Quinn-pass-123!' });
    await goTo(page, /profile/i);
    await click(page, /^(add|new)\b.*(account|savings|investment|retirement)/i);
    await fill(page, /name/i, 'Quinn Roth IRA');
    await choose(page, /type|kind/i, /retirement|ira/i);
    await fill(page, /balance|amount|value/i, '15250');
    await click(page, /^(save|add)\b/i);
    await page.reload();
    await goTo(page, /profile/i);
    await page.getByText('Quinn Roth IRA').first().waitFor({ state: 'visible' });
    assert.match(await pageText(page), moneyPattern(1525000));
    assert.ok(await control(page, /connect a bank|link a bank|add a bank/i).isVisible(), 'banks can be linked from Profile');
  });
});

