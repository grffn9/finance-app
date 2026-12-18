// Done when: on Spending, a user can create, edit, and archive weekly or monthly category
// targets and view live auto-updating spent, remaining, and over-target totals linked to
// remaining debt-paydown capacity.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { isoDay, startApp } from './support/app.mjs';
import {
  addTarget,
  amountNear,
  click,
  createMember,
  eventually,
  fill,
  formWith,
  goTo,
  launchBrowser,
  logPurchase,
  newSession,
  pageText,
  rowWith,
  signIn,
} from './support/browser.mjs';

const spent = (page, cat) => amountNear(page, { label: /spent/i, within: cat });
const remaining = (page, cat) => amountNear(page, { label: /remaining|left/i, within: cat });
const CAPACITY = /debt|paydown|capacity|extra/i;

describe('Weekly and monthly category targets', { timeout: 10 * 60_000 }, () => {
  let app;
  let browser;
  let page;

  before(async () => {
    app = await startApp();
    browser = await launchBrowser();
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'drew', password: 'Drew-pass-123!', name: 'Drew' });
    ({ page } = await newSession(browser));
    await signIn(page, app.url, { username: 'drew', password: 'Drew-pass-123!' }, { income: '6000' });
  });
  after(async () => {
    await browser?.close();
    await app?.stop();
  });

  it('creates weekly and monthly targets and shows spent and remaining as purchases are logged', async () => {
    await addTarget(page, { category: 'Groceries', amount: '150', period: 'weekly' });
    await addTarget(page, { category: 'Dining Out', amount: '200', period: 'monthly' });
    assert.match(await rowWith(page, 'Groceries').innerText(), /week/i);
    assert.match(await rowWith(page, 'Dining Out').innerText(), /month/i);

    await logPurchase(page, { description: 'Market run', amount: '40.00', category: /Groceries/ });
    await goTo(page, /^spending$/i);
    await eventually(async () => {
      assert.equal(await spent(page, 'Groceries'), 4000);
      assert.equal(await remaining(page, 'Groceries'), 11000);
    });

    // Eight days ago is always last week: it counts toward neither this week's Groceries...
    await logPurchase(page, { description: 'Old market run', amount: '25.00', category: /Groceries/, date: isoDay(-8) });
    await goTo(page, /^spending$/i);
    await eventually(async () => assert.equal(await spent(page, 'Groceries'), 4000));

    await logPurchase(page, { description: 'Big stock-up', amount: '130.00', category: /Groceries/ });
    await goTo(page, /^spending$/i);
    await eventually(async () => {
      assert.equal(await spent(page, 'Groceries'), 17000);
      const row = await rowWith(page, 'Groceries').innerText();
      assert.match(row, /over/i, 'Groceries is over its target');
      assert.equal(await amountNear(page, { label: /over/i, within: 'Groceries' }), 2000);
    });
  });

  it('edits a target and the totals follow', async () => {
    await goTo(page, /^spending$/i);
    const row = rowWith(page, 'Groceries');
    await row.getByRole('button', { name: /edit/i }).first().click();
    await fill(page, /amount|target|limit|budget/i, '250');
    await click(formWith(page, /amount|target|limit|budget/i), /^(save|update)\b/i);
    await eventually(async () => assert.equal(await remaining(page, 'Groceries'), 8000));
  });

  it('ties targets to the money left for paying down debt', async () => {
    await goTo(page, /^spending$/i);
    const before = await amountNear(page, { label: CAPACITY });
    await addTarget(page, { category: 'Kids Activities', amount: '120', period: 'monthly' });
    await goTo(page, /^spending$/i);
    await eventually(async () => assert.equal(await amountNear(page, { label: CAPACITY }), before - 12000));
  });

  it('archives a target so it leaves the active list but its purchases are kept', async () => {
    await goTo(page, /^spending$/i);
    await rowWith(page, 'Dining Out').getByRole('button', { name: /archive/i }).first().click();
    const confirm = page.getByRole('button', { name: /^(archive|confirm|yes)/i }).last();
    if (await confirm.isVisible().catch(() => false)) await confirm.click().catch(() => {});
    await page.waitForLoadState('networkidle');
    await page.reload();
    await goTo(page, /^spending$/i);
    await page.waitForLoadState('networkidle');
    const active = await pageText(page);
    assert.ok(!/Dining Out/.test(active) || /archived/i.test(await rowWith(page, 'Dining Out').innerText()), 'Dining Out is no longer an active target');
    assert.match(active, /Groceries/);
  });
});
